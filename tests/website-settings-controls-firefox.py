"""Exercise modern settings controls in a disposable Firefox profile.

Run: python tests/website-settings-controls-firefox.py --firefox <binary> [--screenshots <directory>]
"""
import argparse
import json
import runpy
import tempfile
from datetime import timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from marionette_driver import By
from marionette_driver.marionette import Marionette

editor = runpy.run_path(str(Path(__file__).with_name('website-editor-firefox.py')))
Walk, package, until, CLOCK = (editor[key] for key in ('Walk', 'package', 'until', 'CLOCK'))
backup, fill, nav, save = (editor[key] for key in ('backup', 'fill', 'nav', 'save'))

ADVANCED_NAME = 'Restricted reading'
ADVANCED_PATTERN = r'^https://reading\.example/restricted'
INITIAL_MESSAGE = 'Return later to read this page.'
SAVED_MESSAGE = 'Take five minutes away from the screen.'
GENERAL_VALUES = {'orlp': '86400', 'orln': '3', 'timerMaxHours': '7', 'warnSecs': '45'}


def value(w, selector):
    return w.css(selector).get_property('value')


def select(w, selector, choice):
    w.click(f'{selector} option[value="{choice}"]')
    assert value(w, selector) == choice, selector


def section(w, title):
    w.b.find_element(By.XPATH, f'//*[@id="sections"]/button[normalize-space(.)="{title}"]').click()
    assert w.text('#sections [aria-current="page"]') == title


def disclose(w, selector):
    if not w.css(selector).get_property('open'):
        w.click(f'{selector} > summary')
    assert w.css(selector).get_property('open'), selector


def shot(w, name, selector):
    if w.shots:
        w.b.execute_script("arguments[0].scrollIntoView({block: 'center', behavior: 'instant'});",
                           script_args=[w.css(selector)])
        w.shot(name)


def assert_general(w, *, editable):
    assert w.text('#sections [aria-current="page"]') == 'General'
    for key, expected in GENERAL_VALUES.items():
        selector = f'#general-{key}'
        assert value(w, selector) == expected, selector
        assert w.css(selector).is_enabled() == editable, selector
    badge = w.css('#general-timerBadge')
    assert not badge.is_selected() and badge.is_enabled() == editable


def first_restriction(w):
    assert w.settings()['workspace']['revision'] == 0
    nav(w, 'General settings')
    fill(w, '#general-warnSecs', '20')
    assert save(w, 1)['legacy']['options']['warnSecs'] == '20'
    w.button('+ Add website')
    fill(w, '#dialog-body input[required]', 'Journal')
    fill(w, '#dialog-body input[placeholder="example.org"]', 'journal.example')
    w.click('#dialog-accept')
    until(lambda: w.text('#view-title') == 'Journal', 'website not staged')
    disclose(w, '[data-editor-detail$="-advanced"]')
    w.button('Add advanced restriction')
    assert value(w, '#advanced-sites') == 'journal.example'
    assert not w.css('#advanced-disable').is_selected()
    fill(w, '#advanced-minBlock', '10')
    w.click('#advanced-disable')
    config = save(w, 2)
    assert config['legacy']['options']['minBlock1'] == '10'
    assert not config['legacy']['options']['disable1']
    assert config['legacy']['members']['1'] == [config['sites'][0]['id']]
    print('PASS a fresh profile saved general defaults and its first independent advanced restriction.', flush=True)


def native_response(w, port):
    path = '/navigation/reading'
    target = f'http://127.0.0.1:{port}{path}'
    w.button('+ Add website')
    fill(w, '#dialog-body input[required]', 'Reading')
    fill(w, '#dialog-body input[placeholder="example.org"]', target)
    w.click('#dialog-accept')
    until(lambda: w.text('#view-title') == 'Reading', 'website not staged')
    w.button('Block at certain times')
    disclose(w, '[data-editor-detail$="-blocking-options"]')
    disclose(w, '[data-editor-detail$="-response"]')
    fill(w, '[data-editor-key$="-customMsg"]', SAVED_MESSAGE)
    fill(w, '[data-editor-key$="-reloadSecs"]', '3')
    save(w, 3)
    section(w, 'Preview')
    until(lambda: w.text('.preview-custom-message') == SAVED_MESSAGE, 'missing website message in Preview')
    article = w.tab(target)
    until(lambda: w.text('#custom-message') == SAVED_MESSAGE and w.css('#retry').is_displayed(),
          'website message or retry missing from installed gate')
    shot(w, 'website-block-message', '#custom-message')
    gate = w.b.get_url()
    w.clock(CLOCK + timedelta(seconds=3))
    until(lambda: w.b.get_url() != gate and w.text('#custom-message') == SAVED_MESSAGE,
          'automatic retry did not enforce the rule again')
    assert editor['helpers']['Media'].navigation_requests.count(path) == 2
    w.edit()
    section(w, 'Rules')
    disclose(w, '[data-editor-detail$="-blocking-options"]')
    disclose(w, '[data-editor-detail$="-response"]')
    select(w, '[data-editor-key$="-blockAction"]', 'filter')
    select(w, '[data-editor-key$="-filter"]', 'sepia')
    fill(w, '[data-editor-key$="-filterIntensity"]', '65')
    save(w, 4)
    w.b.switch_to_window(article)
    until(lambda: w.b.get_url() == target and w.css('html').value_of_css_property('filter') == 'sepia(0.65)',
          'saved website filter was not applied to the page')
    w.b.close()
    w.edit()
    print('PASS website message and retry in Firefox, followed by a 65% sepia filter on the same page.', flush=True)


def scenario(w, port):
    first_restriction(w)
    native_response(w, port)
    fresh = w.settings()['workspace']
    fixture = json.loads(backup())
    fixture.update(numSets='2', setName2=ADVANCED_NAME, sites2='reading.example',
                   regexpBlock2=ADVANCED_PATTERN, customMsg2=INITIAL_MESSAGE,
                   times2='0000-2400', days2=127, activeBlock2=True, allowOverride2=True)
    candidate = w.op('inspect-import', text=json.dumps(fixture))
    w.op('accept-import', candidate=candidate['candidate'])
    imported = w.op('commit', base=fresh['revision'], draft=candidate['config'], importId=candidate['candidate'])
    assert 2 in imported['workspace']['config']['legacy']['sets']
    revision = w.settings()['workspace']['revision']

    nav(w, 'General settings')
    assert w.text('#sections [aria-current="page"]') == 'General'
    select(w, '#general-orm-mode', 'fixed')
    fill(w, '#general-orm', '4')
    select(w, '#general-orlp', GENERAL_VALUES['orlp'])
    for key in ('orln', 'warnSecs', 'timerMaxHours'):
        fill(w, f'#general-{key}', GENERAL_VALUES[key])
    assert w.css('#general-timerBadge').is_selected()
    w.click('#general-timerBadge')
    section(w, 'Advanced')
    assert not w.css('#general-diagMode').is_selected()
    w.click('#general-diagMode')
    revision += 1
    options = save(w, revision)['legacy']['options']
    assert {key: options[key] for key in GENERAL_VALUES} == GENERAL_VALUES
    assert options['timerBadge'] is False and options['diagMode'] is True

    assert w.settings()['workspace']['revision'] == revision
    nav(w, 'General settings')
    assert_general(w, editable=True)
    assert value(w, '#general-orm') == '4'
    assert ADVANCED_NAME in w.text('#general-override-rules')
    assert '3/3' in w.text('#general-override-remaining')
    shot(w, 'temporary-overrides', '#general-temporary-overrides')
    w.tab(w.root + 'override.html')
    until(lambda: w.css('#alertOverrideActivated').is_displayed(), 'fixed-duration override did not activate')
    assert w.text('#alertLimitLeft') == '2'
    assert ADVANCED_NAME in w.text('#alertOverrideSetList')
    w.b.close()
    w.edit()
    until(lambda: '2/3' in w.text('#general-override-remaining'), 'open settings did not reflect the used override')
    shot(w, 'general-settings', '#general-countdown')
    section(w, 'Advanced')
    assert w.css('#general-diagMode').is_selected()
    w.click('#general-diagnostics')
    until(lambda: w.css('#testURL').is_enabled(), 'diagnostics did not open')
    fill(w, '#url', 'not a URL')
    w.click('#testURL')
    until(lambda: w.css('#url').get_attribute('aria-invalid') == 'true', 'invalid address not reported')
    fill(w, '#url', 'https://reading.example/restricted')
    w.click('#testURL')
    until(lambda: 'URL test complete' in w.text('#diagnostic-status'), 'saved URL test failed')
    results = value(w, '#results')
    assert f'Advanced block set: {ADVANCED_NAME}\nMatches for blocking' in results, results
    assert 'Website restriction: Alpha allowance' in results and 'Does not match for blocking' in results
    shot(w, 'diagnostics', '#results')
    assert w.settings()['workspace']['revision'] == revision
    print('PASS the override tool honored the quota, the open editor updated, and Diagnostics tested both types of rule.', flush=True)

    # Stage an open window without making the window planner part of this test.
    staged = w.commit(lambda config: config['protection'].update(
        enabled=True, surfaces=['general'], windows=[dict(days=list(range(7)), start='10:00', end='10:30')]))
    revision += 1
    assert staged['workspace']['revision'] == revision
    until(lambda: 'Editing open' in w.text('#window-status'), 'the staged editing window did not open')
    nav(w, 'Protection')
    disclose(w, '#protection-advanced-access')
    select(w, '#general-oa', '2')
    shot(w, 'protection-advanced-access', '#protection-advanced-access')
    w.click('#save')
    until(lambda: w.css('#confirm').is_displayed(), 'saving Advanced access did not require confirmation')
    review = w.text('#dialog-body')
    assert 'Random access code' in review and 'This tab will lock when you save' in review, review
    assert w.op('status')['revision'] == revision, 'the challenge was saved without confirmation'
    w.click('#dialog-accept')
    revision += 1
    until(lambda: w.text('#view-title') == 'Settings locked' and w.text('#settings-access') == 'Unlock settings',
          'saving the Advanced challenge did not lock settings')

    w.clock(CLOCK.replace(hour=11))
    status = w.op('status')
    assert status['revision'] == revision and status['label'].startswith('Locked until')
    challenge = status['challenge']
    assert challenge['mode'] == 'code' and len(challenge['code']) == 32
    unlocked = w.op('unlock', value=challenge['code'])
    assert unlocked['workspace']['config']['legacy']['options']['oa'] == '2'
    until(lambda: w.text('#settings-access') == 'Lock settings' and w.text('#window-status').startswith('Locked until'),
          'passing the challenge did not leave settings visible during the closed window')

    nav(w, 'General settings')
    assert_general(w, editable=False)
    section(w, 'Advanced')
    diagnostics = w.css('#general-diagMode')
    assert diagnostics.is_selected() and not diagnostics.is_enabled()
    nav(w, 'Protection')
    disclose(w, '#protection-advanced-access')
    assert value(w, '#general-oa') == '2' and not w.css('#general-oa').is_enabled()
    assert not w.css('#draft-bar').is_displayed()

    w.clock(CLOCK + timedelta(days=1))
    until(lambda: 'Editing open' in w.text('#window-status'), 'settings did not reopen in the next editing window')
    nav(w, 'General settings')
    until(lambda: '3/3' in w.text('#general-override-remaining'), 'daily override quota did not reset')
    nav(w, ADVANCED_NAME)
    assert w.css('.advanced-editor').get_attribute('data-advanced-set') == '2'
    assert value(w, '#advanced-setName') == ADVANCED_NAME
    assert not w.css('#advanced-options').get_property('open')
    disclose(w, '#advanced-options')
    assert w.css('#advanced-regexpBlock').is_displayed() and value(w, '#advanced-regexpBlock') == ADVANCED_PATTERN
    assert value(w, '#advanced-customMsg') == INITIAL_MESSAGE
    fill(w, '#advanced-customMsg', SAVED_MESSAGE)
    revision += 1
    assert save(w, revision)['legacy']['options']['customMsg2'] == SAVED_MESSAGE

    assert w.settings()['workspace']['revision'] == revision
    nav(w, ADVANCED_NAME)
    assert value(w, '#advanced-customMsg') == SAVED_MESSAGE
    shot(w, 'advanced-restriction', '#advanced-customMsg')
    print('PASS General and Advanced restriction controls survived reload; the Advanced access challenge locked settings, and unlocking did not bypass the editing window.', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--firefox', required=True)
    parser.add_argument('--screenshots', type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        xpi = Path(temp) / 'website.xpi'
        package(xpi)
        browser = Marionette(bin=args.firefox, port=0, headless=True,
                             app_args=['--remote-allow-system-access'], gecko_log='-')
        try:
            browser.start_session()
            browser.set_window_rect(width=1280, height=960)
            w = Walk(browser, args.screenshots)
            w.install(xpi)
            with ThreadingHTTPServer(('127.0.0.1', 0), editor['helpers']['Media']) as server:
                Thread(target=server.serve_forever, daemon=True).start()
                try:
                    scenario(w, server.server_port)
                finally:
                    server.shutdown()
        finally:
            browser.cleanup()


if __name__ == '__main__':
    main()
