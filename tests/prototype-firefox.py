"""Isolated GM4-57 prototype walkthrough. Requires Firefox and marionette_driver.
Usage: python tests/prototype-firefox.py --firefox <binary> [--screenshots <dir>] [--preview-parity | --preview-presentation]
The driver creates a disposable profile; the server serves only the prototype.
"""
import argparse
import hashlib
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
import runpy
from threading import Thread

from marionette_driver import By
from marionette_driver.keys import Keys
from marionette_driver.marionette import Marionette
from marionette_driver.wait import Wait


PreviewHandler = runpy.run_path(str(Path(__file__).resolve().parents[1]/'serve-prototype.py'))['PreviewHandler']


class QuietHandler(PreviewHandler):
    def do_GET(self):
        if self.path == '/settings/test-blocklist.txt':
            body=b'example.test\n+example.test/work/*\n'
            self.send_response(200);self.send_header('Content-Type','text/plain');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
        else:
            super().do_GET()

    def log_message(self, *args):
        pass


def screenshotter(browser, screenshots):
    def shot(name, selector=None):
        if screenshots:
            screenshots.mkdir(parents=True, exist_ok=True)
            element=browser.find_element(By.CSS_SELECTOR,selector) if selector else None
            (screenshots / (name + '.png')).write_bytes(browser.screenshot(element=element, format='binary', full=False))
    return shot


def walkthrough(browser, url, screenshots):
    css = lambda selector: browser.find_element(By.CSS_SELECTOR, selector)
    many = lambda selector: browser.find_elements(By.CSS_SELECTOR, selector)
    click = lambda selector: css(selector).click()
    edit = lambda key: css('[data-editor-key="' + key + '"]')
    preview = lambda key: click('[data-preview-control="' + key + '"]')
    scenario = lambda key: choice(css('[data-preview-control=scenario]'), key)
    text = lambda selector: css(selector).text
    wait = lambda condition: Wait(browser, timeout=10, interval=.05).until(lambda _: condition())

    def nav(name):
        if css('#browse').is_displayed() and css('#browse').get_attribute('aria-expanded') == 'false':
            click('#browse')
        browser.find_element(By.XPATH, f"//button[.//span[@class='name' and text()='{name}']]").click()

    def section(label):
        browser.find_element(By.XPATH, f"//nav[@id='sections']/button[text()='{label}']").click()

    shot=screenshotter(browser,screenshots)

    def enter(field, value):
        field.clear()
        field.send_keys(value)
        assert field.get_property('value') == value, (field.get_property('value'),value)

    def choice(field, value):
        control = 'input[type=radio]' if field.tag_name == 'fieldset' else 'option'
        field.find_element(By.CSS_SELECTOR, f'{control}[value="{value}"]').click()

    def selected(key):
        return edit(key).find_element(By.CSS_SELECTOR, 'input:checked').get_property('value')

    def explanations(key):
        radios = edit(key).find_elements(By.CSS_SELECTOR, 'input[type=radio]')
        help_text = {}
        for radio in radios:
            help_node = css('#' + radio.get_attribute('aria-describedby'))
            assert radio.is_displayed() and help_node.is_displayed() and help_node.text.strip()
            help_text[radio.get_property('value')] = help_node.text
        return help_text

    def fact(key):
        return css(f'[data-editor-detail="{key}"] > summary')

    def clock(field, value):
        # Firefox's segmented native time control varies by OS locale. Exercise the
        # input event with its standard 24-hour value on this disposable profile.
        assert field.is_displayed() and field.is_enabled() and field.get_attribute('type') == 'time'
        browser.execute_script("let [field, value] = arguments; field.value = value; field.dispatchEvent(new Event('input', {bubbles:true}));", script_args=[field, value])
        assert field.get_property('value') == value

    def save(revision):
        click('#save')
        wait(lambda: f'Saved version {revision}.' in text('#notice'))

    def discard():
        click('#discard'); click('#dialog-accept'); wait(lambda: not css('#draft-bar').is_displayed())

    def no_overflow():
        width, scroll = browser.execute_script('return [window.innerWidth, document.documentElement.scrollWidth]')
        assert scroll <= width, (width, scroll)
        return width

    browser.navigate(url)
    wait(lambda: text('#window-status') == 'Editing open until 10:20')
    assert text('#view-title') == 'YouTube' and edit('yt-short-amount').get_property('value') == '40'
    no_overflow(); shot('desktop-editor')
    shot('site-restrictions', '.ed-site-rules')
    # Opening a shared rule from the list must not dirty the draft.
    click('[data-rule-id="entertainment"] .ed-open-shared')
    assert text('#view-title') == 'Entertainment' and 'YouTube, Reddit, Discord' in fact('entertainment-scope').text
    nav('YouTube')
    assert not css('#draft-bar').is_displayed() and text('#domains') == 'Edit domains (3)'
    section('History'); click('#domains')
    patterns, exceptions = many('#dialog-body [data-domain-field]')
    initial = patterns.get_property('value')
    assert 'youtube.com' in initial
    enter(patterns, 'not a domain'); assert not css('#dialog-accept').is_enabled()
    patterns.send_keys(Keys.ESCAPE); assert not css('#draft-bar').is_displayed()
    section('Preview'); click('#domains'); patterns, exceptions = many('#dialog-body [data-domain-field]')
    assert patterns.get_property('value') == initial
    enter(patterns, 'example.org'); enter(exceptions, 'example.org/private/*')
    enter(css('#dialog-body input'), 'Example'); click('#dialog-accept')
    assert text('#domains') == 'Edit domains (1)' and text('#view-title') == 'Example' and css('#save').is_displayed()
    nav('Reddit'); nav('Example'); click('#domains')
    patterns, exceptions = many('#dialog-body [data-domain-field]')
    assert patterns.get_property('value') == 'example.org' and exceptions.get_property('value') == 'example.org/private/*'
    css('#confirm button[value=cancel]').click(); discard(); assert text('#domains') == 'Edit domains (3)'
    print('PASS domain editor across tabs: cancel, validation, staged changes, navigation and discard.')
    amount = edit('yt-short-amount')
    click('[data-rule-id=yt-short] .ed-value .ed-unit')
    assert css(':focus') == amount and edit('yt-short-options').get_attribute('aria-expanded') == 'false'
    enter(amount, '0.01'); assert not edit('yt-short-amount-less').is_enabled()
    enter(amount, '129600'); assert not edit('yt-short-amount-more').is_enabled()
    enter(edit('yt-short-amount'), '50')
    click('#discard'); assert css('#confirm').is_displayed()
    shot('confirm-discard', '#confirm')
    css('#confirm button[value=cancel]').send_keys(Keys.ESCAPE)
    wait(lambda: not css('#confirm').is_displayed())
    assert amount.get_property('value') == '50' and css(':focus').get_attribute('id') == 'discard'
    nav('Reddit'); nav('YouTube')
    assert edit('yt-short-amount').get_property('value') == '50'
    section('Preview')
    assert 'Short-term limit: 5 min → 15 min left' in text('.preview-impact')
    assert 'Allowance left: 5 min → 15 min' in text('.preview-impact')
    scenario('three')
    assert 'Entry delay: 60 s' in text('.preview-gate-title') and text('.preview-balance h3') == 'Allowance left: 3 min'
    assert 'Short-term limit: 5 min → 15 min left' in text('.preview-impact')
    assert 'Allowance unchanged: 3 min (limited by Daily limit)' in text('.preview-impact')
    assert not css('.preview-comparison').is_displayed()
    shot('compare-allowances','.preview-gate')
    click('[data-preview-detail=rule-details] > summary')
    assert [e.text for e in many('.preview-amount')] == ['3 min', '3 min']
    save(1); section('History')
    first = css('#content article'); assert '40 → 50' in first.text
    assert len(first.find_elements(By.CSS_SELECTOR, ':scope > ul > li')) == 1
    print('PASS YouTube 40 → 50 only; comparison 5 → 15, both capped at 3 by daily limit.')

    nav('Discord'); edit('dc-daily-options').send_keys(Keys.ENTER)
    assert edit('dc-daily-amount').get_property('value') == '80' and not edit('dc-daily-enabled').is_selected()
    assert 'per day' in text('[data-rule-id=dc-daily] .ed-primary-fact')
    assert 'Midnight local time' in fact('dc-daily-refill').text and 'All day, every day' in fact('dc-daily-schedule').text
    assert not edit('dc-daily-reset-time').is_displayed() and not css('#draft-bar').is_displayed()
    shot('daily-limit', '[data-rule-id=dc-daily]')
    fact('dc-daily-refill').send_keys(Keys.ENTER)
    assert not edit('dc-daily-method').is_displayed()
    clock(edit('dc-daily-reset-time'), '04:00')
    assert '4:00 AM' in fact('dc-daily-refill').text and not edit('dc-daily-enabled').is_selected()
    section('History'); click('#content article details > summary'); assert '4:00 AM' in css('#content article details').text
    section('Rules'); edit('dc-daily-options').click(); fact('dc-daily-refill').click()
    fact('dc-daily-pattern').click(); choice(edit('dc-daily-period-preset'), 'week')
    choice(edit('dc-daily-reset-day'), '5'); assert 'Friday at 4:00 AM' in fact('dc-daily-refill').text
    assert 'per week' in text('[data-rule-id=dc-daily] .ed-primary-fact')
    choice(edit('dc-daily-period-preset'), 'day')
    assert edit('dc-daily-reset-time').get_property('value') == '04:00'
    choice(edit('dc-daily-period-preset'), 'week'); assert 'Friday at 4:00 AM' in fact('dc-daily-refill').text
    choice(edit('dc-daily-period-preset'), 'day')
    clock(edit('dc-daily-reset-time'), ''); click('#save'); wait(lambda: 'valid reset time' in text('#notice'))
    clock(edit('dc-daily-reset-time'), '00:00')
    assert not css('#draft-bar').is_displayed()
    daily = edit('dc-daily-enabled')
    print('PASS daily and weekly clock edits, invalid reset recovery, readable history; disabled state retained.')
    daily.send_keys(Keys.SPACE); assert daily.is_selected()
    assert edit('dc-daily-amount').get_property('value') == '80' and not edit('dc-hourly-enabled').is_selected() and not edit('dc-entry-enabled').is_selected()
    click('#clock-tools summary');click('#next-boundary');assert text('#window-status') == 'Locked until 12:00'
    assert not edit('dc-daily-enabled').is_enabled() and not css('#save').is_enabled();shot('locked-editor')
    fact('discord-tracking').click()
    assert len(explanations('discord-basis')) == 4 and not edit('discord-basis-audio').is_enabled()
    assert text('#domains').startswith('View domains'); click('#domains')
    assert all(f.get_property('readOnly') or not f.is_enabled() for f in many('#dialog-body :is(input,textarea)'))
    assert not css('#dialog-accept').is_displayed(); css('#confirm button[value=cancel]').click()
    browser.find_element(By.TAG_NAME, 'body').send_keys(Keys.CONTROL,'s',Keys.NULL)
    wait(lambda: 'draft is retained' in text('#notice'))
    click('#next-boundary'); assert text('#window-status').startswith('Editing open until 12:20')
    assert edit('dc-daily-enabled').is_selected() and css('#save').is_enabled()
    save(2);click('#clock-tools summary');section('History');assert len(css('#content article').find_elements(By.CSS_SELECTOR, ':scope > ul > li')) == 1
    print('PASS Discord daily-only change; closing rejected Ctrl+S; reopening retained unsaved draft.')

    baseline = many('#content article')[-1]; baseline.find_element(By.TAG_NAME, 'button').click(); click('#dialog-accept')
    assert 'unsaved' in text('#draft-status');shot('restore-draft');save(3)
    nav('YouTube'); assert edit('yt-short-amount').get_property('value') == '40';section('Preview');scenario('canonical-fresh')
    assert 'Entry delay' in text('.preview-gate-title');preview('start-wait');preview('finish-wait');preview('background-audio');preview('advance-15m')
    assert 'Repeat interruption' in text('.preview-gate-title') and 'Allowance left: 25 min' in text('.preview-balance') and 'Limiting rule: Short-term limit' in text('.preview-balance')
    preview('advance-5m');assert 'Repeat interruption: 60 s' in text('.preview-gate-title');shot('interruption','.preview-gate')
    preview('canonical-run');assert 'blocked by Short-term limit' in text('.preview-gate-title') and 'Daily limit: 140 min left' in text('.preview-balance')
    preview('reset-steps'); assert 'Entry delay' in text('.preview-gate-title') and css('[data-preview-control=scenario]').get_property('value') == 'canonical-fresh'
    print('PASS restore through new version; canonical repeat wait and hard block at 0/140.')

    section('Rules'); fact('youtube-add-picker').click()
    assert 'even if time remains' in text('#youtube-add-block-help') and not css('#draft-bar').is_displayed()
    edit('youtube-add-budget').click(); added = css(':focus').get_attribute('data-editor-key'); assert added.endswith('-amount') and not added.startswith('yt-short')
    assert edit(added[:-7]+'-period-preset').is_displayed()
    shot('add-restriction', '[data-rule-id="' + added[:-7] + '"]')
    discard(); edit('yt-short-options').click(); fact('yt-short-refill').click(); fact('yt-short-pattern').click()
    examples = explanations('yt-short-method')
    assert all(fragment in examples[method] for method, fragment in {
        'fixed':'2 hours from midnight', 'rolling':'3:10–3:20', 'anchored':'first use at 1:10', 'regen':'3 minutes away',
        'break':'one 80-minute break', 'scheduled':'30 at 4 PM',
    }.items())
    assert selected('yt-short-method') == 'fixed' and not css('#draft-bar').is_displayed()
    shot('reset-choices', '#rule-editor-yt-short-method')
    edit('yt-short-method-fixed').send_keys(Keys.ARROW_DOWN)
    assert selected('yt-short-method') == 'rolling' and css(':focus').get_attribute('data-editor-key') == 'yt-short-method-rolling'
    assert 'Each minute returns' in fact('yt-short-refill').text and not many('[data-editor-key=yt-short-offset]')
    choice(edit('yt-short-method'), 'anchored'); assert 'after first use' in fact('yt-short-refill').text
    choice(edit('yt-short-method'), 'regen')
    assert not many('[data-editor-key=yt-short-period-preset]') and 'pausing playback' in explanations('yt-short-awayBasis')['inactive']
    recovery_example = '[data-editor-recovery-example=yt-short]'
    minimum = lambda: edit('yt-short-minBreak')
    recovery_start = lambda: edit('yt-short-recoveryStart')
    assert minimum().get_property('value') == '0' and not recovery_start().is_displayed()
    assert 'full after 120 minutes' in text(recovery_example)
    enter(edit('yt-short-away'), '2')
    assert 'full after 80 minutes' in text(recovery_example)
    enter(minimum(), '30')
    assert recovery_start().is_displayed() and recovery_start().get_property('value') == 'retroactive'
    assert 'restores 15 minutes' in text(recovery_example) and '80 minutes in one break' in text(recovery_example)
    assert 'Breaks shorter than the minimum leave the balance unchanged' in text(recovery_example)
    shot('break-recovery', '[data-editor-detail=yt-short-refill]')
    choice(recovery_start(), 'delayed')
    assert 'restores 0 minutes' in text(recovery_example) and '110 minutes in one break' in text(recovery_example)
    enter(edit('yt-short-earn'), '2')
    assert '70 minutes in one break' in text(recovery_example)
    choice(recovery_start(), 'retroactive'); enter(edit('yt-short-amount'), '10')
    assert 'restores 10 minutes' in text(recovery_example) and '30 minutes in one break' in text(recovery_example)
    enter(edit('yt-short-amount'), '40'); enter(edit('yt-short-earn'), '1')
    choice(edit('yt-short-awayBasis'), 'inactive')
    assert 'without counted use' in fact('yt-short-refill').text and 'without counted use' in text(recovery_example)
    enter(minimum(), '10081')
    assert minimum().get_attribute('aria-invalid') == 'true'
    assert 'Minimum uninterrupted break: enter a whole number from 0 to 10080' in text('[data-rule-id=yt-short] .ed-errors')
    enter(minimum(), '0')
    assert minimum().get_attribute('aria-invalid') is None and not recovery_start().is_displayed()
    assert 'full after 80 minutes' in text(recovery_example)
    enter(minimum(), '30'); choice(recovery_start(), 'delayed')
    choice(edit('yt-short-method'), 'break')
    assert minimum().get_property('value') == '80' and selected('yt-short-awayBasis') == 'inactive'
    assert not many('[data-editor-key=yt-short-earn], [data-editor-key=yt-short-recoveryStart]')
    assert 'after 80 minutes without counted use' in fact('yt-short-refill').text
    assert 'resets to 40 minutes, even if time remains' in text(recovery_example)
    enter(minimum(), '0')
    assert 'Minimum uninterrupted break: enter a whole number from 1 to 10080' in text('[data-rule-id=yt-short] .ed-errors')
    enter(minimum(), '75'); choice(edit('yt-short-awayBasis'), 'left')
    assert 'After 75 minutes with no matching tabs open' in text(recovery_example)
    choice(edit('yt-short-method'), 'scheduled')
    assert edit('yt-short-add-grant').is_displayed() and not many('[data-editor-key=yt-short-away]')
    choice(edit('yt-short-method'), 'break'); assert minimum().get_property('value') == '75'
    choice(edit('yt-short-method'), 'regen')
    assert minimum().get_property('value') == '30' and recovery_start().get_property('value') == 'delayed'
    assert selected('yt-short-awayBasis') == 'left'
    choice(edit('yt-short-method'), 'break')
    section('Preview'); scenario('twenty')
    rule_details = css('[data-preview-detail=rule-details]')
    if not rule_details.get_property('open'):
        rule_details.find_element(By.TAG_NAME, 'summary').click()
    draft_short_limit = lambda: next(card.text for card in many('.preview-result:last-child .preview-budget') if card.text.startswith('Short-term limit'))
    assert 'Reset: Full allowance returns after 75 minutes away in one break' in draft_short_limit()
    preview('close')
    assert 'Next reset:' in draft_short_limit()
    section('Rules'); edit('yt-short-options').click(); fact('yt-short-refill').click(); fact('yt-short-pattern').click()
    choice(edit('yt-short-method'), 'rolling')
    fact('youtube-tracking').click(); assert 'silent tabs' in explanations('youtube-basis')['focused-audio']
    choice(edit('youtube-basis'), 'focused-audio'); assert 'playing audio' in fact('youtube-tracking').text
    fact('yt-short-schedule').click(); choice(edit('yt-short-schedule-mode'), 'custom')
    choice(edit('yt-short-schedule-0-days'), 'weekdays')
    clock(edit('yt-short-schedule-0-start'), '22:00'); clock(edit('yt-short-schedule-0-end'), '02:00')
    assert 'Weekdays, 10:00 PM–2:00 AM (next day)' in fact('yt-short-schedule').text
    choice(edit('yt-short-schedule-mode'), 'all'); assert 'All day, every day' in fact('yt-short-schedule').text
    choice(edit('yt-short-schedule-mode'), 'custom'); assert 'Weekdays, 10:00 PM' in fact('yt-short-schedule').text
    choice(edit('yt-short-schedule-0-days'), 'custom'); edit('yt-short-schedule-0-day-5').click()
    edit('yt-short-add-schedule').click(); assert '2:00 AM (next day)' in fact('yt-short-schedule').text
    nav('Entertainment'); assert 'YouTube, Reddit, Discord' in fact('entertainment-scope').text
    fact('entertainment-scope').click(); assert [e.text.splitlines()[0] for e in many('.ed-members label') if e.find_element(By.TAG_NAME,'input').is_selected()] == ['YouTube','Reddit','Discord']
    edit('entertainment-options').click(); assert 'Midnight local time' in fact('entertainment-refill').text
    nav('YouTube'); edit('yt-short-options').click()
    assert selected('yt-short-method')=='rolling' and selected('youtube-basis')=='focused-audio'
    fact('yt-short-schedule').click(); assert edit('yt-short-schedule-0-start').get_property('value')=='22:00'
    discard(); edit('yt-short-options').click(); assert selected('yt-short-method')=='fixed'
    edit('yt-repeat-options').click(); assert 'Same as entry delay (60 s)' in fact('yt-repeat-duration').text
    fact('yt-repeat-duration').click(); assert 'future changes' in explanations('yt-repeat-inherit')['entry']
    choice(edit('yt-repeat-inherit'), 'independent'); enter(edit('yt-repeat-waitSeconds'), '75')
    fact('yt-repeat-wait').click()
    restart = edit('yt-repeat-focus').is_selected()
    edit('yt-repeat-focus').click()
    assert ('restarts on focus loss' in fact('yt-repeat-wait').text) != restart
    fact('yt-repeat-finish').click(); choice(edit('yt-repeat-continue'), 'false')
    assert '75 s' in fact('yt-repeat-duration').text and 'Click Continue' in fact('yt-repeat-finish').text
    discard()
    print('PASS all six reset choices, keyboard selection, live recovery math and validation, preserved method settings, explained tracking, restrictions and waits.')

    # Keep two tabs with genuine independent drafts. A save from the stale tab must not overwrite the first.
    tab1=browser.current_window_handle
    tab2=browser.open(type='tab')['handle'];browser.switch_to_window(tab2);browser.navigate(url)
    wait(lambda: text('#view-title')=='YouTube');enter(edit('yt-short-amount'),'55');browser.switch_to_window(tab1)
    enter(edit('yt-short-amount'),'45');save(4);browser.switch_to_window(tab2)
    wait(lambda: 'Another version was saved' in text('#draft-caption'));click('#save')
    wait(lambda: 'newer version' in text('#notice').lower());assert '55' in text('#content') and '45' in text('#content')
    discard();nav('YouTube');assert edit('yt-short-amount').get_property('value')=='45'
    print('PASS two-tab conflict: protected 45-minute save, retained 55-minute draft for comparison.')

    # Firefox's desktop window has a minimum outer width. Real page zoom gives
    # a narrow CSS viewport without changing DOM, app CSS or simulated state.
    browser.set_window_rect(width=780,height=1500)
    old=browser.execute_script('return window.devicePixelRatio')
    with browser.using_context('chrome'):
        browser.execute_script('window.ZoomManager.setZoomForBrowser(window.gBrowser.selectedBrowser, 2)')
    wait(lambda: browser.execute_script('return window.devicePixelRatio') / old >= 1.99)
    width=no_overflow();assert width<=400,width
    click('#domains'); no_overflow(); assert text('#dialog-title')=='Domains for YouTube'; css('#confirm button[value=cancel]').click()
    edit('yt-short-amount').click()
    edit('yt-short-amount-more').click();assert edit('yt-short-amount').get_property('value')=='50'
    css('body').send_keys(Keys.CONTROL,Keys.HOME,Keys.NULL)
    shot('narrow-editor')
    edit('yt-daily-options').click(); no_overflow(); shot('narrow-daily-limit', '[data-rule-id=yt-daily]')
    fact('yt-daily-refill').send_keys(Keys.ENTER); no_overflow()
    fact('yt-daily-pattern').click(); assert len(explanations('yt-daily-method')) == 6
    no_overflow(); shot('narrow-reset-choices', '#rule-editor-yt-daily-method')
    choice(edit('yt-daily-method'), 'regen')
    enter(edit('yt-daily-minBreak'), '30')
    assert edit('yt-daily-recoveryStart').is_displayed()
    no_overflow(); shot('narrow-break-recovery', '[data-editor-detail=yt-daily-refill]')
    section('Preview');no_overflow();section('Rules');discard()
    nav('Protection'); assert not css('#domains').is_displayed() and css('#schedule-track').is_displayed()
    no_overflow(); click('#protection-surfaces > summary'); assert 'about:debugging' in text('#content')
    css('input[role=switch]').click(); assert 'After saving' in text('.protection-outcome')
    selected_surfaces = [e.get_attribute('data-surface') for e in many('#protection-surfaces input[data-surface]') if e.is_selected() and e.get_attribute('data-surface').startswith('about:')]
    click('#save'); no_overflow()
    assert text('#dialog-accept') == 'Save and turn off'
    assert all(target in text('#dialog-body') for target in selected_surfaces) and 'not locked by this schedule' in text('#dialog-body')
    shot('narrow-turn-off', '#confirm'); css('#confirm button[value=cancel]').click()
    nav('Review guide'); assert css('#draft-bar').is_displayed() and 'Review decisions' in text('#content'); discard()
    assert not css('.toolbar').is_displayed()
    print(f'PASS narrow Firefox at {width} CSS px and 200% page zoom; amount controls and preview fit.')

    # A real HTTP list is fetched explicitly; visiting a test URL below never navigates Firefox.
    nav('LinkedIn'); click('#domains');click('#matching-advanced > summary');click('#matching-hosted > summary')
    enter(css('#matching-remote-url'),url+'test-blocklist.txt');click('#matching-remote-load')
    wait(lambda:css('#dialog-accept').is_enabled() and 'Refresh' in text('#matching-remote-load'))
    click('#dialog-accept'); fact('linkedin-blocking-options').click(); fact('linkedin-response').click();choice(edit('linkedin-blockAction'),'filter')
    choice(edit('linkedin-filter'),'grayscale');enter(edit('linkedin-filterIntensity'),'45');edit('linkedin-mute').click()
    edit('li-block-options').click();fact('li-block-advanced').click();edit('li-block-allowOverride').click()
    edit('li-block-allowOverLock').click()
    section('Preview')
    def show_preview_detail(name):
        panel=css(f'details[data-preview-detail="{name}"]')
        if not panel.get_property('open'): panel.find_element(By.TAG_NAME,'summary').click()
    def test_address(address):
        show_preview_detail('page-test');enter(css('[data-preview-control=page-url]'),address);preview('page-test-submit')
    def draft_state(state):
        return css(f'.preview-gate-{state}').is_displayed()
    test_address('https://example.test/work/report');assert draft_state('allowed')
    test_address('https://example.test/watch');assert draft_state('blocked') and 'grayscale' in text('.preview-gate').lower()
    assert css('.preview-sample').value_of_css_property('filter') == 'grayscale(0.45)'
    assert '→ Access filtered' in text('.preview-impact')
    show_preview_detail('rule-details'); assert css('.preview-result:first-child .preview-state-allowed').is_displayed()
    show_preview_detail('timed-access');enter(css('[data-preview-control=timer-minutes]'),'1');preview('timer-override')
    assert draft_state('allowed');preview('advance-1m');assert draft_state('blocked')
    show_preview_detail('timed-access');enter(css('[data-preview-control=timer-minutes]'),'1');preview('timer-lockdown')
    show_preview_detail('timed-access');preview('timer-override');assert draft_state('blocked')
    assert browser.get_url()==url;no_overflow();shot('compatibility-preview')
    discard()
    print('PASS hosted-list match and exception, filtered block, saved/draft comparison, override expiry and lockdown precedence.')

    section('Rules');edit('li-block-options').click();fact('li-block-advanced').click();edit('li-block-lockWhileBlocked').click()
    click('#save');wait(lambda:'Saved version' in text('#notice'))
    assert text('#domains').startswith('View domains') and not edit('li-block-enabled').is_enabled()
    section('Preview');scenario('clean');show_preview_detail('starting-conditions')
    start=css('[data-preview-control=start-time]');clock(start,'09:00')
    browser.execute_script("arguments[0].dispatchEvent(new Event('change', {bubbles:true}))",script_args=[start])
    wait(lambda: css('[data-preview-control=scenario]').get_property('value') == 'custom')
    test_address('https://unrelated.example/');assert draft_state('allowed')
    section('Rules');assert text('#domains').startswith('View domains') and not edit('li-block-enabled').is_enabled()
    nav('YouTube');assert edit('yt-short-amount').is_enabled()
    print('PASS an exempt page in Preview cannot unlock the saved rule; unrelated websites remain editable.')

    nav('Protection'); click('#protection-access > summary'); choice(css('#settings-access-mode'),'code')
    click('#save'); click('#dialog-accept'); wait(lambda: text('#settings-access')=='Unlock settings')
    assert text('#view-title')=='Settings locked' and not css('#sidebar').is_displayed()
    click('#settings-access'); enter(css('#dialog-body input'),'WRONG');click('#dialog-accept')
    wait(lambda:'did not match' in text('#notice')); assert text('#view-title')=='Settings locked'
    click('#settings-access'); code=text('#dialog-body p').split()[-1];enter(css('#dialog-body input'),code);click('#dialog-accept')
    wait(lambda:text('#view-title')=='Protection');nav('YouTube')
    assert edit('yt-short-amount').is_enabled(); click('#clock-tools summary');click('#next-boundary')
    assert text('#settings-access')=='Unlock settings' and text('#view-title')=='Settings locked'
    click('#settings-access'); code=text('#dialog-body p').split()[-1];enter(css('#dialog-body input'),code);click('#dialog-accept')
    assert not edit('yt-short-amount').is_enabled() and text('#window-status').startswith('Locked until')
    print('PASS settings challenge: wrong code rejected, correct code admitted, window closure still wins.')


def planner_walkthrough(browser, url, screenshots):
    """Exercise the ruler and exact-time rows in an independent saved workspace."""
    css = lambda selector: browser.find_element(By.CSS_SELECTOR, selector)
    many = lambda selector: browser.find_elements(By.CSS_SELECTOR, selector)
    click = lambda selector: css(selector).click()
    text = lambda selector: css(selector).text
    wait = lambda condition: Wait(browser, timeout=10, interval=.05).until(lambda _: condition())
    pointer = lambda: browser.actions.sequence('pointer', 'planner-mouse', pointer_params={'pointerType':'mouse'})
    keyboard = lambda: browser.actions.sequence('key', 'planner-keyboard')
    track = '#schedule-track'
    placement = '#schedule-placement-time'
    initial = [('10:00','10:20'), ('12:00','12:20')]

    def open_protection():
        if css('#browse').is_displayed() and css('#browse').get_attribute('aria-expanded') == 'false':
            click('#browse')
        browser.find_element(By.XPATH, "//button[.//span[@class='name' and text()='Protection']]").click()
        assert css('#protection-windows').is_displayed() and css(track).is_displayed()

    def rows():
        return many('#intervals > li')

    def field(row, edge):
        return row.find_element(By.CSS_SELECTOR, f'[data-time={edge}]')

    def pair(row):
        return tuple(field(row, edge).get_property('value') for edge in ('start','end'))

    def assert_times(expected):
        assert [pair(row) for row in rows()] == expected, ([pair(row) for row in rows()], expected)

    def row_for(times):
        for row in rows():
            if pair(row) == times: return row
        raise AssertionError((times, [pair(row) for row in rows()]))

    def type_time(times, edge, value):
        control = field(row_for(times), edge)
        assert control.get_attribute('type') == 'text'
        control.clear()
        control.send_keys(value)
        assert control.get_property('value') == value, (value, control.get_property('value'))
        control.send_keys(Keys.TAB)
        result = (value,times[1]) if edge == 'start' else (times[0],value)
        assert row_for(result)
        return result

    def days(times, preset):
        row = row_for(times)
        select = row.find_element(By.CSS_SELECTOR, '.window-days select')
        if not select.is_displayed():
            row.find_element(By.CSS_SELECTOR, '.window-days summary').click()
        select.find_element(By.CSS_SELECTOR, f'option[value={preset}]').click()
        return row_for(times)

    def top():
        css('body').send_keys(Keys.CONTROL, Keys.HOME, Keys.NULL)

    def rect(node):
        return browser.execute_script("""
          const r=arguments[0].getBoundingClientRect();
          return [r.left,r.top,r.width,r.height];
        """, script_args=[node])

    def axis(time):
        h, m, *seconds = map(int, time.split(':'))
        return ((h * 60 + m + (seconds[0] / 60 if seconds else 0) - 360) % 1440) / 1440

    def ruler_point(time):
        left, y, width, height = rect(css(track))
        return round(left + width * axis(time)), round(y + height / 2)

    def segment_at(time):
        left, _, width, _ = rect(css(track))
        target = left + width * axis(time)
        matches = [s for s in many('.interval-segment') if s.is_displayed() and abs(rect(s)[0] - target) < 2]
        assert len(matches) == 1, (time, target, len(matches))
        return matches[0]

    def place(time, start, end):
        top()
        pointer().pointer_move(*ruler_point(time)).perform()
        wait(lambda: css(placement).is_displayed() and start in text(placement) and end in text(placement))
        pointer().click().perform()

    def drag(start, mode, minutes, cancel=False):
        top()
        segment = segment_at(start)
        handle = segment.find_element(By.CSS_SELECTOR, f'[data-drag={mode}]')
        before = rect(segment)
        delta = round(rect(css(track))[2] * minutes / 1440)
        pointer().pointer_move(0, 0, origin=handle).pointer_down().pointer_move(delta, 0, duration=180, origin='pointer').perform()
        if cancel:
            # The resize must visibly preview, then Escape must undo it while the mouse is held.
            assert abs(rect(segment)[2] - before[2]) > 3
            keyboard().key_down(Keys.ESCAPE).key_up(Keys.ESCAPE).perform()
        pointer().pointer_up().perform()
        if cancel:
            assert all(abs(a-b) < 1 for a,b in zip(rect(segment_at(start)), before))

    def split_at(start):
        segment = segment_at(start)
        block = segment.find_element(By.XPATH, "./ancestor::*[contains(concat(' ',normalize-space(@class),' '),' interval-block ')][1]")
        parts = [rect(s) for s in block.find_elements(By.CSS_SELECTOR, '.interval-segment') if s.is_displayed()]
        left, _, width, _ = rect(css(track))
        assert len(parts) == 2 and abs(parts[0][1] - parts[1][1]) < 1
        assert abs(min(p[0] for p in parts) - left) < 2
        assert abs(max(p[0]+p[2] for p in parts) - left-width) < 2

    def add_at_clock():
        css('#protection-add-window').send_keys(Keys.SPACE)
        return ('10:00','10:30')

    def save(revision):
        click('#save'); click('#dialog-accept')
        wait(lambda: f'Saved version {revision}.' in text('#notice'))

    def discard():
        click('#discard'); click('#dialog-accept')
        wait(lambda: not css('#draft-bar').is_displayed())

    def no_overflow():
        width, scroll = browser.execute_script('return [window.innerWidth, document.documentElement.scrollWidth]')
        assert scroll <= width, (width, scroll)
        return width

    shot=screenshotter(browser,screenshots)

    browser.navigate(url)
    wait(lambda: text('#window-status') == 'Editing open until 10:20')
    open_protection(); assert_times(initial)
    assert not css('#draft-bar').is_displayed()
    type_time(initial[0], 'end', '10:04')
    click('#save')
    assert text('#dialog-accept') == 'Save and lock now' and 'will lock' in text('#dialog-body')
    assert all(target in text('#dialog-body') for target in ('about:addons','about:support','about:profiles','about:debugging'))
    css('#confirm button[value=cancel]').click()
    assert text('#window-status') == 'Editing open until 10:20'
    assert_times([('10:00','10:04'), initial[1]])
    discard(); assert_times(initial)
    place('16:00', '16:00', '16:30')
    click('#protection-enabled'); click('#save')
    assert text('#dialog-accept') == 'Save and turn off'
    assert [e.text for e in many('#dialog-body dd')] == ['Every day, 4:00 PM–4:30 PM']
    assert 'Window added' in text('#dialog-body') and 'website blocking' in text('#dialog-body')
    shot('turn-off-with-window', '#confirm')
    css('#confirm button[value=cancel]').click(); discard(); assert_times(initial)
    # Deliberately off-quarter pointer positions must snap, while text fields retain exact seconds.
    place('08:47', '08:45', '09:15')
    assert_times([('08:45','09:15'), *initial])
    drag('08:45', 'move', 65)
    assert_times([('09:45','10:15'), *initial])
    drag('09:45', 'start', -17)
    assert_times([('09:30','10:15'), *initial])
    drag('09:30', 'end', 32)
    overlap = ('09:30','10:45')
    assert_times([overlap, *initial])
    assert abs(rect(segment_at('09:30'))[1] - rect(segment_at('10:00'))[1]) > 1
    drag('09:30', 'end', 60, cancel=True)
    assert_times([overlap, *initial])

    place('05:46', '05:45', '06:15')
    assert_times([overlap, *initial, ('05:45','06:15')])
    split_at('05:45')
    split = type_time(('05:45','06:15'), 'start', '04:15:17')
    split = type_time(split, 'end', '07:45:33')
    split_at(split[0])
    evening = add_at_clock()
    evening = type_time(evening, 'start', '22:17:05')
    evening = type_time(evening, 'end', '02:04:33')
    row = days(evening, 'custom')
    checks = row.find_elements(By.CSS_SELECTOR, '.window-days input[type=checkbox]')
    assert len(checks) == 7 and all(c.is_displayed() and c.is_selected() for c in checks)
    checks[0].send_keys(Keys.SPACE)
    assert not row_for(evening).find_elements(By.CSS_SELECTOR, '.window-days input[type=checkbox]')[0].is_selected()
    row = days(evening, 'weekdays')
    assert 'Weekdays' in row.find_element(By.CSS_SELECTOR, '.window-days summary').text
    row = days(evening, 'weekends')
    summary = row.find_element(By.CSS_SELECTOR, '.window-days summary')
    assert 'Weekends' in summary.text
    if row.find_element(By.CSS_SELECTOR, '.window-days select').is_displayed(): summary.click()
    saved = [overlap, *initial, evening, split]
    assert_times(saved)
    top(); no_overflow(); shot('desktop-protection-planner')
    save(1)
    assert text('#window-status') == 'Editing open until 10:45'
    browser.navigate(url); wait(lambda: text('#window-status') == 'Editing open until 10:45')
    open_protection(); assert_times(saved)
    assert 'Weekends' in row_for(evening).find_element(By.CSS_SELECTOR, '.window-days summary').text
    print('PASS planner pointer placement, hover, snapping, move, both resize handles, Escape cancellation, overlap lanes, split ruler and exact second/day edits.')

    staged = add_at_clock()
    assert staged in [pair(row) for row in rows()]
    click('#clock-tools summary'); click('#next-boundary')
    assert text('#window-status') == 'Locked until 12:00'
    assert not css('#save').is_enabled() and not css('#protection-add-window').is_enabled()
    assert all(not f.is_enabled() or f.get_property('readOnly') for f in many('#intervals :is([data-time],select,[data-remove])'))
    locked_times = [pair(row) for row in rows()]
    assert staged in locked_times
    top()
    pointer().pointer_move(*ruler_point('15:00')).perform()
    assert not css(placement).is_displayed()
    pointer().click().perform()
    segment = segment_at(overlap[0])
    delta = round(rect(css(track))[2] * 60 / 1440)
    pointer().pointer_move(0, 0, origin=segment).pointer_down().pointer_move(delta, 0, duration=180, origin='pointer').pointer_up().perform()
    assert_times(locked_times)
    css('body').send_keys(Keys.CONTROL, 's', Keys.NULL)
    wait(lambda: 'draft is retained' in text('#notice'))
    click('#next-boundary'); assert text('#window-status') == 'Editing open until 12:20'
    assert_times(locked_times); assert css('#save').is_enabled()
    discard(); assert_times(saved)

    # Sunday's late opening extends into Monday, despite Monday not being a selected day.
    css('#clock-day option[value="0"]').click(); click('#apply-clock')
    assert text('#clock-now') == 'Sunday · 12:00'
    click('#next-boundary'); assert text('#window-status') == 'Locked until 22:17:05'
    click('#next-boundary')
    assert text('#clock-now') == 'Sunday · 22:17:05' and text('#window-status') == 'Editing open until Monday 02:04:33'
    click('#next-boundary')
    assert text('#clock-now') == 'Monday · 02:04:33' and text('#window-status') == 'Locked until 04:15:17'
    print('PASS planner save/reload, saved-window read-only pointer and controls, retained draft, discard and Sunday-to-Monday weekend spill.')

    browser.navigate(url); wait(lambda: text('#window-status') == 'Editing open until 10:45')
    browser.set_window_rect(width=780,height=1500)
    old = browser.execute_script('return window.devicePixelRatio')
    with browser.using_context('chrome'):
        browser.execute_script('window.ZoomManager.setZoomForBrowser(window.gBrowser.selectedBrowser, 2)')
    wait(lambda: browser.execute_script('return window.devicePixelRatio') / old >= 1.99)
    open_protection(); assert_times(saved)
    width = no_overflow(); assert width <= 400, width
    browser.execute_script("document.getElementById('schedule-times-heading').scrollIntoView({block:'start'})")
    shot('narrow-protection-planner')
    summary = row_for(evening).find_element(By.CSS_SELECTOR, '.window-days summary')
    summary.click(); no_overflow(); summary.click()
    full_day = type_time(add_at_clock(), 'start', '00:00')
    full_day = type_time(full_day, 'end', '24:00')
    with_full_day = [overlap, *initial, evening, full_day, split]
    assert_times(with_full_day); no_overflow()
    save(2)
    browser.navigate(url); wait(lambda: text('#window-status') == 'Editing open')
    open_protection(); assert_times(with_full_day)
    row_for(full_day).find_element(By.CSS_SELECTOR, '[data-remove]').send_keys(Keys.ENTER)
    assert_times(saved); discard(); assert_times(with_full_day)
    print(f'PASS planner at {width} CSS px: no overflow, keyboard add/remove, exact all-day interval saved and restored.')
    browser.actions.release()
    with browser.using_context('chrome'):
        browser.execute_script('window.ZoomManager.setZoomForBrowser(window.gBrowser.selectedBrowser, 1)')
    wait(lambda: browser.execute_script('return window.devicePixelRatio') / old <= 1.01)
    browser.set_window_rect(width=1280,height=960)


def upgraded_history(browser, url):
    # Use a separate localhost origin for a genuine v1 IndexedDB upgrade.
    browser.navigate(url+'test-blocklist.txt')
    def verifier(password):
        salt=b'prototype-sample'
        digest=hashlib.pbkdf2_hmac('sha256',password.encode(),salt,600000)
        return f'pbkdf2-sha256:600000:{salt.hex()}:{digest.hex()}'
    old, active = verifier('former sample'), verifier('current sample')
    def version(rev, amount, password):
        config={'sites':[{'id':'youtube','name':'YouTube','basis':'open','patterns':['youtube.com'],'exceptions':[],'blockPassword':password}],
                'rules':[{'id':'short','name':'Short limit','kind':'budget','enabled':True,'members':['youtube'],'amount':amount,
                          'period':1440,'method':'fixed','offset':0,'rollover':False,'schedule':[{'days':list(range(7)),'start':'00:00','end':'24:00'}]}],
                'protection':{'enabled':False,'windows':[],'surfaces':[],'accessMode':'password','accessPassword':password}}
        return {'revision':rev,'date':None,'summary':[f'Fixture version {rev}'],'config':config}
    legacy={'format':1,'revision':1,'versions':[version(0,40,old),version(1,50,active)]}
    assert browser.execute_async_script("""
      const [record,done]=arguments, req=indexedDB.open('leechblock-isolated-design-preview-v1',1);
      req.onupgradeneeded=()=>req.result.createObjectStore('demo').put(record,'workspace');
      req.onsuccess=()=>{req.result.close();done(true)}; req.onerror=()=>done(req.error.message);
    """,script_args=[legacy]) is True
    browser.navigate(url)
    css=lambda selector: browser.find_element(By.CSS_SELECTOR,selector)
    wait=lambda pred: Wait(browser,timeout=10,interval=.05).until(lambda _:pred())
    def unlock(password):
        css('#settings-access').click();css('#dialog-body input').send_keys(password);css('#dialog-accept').click()
    wait(lambda:css('#view-title').text=='Settings locked');unlock('current sample')
    wait(lambda:css('#view-title').text=='YouTube')
    browser.find_element(By.XPATH,"//nav[@id='sections']/button[text()='History']").click()
    css('#content article:last-child button').click();css('#dialog-accept').click();css('#save').click()
    wait(lambda:'Saved version 2' in css('#notice').text)
    browser.navigate(url);wait(lambda:css('#view-title').text=='Settings locked')
    unlock('former sample');wait(lambda:'did not match' in css('#notice').text)
    unlock('current sample');wait(lambda:css('#view-title').text=='YouTube')
    assert css('[data-editor-key=short-amount]').get_property('value')=='40'
    record=browser.execute_async_script("""
      const done=arguments[0], req=indexedDB.open('leechblock-isolated-design-preview-v1');
      req.onsuccess=()=>{const db=req.result, read=db.transaction('demo').objectStore('demo').get('workspace');
        read.onsuccess=()=>{db.close();done(read.result)};};
    """)
    assert old not in str(record) and active not in str(record['versions'])
    assert record['config']['sites'][0]['blockPassword']==active
    print('PASS existing history upgraded in place: restored allowance, current passwords retained, retired password rejected after reload.')


def mount_previews(browser, url, fixtures):
    browser.navigate(url+'test-blocklist.txt')
    rendered=browser.execute_async_script("""
      const done=arguments[0], module=file=>import(new URL(file,document.baseURI).href);
      const styles=new Promise((resolve,reject)=>{
        const link=document.createElement('link');
        link.rel='stylesheet'; link.href='preview.css'; link.onload=resolve; link.onerror=()=>reject(Error('Preview stylesheet failed to load'));
        document.head.append(link);
      });
      Promise.all([module('preview.mjs'),module('installed-rules.mjs'),module('simulation.mjs'),styles])
        .then(([{renderPreview},{compileInstalledRules},{createEngine,convertCheckpoint}])=>{
          const days=[0,1,2,3,4,5,6], always=[{days,start:'00:00',end:'24:00'}];
          const until=end=>[{days:[1],start:'14:00',end}];
          const site=(id,blockAction)=>({id,name:id,basis:'open',patterns:['example.test'],blockAction});
          const rule=(id,schedule,fields)=>({id:id+'-rule',name:id,kind:'block',enabled:true,members:[id],schedule,...fields});
          const mount=(id,siteId,draft,saved=draft,capturedAt=new Date(2026,11,7,14,20).getTime(),usage={})=>{
            const root=document.createElement('main');
            root.id=id;
            document.body.append(root);
            const peers=config=>config.sites.filter(site=>site.id!==siteId).map(site=>site.id);
            renderPreview(root,{draft,saved,siteId,live:true,snapshot:{capturedAt,seeds:{},...usage},
              draftSyntheticSites:peers(draft),savedSyntheticSites:peers(saved)});
          };
    """ + fixtures + """
        }).then(()=>done(true),error=>done(error.stack));
    """)
    assert rendered is True, rendered


def preview_parity(browser, url, screenshots, *, presentation=False):
    shot=screenshotter(browser,screenshots)
    fixtures = """
          const sites=[site('hard','block'),site('filter','filter')], hard=rule('hard',until('14:30'));
          mount('predictions','hard',{sites,rules:[hard,rule('filter',always)]},
            {sites,rules:[hard,rule('filter',until('14:50'))]});
          mount('later-opening','hard',{sites:[sites[0]],rules:[rule('hard',until('14:50'))]},
            {sites:[sites[0]],rules:[hard]});
          const quota={...site('limited'),blockAction:'block'};
          const limited={sites:[quota],rules:[rule('limited',always,{allowOverride:true})]};
          mount('quota','limited',{...limited,classicGeneral:{orln:1,orlp:3600,orm:'5'}},
            {...limited,classicGeneral:{orln:1,orlp:3600,orm:'9'}});
          mount('local-file','local',{sites:[{...site('local','filter'),patterns:[],legacyMatch:true,regexBlock:'.*'}],rules:[rule('local',always)]});
          mount('waits','manual',{sites:[site('manual'),site('auto')],
            rules:[rule('manual',always,{kind:'entry',seconds:3,autoStart:false,autoContinue:true}),
              rule('auto',always,{kind:'entry',seconds:20,autoStart:true,autoContinue:false})]});
          const blank=compileInstalledRules({sites:[site('blank','blank')],rules:[rule('blank',until('14:30'))],legacy:{sets:[1],options:{
            numSets:'1',timerId1:'88888888-8888-4888-8888-000000000001',sites1:'example.test',times1:'0000-2400',days1:Array(7).fill(true),
            activeBlock1:true,blockURL1:'password.html?$S&$U',passwordRequire1:'3',passwordSetSpec1:'sample',
          }}});
          mount('blank-response','blank',blank);
          const blankSites=[site('blank-source','blank')];
          mount('blank-opening','blank-source',{sites:blankSites,rules:[rule('blank-source',until('15:00'))]},
            {sites:blankSites,rules:[rule('blank-source',until('14:30'))]});
          const redirects=[{...site('redirect-source','redirect'),redirectUrl:'https://break.test/'},
            {...site('break','block'),patterns:['break.test']}];
          const breakRule=rule('break',until('14:50'));
          mount('redirected-opening','redirect-source',{sites:redirects,rules:[rule('redirect-source',until('14:30')),breakRule]},
            {sites:redirects,rules:[rule('redirect-source',always),breakRule]});
          const custom=compileInstalledRules({sites:[],rules:[],legacy:{sets:[1],options:{
            numSets:'1',timerId1:'88888888-8888-4888-8888-000000000002',sites1:'example.test',times1:'1400-1421',days1:Array(7).fill(true),
            activeBlock1:true,blockURL1:'https://break.test/lb-custom',reloadSecs1:'5',
          }}});
          mount('custom-retry',custom.sites[0].id,custom,custom,new Date(2026,11,7,14,20,57).getTime());
          const scoped={sites:[site('firm','block'),{...site('opted','block'),patterns:['opted.test']}],
            rules:[rule('firm',always),rule('opted',always,{allowOverride:true})]};
          mount('override-scope','firm',{...scoped,classicGeneral:{orm:'5'}},{...scoped,classicGeneral:{orm:'9'}});
          const roles=[site('role-hard','block'),site('role-filter','filter')];
          const shared=rule('shared',until('14:50'),{name:'Reading limit',members:roles.map(s=>s.id)});
          mount('shared-roles','role-hard',{sites:roles,rules:[shared]},{sites:[...roles].reverse(),rules:[shared]});
          mount('excluded-filter','only-filter',{sites:[site('only-filter','filter')],rules:[rule('only-filter',always)]});
    """ if not presentation else """
          const capturedAt=new Date(2026,11,7,14,55).getTime();
          const base=rule('converted',always,{kind:'budget',method:'rolling',amount:10,period:60});
          const saved={sites:[site('converted','block')],rules:[base]};
          const draft={...saved,rules:[{...base,method:'fixed',offset:0}]};
          const engine=createEngine(saved,{start:capturedAt-600000});
          engine.apply({type:'open',site:'converted',url:'https://example.test/article'});
          engine.advanceTo(capturedAt);
          const checkpoint=engine.checkpoint();
          mount('converted','converted',draft,saved,capturedAt,{checkpoint,projection:convertCheckpoint(checkpoint,draft)});

          const beforeReset=new Date(2026,11,7,13,59,30).getTime();
          const hourly=id=>rule(id,always,{name:'Hourly limit',kind:'budget',method:'fixed',amount:15,period:60,offset:0});
          const entry=(id,seconds,auto)=>({...rule(id,always,{kind:'entry',seconds,autoStart:auto,autoContinue:auto}),id:id+'-entry'});
          const auto={sites:[site('reset-wait','block')],rules:[hourly('reset-wait'),entry('reset-wait',60,true)]};
          mount('reset-wait','reset-wait',auto,auto,beforeReset,{seeds:{'reset-wait-rule':{spent:14}}});
          const linked={sites:[site('linked-wait','block'),site('linked-peer','block')],
            rules:[hourly('linked-wait'),entry('linked-wait',20,false),rule('linked-peer',always,{
              name:'Shared limit',kind:'budget',method:'fixed',amount:10,period:60,offset:1,members:['linked-wait','linked-peer'],
            })]};
          mount('linked-wait','linked-wait',linked,linked,beforeReset,{seeds:{'linked-wait-rule':{spent:14},'linked-peer-rule':{spent:8}}});

          const navigation=compileInstalledRules({sites:[],rules:[],legacy:{sets:[1],options:{
            numSets:'1',timerId1:'88888888-8888-4888-8888-000000000007',setName1:'Classic hourly limit',
            sites1:'example.test',days1:Array(7).fill(true),activeBlock1:false,limitMins1:'15',limitPeriod1:'3600',waitSecs1:'30',
          }}});
          mount('classic-navigation',navigation.sites[0].id,navigation);
          const rolling={sites:[site('rolling-zero','block')],rules:[{...hourly('rolling-zero'),method:'rolling'}]};
          mount('rolling-zero','rolling-zero',rolling,rolling,capturedAt,{seeds:{'rolling-zero-rule':{history:[
            {start:capturedAt-60*60000,end:capturedAt-45*60000},
          ]}}});

          const exempt={...site('excepted','block'),exceptions:['example.test/free/*']};
          const block=rule('excepted',always);
          const allowance={...rule('excepted',always,{kind:'budget',method:'fixed',amount:10,period:60}),
            id:'draft-allowance',name:'Draft allowance'};
          mount('excepted','excepted',{sites:[exempt],rules:[block,allowance]},{sites:[exempt],rules:[block]});

          for (const [id,blockAction,autoStart] of [['auto-return','blank',true],['manual-return','redirect',false]]) {
            const entry=id+'-entry';
            mount(id,id,{
              sites:[{...site(id,blockAction),redirectUrl:'https://break.test/'},site(entry,'block')],
              rules:[rule(id,until('14:21')),
                rule(entry,always,{kind:'entry',seconds:10,autoStart,autoContinue:autoStart})],
            });
          }
          const returnDelay='delayed.html?$S&$U$';
          for (const [id, options] of [
            ['filter-return',{numSets:'2',timerId2:'88888888-8888-4888-8888-000000000005',
              applyFilter1:true,times1:'0000-2400',sites2:'example.test',times2:'0000-2400',
              days2:Array(7).fill(true),activeBlock2:true,blockURL2:returnDelay,delayAllowMins2:'5'}],
            ['grace-return',{times1:'1421-1422',blockURL1:returnDelay,delayAllowMins1:'5',waitSecs1:'120'}],
          ]) {
            mount(id,id,compileInstalledRules({
              sites:[site(id,'blank')],rules:[rule(id,until('14:21'))],
              legacy:{sets:options.numSets ? [1,2] : [1],options:{
                numSets:'1',timerId1:'88888888-8888-4888-8888-000000000004',
                sites1:'example.test',days1:Array(7).fill(true),activeBlock1:true,...options,
              }},
            }));
          }
          mount('expiring-return','expiring-return',{
            sites:[site('expiring-return','blank'),site('expiring-entry','block')],
            rules:[rule('expiring-return',until('14:21')),
              rule('expiring-entry',[{days:[1],start:'14:21',end:'14:22'}],
                {kind:'entry',seconds:120,autoStart:true,autoContinue:false})],
          });
          const titleTimer=compileInstalledRules({sites:[],rules:[],legacy:{sets:[1],options:{
            numSets:'1',timerId1:'88888888-8888-4888-8888-000000000006',setName1:'Headline limit',
            sites1:'example.test ~News',titleOnly1:true,days1:Array(7).fill(true),times1:'1400-1430',
            activeBlock1:true,countFocus1:true,limitMins1:'1',limitPeriod1:'3600',warnSecs:'30',
          }}});
          mount('title-timer',titleTimer.sites[0].id,titleTimer);
          mount('selected-lock','selected-lock',{
            sites:[{...site('selected-lock','redirect'),name:'Selected website',redirectUrl:'https://break.test/'},
              {...site('break','block'),patterns:['break.test']}],
            rules:[rule('selected-lock',until('14:10'))],
          });
          const file=compileInstalledRules({sites:[],rules:[],legacy:{sets:[1],options:{
            numSets:'1',timerId1:'88888888-8888-4888-8888-000000000003',sites1:'FILE',times1:'1400-1421',days1:Array(7).fill(true),
            activeBlock1:true,blockURL1:'https://break.test/lb-custom',reloadSecs1:'5',
          }}});
          mount('file-return',file.sites[0].id,file,file,new Date(2026,11,7,14,20,57).getTime());
          mount('long-trace','long-trace',{
            sites:[site('long-trace','block')],
            rules:[rule('long-trace',always,{name:'Minute allowance',kind:'budget',method:'fixed',amount:2,period:1,offset:0})],
          });
    """
    mount_previews(browser,url,fixtures)
    css=lambda selector: browser.find_element(By.CSS_SELECTOR,selector)
    text=lambda selector: css(selector).text
    def local_time(minute, second=0):
        return browser.execute_script("""
          return new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
            .format(new Date(2026,11,7,14,arguments[0],arguments[1]));
        """, script_args=[minute,second])
    def control(root, key):
        return css(f'#{root} [data-preview-control={key}]')
    def open_detail(root, key):
        selector=f'#{root} [data-preview-detail={key}]'
        if not css(selector).get_property('open'):
            css(selector+' > summary').click()
    def test_page(root, url, title=None):
        open_detail(root,'page-test')
        field=control(root,'page-url')
        field.clear()
        field.send_keys(url)
        if title is not None:
            title_field=control(root,'page-title')
            title_field.clear()
            title_field.send_keys(title)
        control(root,'page-test-submit').click()
    def advance_seconds(root, seconds):
        field=control(root,'step-seconds')
        field.clear()
        field.send_keys(str(seconds))
        control(root,'step-submit').click()
    if presentation:
        def allowance(root):
            return text(f'#{root} .preview-balance h3')
        def gate_title(root):
            return text(f'#{root} .preview-gate-title')
        def comparison(root):
            open_detail(root,'rule-details')
            return text(f'#{root} .preview-comparison')

        root='reset-wait'
        assert '60 s remaining' in gate_title(root) and allowance(root)=='Allowance left: 1 min'
        control(root,'finish-wait').click()
        assert 'Access allowed' in gate_title(root) and allowance(root)=='Allowance left: 15 min'

        root='linked-wait'
        assert gate_title(root)=='Entry delay: 20 s' and allowance(root)=='Allowance left: 1 min'
        advance_seconds(root,30)
        assert gate_title(root)=='Entry delay: 20 s' and allowance(root)=='Allowance left: 2 min'
        assert 'Limiting rule: Shared limit. Hourly limit: 15 min left.' in text(f'#{root} .preview-balance')
        control(root,'start-wait').click()
        assert '20 s remaining' in gate_title(root) and allowance(root)=='Allowance left: 2 min'
        control(root,'finish-wait').click()
        assert 'Entry delay complete' in gate_title(root) and allowance(root)=='Allowance left: 2 min'
        advance_seconds(root,40)
        assert 'Entry delay complete' in gate_title(root) and allowance(root)=='Allowance left: 10 min'
        control(root,'continue').click()
        assert 'Access allowed' in gate_title(root) and allowance(root)=='Allowance left: 10 min'

        root='classic-navigation'
        control(root,'advance-15m').click()
        assert 'Access allowed' in gate_title(root) and allowance(root)=='Allowance left: 0 min'
        details=comparison(root)
        assert details.count('checked only on navigation')==2 and 'expiring from the rolling limit' not in details, details
        test_page(root,'https://example.test/new-page')
        assert 'Access allowed' in gate_title(root) and allowance(root)=='Allowance left: 0 min'
        details=comparison(root)
        assert details.count('post-load grace period delays')==2 and 'expiring from the rolling limit' not in details, details
        advance_seconds(root,30)
        assert 'is blocked by Classic hourly limit' in gate_title(root)
        details=comparison(root)
        assert 'grace period delays' not in details and 'checked only on navigation' not in details, details

        root='rolling-zero'
        assert 'Access allowed' in gate_title(root) and allowance(root)=='Allowance left: 0 min'
        details=comparison(root)
        assert details.count('Earlier use is expiring from the rolling limit')==2, details

        open_detail('converted','rule-details')
        draft_budget='#converted .preview-comparison > section:last-child .preview-budget'
        assert '0 min left' in text(draft_budget)
        converted=text(draft_budget)
        assert any('Next reset:' in line and local_time(60) in line for line in converted.splitlines()), converted
        assert local_time(115) not in converted and 'assumed prior use' not in converted, converted
        control('converted','advance-5m').click()
        assert 'Access allowed' in text('#converted .preview-gate-title') and '10 min left' in text(draft_budget)

        assert 'Draft allowance: now applies' in text('#excepted .preview-impact')
        test_page('excepted','https://example.test/free/lesson')
        assert 'Access allowed · outside restriction scope' in gate_title('excepted')
        assert 'now applies' not in text('#excepted .preview-gate')
        open_detail('excepted','rule-details')
        assert 'Outside page or tab scope' in text('#excepted .preview-budget')
        control('excepted','close').click()
        assert 'Tab closed' in text('#excepted .preview-gate-title')
        assert 'Would block on return' not in text('#excepted .preview-comparison')
        control('excepted','return').click()
        assert 'Access allowed · outside restriction scope' in gate_title('excepted')

        for root in ('auto-return','manual-return'):
            manual=root=='manual-return'
            gate=text(f'#{root} .preview-gate')
            assert any('Original page hard block clears:' in line and local_time(21) in line for line in gate.splitlines()), gate
            wait='select Start wait for the entry delay (10 s)' if manual else 'Returning starts the entry delay (10 s)'
            assert wait in gate and 'Earliest access' not in gate, gate
            if manual:
                assert 'Select Continue after the wait' in gate, gate
            control(root,'advance-1m').click()
            assert 'No hard block predicted on return now' in text(f'#{root} .preview-gate')
            control(root,'return').click()
            if manual:
                assert gate_title(root)=='Entry delay: 10 s'
                control(root,'start-wait').click()
            assert '10 s remaining' in gate_title(root)
            control(root,'finish-wait').click()
            if manual:
                assert 'Entry delay complete' in gate_title(root)
                control(root,'continue').click()
            assert 'Access allowed' in text(f'#{root} .preview-gate-title')

        for root in ('filter-return','grace-return'):
            test_page(root,'https://example.test/article')
            gate=text(f'#{root} .preview-gate')
            assert 'Original page hard block clears' in gate and 'entry delay' not in gate, gate
            control(root,'advance-1m').click()
            control(root,'return').click()
            assert ('is filtered' if root=='filter-return' else 'Access allowed') in text(f'#{root} .preview-gate-title')
            assert not browser.find_elements(By.CSS_SELECTOR,f'#{root} [data-preview-control=finish-wait]')
            if root=='grace-return':
                advance_seconds(root,120)
                assert 'Access allowed' in text(f'#{root} .preview-gate-title')

        root='expiring-return'
        gate=text(f'#{root} .preview-gate')
        assert 'Returning starts the entry delay (120 s)' in gate and 'Access may resume sooner' in gate, gate
        assert 'Select Continue if shown' in gate and 'Select Continue after the wait' not in gate, gate
        shot('preview-expiring-wait','#expiring-return .preview-gate')
        control(root,'advance-1m').click()
        control(root,'return').click()
        assert '120 s remaining' in gate_title(root)
        control(root,'advance-1m').click()
        assert 'Access allowed' in text(f'#{root} .preview-gate-title')
        assert not browser.find_elements(By.CSS_SELECTOR,f'#{root} [data-preview-control=continue]')

        root='title-timer'
        test_page(root,'https://example.test/article','Lesson')
        advance_seconds(root,35)
        gate=text(f'#{root} .preview-gate')
        assert '25 s left (usage tracking only)' in gate, gate
        assert 'Headline limit timer expires at' in gate and 'blocks access' not in gate, gate
        shot('preview-accounting-only','#title-timer .preview-gate')
        open_detail(root,'rule-details')
        comparison=text(f'#{root} .preview-comparison')
        assert comparison.count('25 s left (usage tracking only)')==2 and 'No active time limit' not in comparison, comparison
        advance_seconds(root,25)
        assert 'Access allowed · outside restriction scope' in gate_title(root)
        assert not browser.find_elements(By.CSS_SELECTOR,f'#{root} .preview-gate .preview-warning')

        test_page('selected-lock','https://example.test/article')
        open_detail('selected-lock','timed-access')
        control('selected-lock','timer-lockdown').click()
        for attempt in range(2):
            assert 'https://break.test/' in text('#selected-lock .preview-gate')
            timer=text('#selected-lock [data-preview-detail=timed-access]')
            assert 'Selected website: Lockdown active until' in timer and local_time(35) in timer, timer
            if not attempt:
                control('selected-lock','return').click()

        test_page('file-return','file:///lesson.html')
        gate=text('#file-return .preview-gate')
        assert 'Firefox cannot reopen local files automatically' in gate and 'Automatic retry' not in gate, gate
        advance_seconds('file-return',6)
        assert 'Tab redirected' in text('#file-return .preview-gate-title')
        control('file-return','return').click()
        assert 'Access allowed' in text('#file-return .preview-gate-title')

        advance_seconds('long-trace',90*60)
        panel='#long-trace .preview-panel:has(.preview-timeline)'
        saved_trace=panel+' > details'
        assert not browser.find_elements(By.CSS_SELECTOR,saved_trace+' .preview-timeline-event')
        css(saved_trace+' > summary').click()
        Wait(browser, timeout=3).until(lambda _: browser.find_elements(By.CSS_SELECTOR,saved_trace+' .preview-timeline-event'))
        expected=browser.execute_script("""
          return Array.from({length:90},(_,i)=>new Date(2026,11,7,14,21+i).toISOString());
        """)
        for scope in (panel+' > div',saved_trace):
            earlier=css(scope+' .preview-timeline-pagination button:first-child')
            later=css(scope+' .preview-timeline-pagination button:nth-child(2)')
            assert not earlier.is_enabled() and later.is_enabled()
            assert 'Before the visit' in text(scope+' .preview-timeline-event:first-child')
            resets=[]
            while True:
                rows=browser.execute_script("""
                  return Array.from(document.querySelectorAll(arguments[0]), row=>[row.innerText,row.querySelector('time').dateTime]);
                """,script_args=[scope+' .preview-timeline-event'])
                assert 0 < len(rows) < len(expected)
                resets.extend(time for label,time in rows if 'allowance resets' in label)
                if not later.is_enabled():
                    break
                later.click()
            assert resets==expected, (len(resets),resets[-1:])
            earlier.click()
            assert later.is_enabled()
        print('PASS Preview presentation: current allowances through waits and resets, Classic navigation and grace, rolling availability, page scope, return waits, lockdown, manual file return and bounded timelines.')
        return
    page_return, filter_end = local_time(30), local_time(50)
    assert page_return in text('#predictions .preview-gate')
    assert 'No unfiltered access predicted' in text('#predictions .preview-gate')
    impact=text('#predictions .preview-impact')
    assert 'Unfiltered access:' in impact and filter_end in impact and 'no predicted opening' in impact, impact
    impact=text('#later-opening .preview-impact')
    assert 'Page access:' in impact and page_return in impact and filter_end in impact and 'Unfiltered access:' not in impact, impact
    css('#predictions [data-preview-detail=rule-details] > summary').click()
    saved=text('#predictions .preview-comparison > section:first-child')
    assert 'Earliest access:' in saved and page_return in saved
    assert 'Earliest unfiltered access:' in saved and filter_end in saved
    css('#predictions [data-preview-control=advance-10m]').click()
    assert 'If Firefox can apply the filter, the page is accessible now' in text('#predictions .preview-gate')
    assert css('#predictions .preview-surface').is_displayed()
    assert css('#blank-response [aria-label="Simulated blank page"]')
    assert not browser.find_elements(By.CSS_SELECTOR,'#blank-response [data-preview-control=password-submit]')
    css('#blank-response [data-preview-control=advance-10m]').click()
    assert css('#blank-response [aria-label="Simulated blank page"]').is_displayed()
    assert not browser.find_elements(By.CSS_SELECTOR,'#blank-response [data-preview-control=password-submit]')
    css('#blank-response [data-preview-control=return]').click()
    assert css('#blank-response [data-preview-control=password-submit]').is_displayed()

    # The blank destination is unchanged, but the source opening moves.
    revisit='Original page hard block clears:'
    changed_opening=local_time(60)
    impact=text('#blank-opening .preview-impact')
    assert 'Original page hard block clears:' in impact and page_return in impact and changed_opening in impact, impact
    gate=text('#blank-opening .preview-gate')
    assert any(revisit in line and changed_opening in line for line in gate.splitlines()), gate
    assert 'Automatic retry' not in gate
    open_detail('blank-opening','rule-details')
    saved=text('#blank-opening .preview-comparison > section:first-child')
    assert revisit in saved and page_return in saved, saved
    shot('preview-blank-revisit','#blank-opening .preview-gate')
    advance_seconds('blank-opening',40*60)
    assert css('#blank-opening [aria-label="Simulated blank page"]').is_displayed()
    assert 'Blank page' in text('#blank-opening .preview-comparison > section:first-child')
    control('blank-opening','return').click()
    assert 'Access allowed' in text('#blank-opening .preview-gate-title')

    # Destination access and an explicit return to the source have independent openings.
    test_page('redirected-opening','https://example.test/article')
    gate=text('#redirected-opening .preview-gate')
    assert 'The destination is blocked' in gate and 'https://break.test/' in gate, gate
    assert any('Earliest access to the destination:' in line and filter_end in line for line in gate.splitlines()), gate
    assert any(revisit in line and page_return in line for line in gate.splitlines()), gate
    assert 'Automatic retry' not in gate
    open_detail('redirected-opening','rule-details')
    saved=text('#redirected-opening .preview-comparison > section:first-child')
    assert 'No end predicted for the original page hard block.' in saved, saved
    impact=text('#redirected-opening .preview-impact')
    assert 'Original page hard block clears: no predicted opening →' in impact and page_return in impact, impact
    shot('preview-redirect-revisit','#redirected-opening .preview-gate')
    control('redirected-opening','advance-15m').click()
    assert 'The destination is blocked' in text('#redirected-opening .preview-gate-title')
    control('redirected-opening','return').click()
    assert 'Access allowed' in text('#redirected-opening .preview-gate-title')

    # Only the configured custom page retries; its retry does not define the opening.
    test_page('custom-retry','https://example.test/article')
    gate=text('#custom-retry .preview-gate')
    assert revisit in gate and local_time(21) in gate, gate
    assert 'Automatic retry (custom block page):' in gate and local_time(21,2) in gate, gate
    shot('preview-custom-retry','#custom-retry .preview-gate')
    advance_seconds('custom-retry',3)
    assert 'Tab redirected' in text('#custom-retry .preview-gate-title')
    advance_seconds('custom-retry',2)
    assert 'Access allowed' in text('#custom-retry .preview-gate-title')

    assert text('#waits .preview-gate-title')=='Entry delay: 20 s'
    css('#waits [data-preview-control=start-wait]').click()
    assert '20 s' in text('#waits [data-preview-control=finish-wait]')
    css('#waits [data-preview-control=finish-wait]').click()
    css('#waits [data-preview-control=continue]').click()
    assert 'Access allowed' in text('#waits .preview-gate-title')
    assert 'blocked by Reading limit' in text('#shared-roles .preview-gate-title')
    css('#shared-roles [data-preview-detail=rule-details] > summary').click()
    cards=browser.find_elements(By.CSS_SELECTOR,'#shared-roles .preview-comparison > section')
    assert len(cards)==2
    for card in cards:
        assert 'Reading limit — Earliest opening' in card.text and 'Reading limit — Earliest filter end' in card.text
    css('#excluded-filter [data-preview-detail=page-test] > summary').click()
    css('#excluded-filter [data-preview-control=page-url]').send_keys('https://example.test?mode=lb-custom')
    css('#excluded-filter [data-preview-control=page-test-submit]').click()
    assert 'Firefox cannot filter this address' in text('#excluded-filter .preview-gate')
    assert not browser.find_elements(By.CSS_SELECTOR,'#excluded-filter .preview-surface')
    css('#local-file [data-preview-detail=page-test] > summary').click()
    target=css('#local-file [data-preview-control=page-url]')
    target.send_keys('file:///lb-custom.html')
    css('#local-file [data-preview-control=page-test-submit]').click()
    assert css('#local-file .preview-surface').is_displayed()
    assert 'file:///lb-custom.html' in text('#local-file .preview-page')
    css('#quota [data-preview-detail=timed-access] > summary').click()
    css('#quota [data-preview-control=timer-override]').click()
    timer=text('#quota [data-preview-detail=timed-access]')
    assert local_time(25) in timer and 'Draft: Temporary override for 5 min' in timer and 'Saved: Temporary override for 9 min' in timer, timer
    css('#quota [data-preview-control=timer-cancel]').click()
    css('#quota [data-preview-control=timer-override]').click()
    message=text('#quota [data-preview-detail=timed-access]')
    assert 'Override denied' in message and 'No active lockdown or override' in message, message

    # An override requested on a firm rule is still global, even off-policy.
    test_page('override-scope','https://example.test/article')
    open_detail('override-scope','timed-access')
    control('override-scope','timer-override').click()
    timer=text('#override-scope [data-preview-detail=timed-access]')
    assert any('Draft: Temporary override active until' in line and local_time(25) in line for line in timer.splitlines()), timer
    assert any('Saved: Temporary override active until' in line and local_time(29) in line for line in timer.splitlines()), timer
    gate=text('#override-scope .preview-gate')
    assert 'firm is blocked' in gate and 'No restriction bypassed on this page.' in gate, gate
    assert control('override-scope','timer-cancel').is_displayed()
    shot('preview-global-override','#override-scope [data-preview-detail=timed-access]')
    test_page('override-scope','https://opted.test/article')
    assert 'Access granted · temporary override' in text('#override-scope .preview-gate-title')
    test_page('override-scope','https://unmatched.test/article')
    assert 'No restriction bypassed on this page.' in text('#override-scope .preview-gate')
    control('override-scope','advance-5m').click()
    timer=text('#override-scope [data-preview-detail=timed-access]')
    assert 'Draft: No active lockdown or override.' in timer and 'Saved: Temporary override active until' in timer, timer
    control('override-scope','timer-cancel').click()
    timer=text('#override-scope [data-preview-detail=timed-access]')
    assert 'No active lockdown or override.' in timer and 'Temporary override active until' not in timer, timer
    assert not browser.find_elements(By.CSS_SELECTOR,'#override-scope [data-preview-control=timer-cancel]')
    test_page('override-scope','https://opted.test/article')
    assert 'is blocked by opted' in text('#override-scope .preview-gate-title')
    print('PASS Preview compares source and destination openings and custom retries, tests web and file addresses, and cancels global overrides off-policy.')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--firefox',required=True);parser.add_argument('--screenshots',type=Path)
    scope=parser.add_mutually_exclusive_group()
    scope.add_argument('--cold-start',action='store_true')
    scope.add_argument('--preview-parity',action='store_true')
    scope.add_argument('--preview-presentation',action='store_true')
    args=parser.parse_args()
    root=Path(__file__).resolve().parents[1]/'prototype'
    # Separate HTTP origins keep the planner's saved versions out of the existing revision walkthrough.
    handler=partial(QuietHandler,directory=str(root))
    with ThreadingHTTPServer(('127.0.0.1',0),handler) as server, ThreadingHTTPServer(('127.0.0.1',0),handler) as planner_server:
        for s in (server,planner_server):
            Thread(target=s.serve_forever,daemon=True).start()
        browser=Marionette(bin=args.firefox,port=0,headless=True,gecko_log='-')
        try:
            cap=browser.start_session();print('Firefox',cap['browserVersion']);browser.set_window_rect(width=1280,height=960)
            origin=f'http://127.0.0.1:{server.server_port}/'
            if args.preview_parity or args.preview_presentation:
                preview_parity(browser,origin+'settings/',args.screenshots,presentation=args.preview_presentation)
                return
            browser.navigate(origin)
            Wait(browser, timeout=10).until(lambda _: browser.find_element(By.ID,'view-title').text=='YouTube')
            assert browser.get_url()==origin+'settings/'
            assert browser.find_element(By.CSS_SELECTOR,'[data-editor-key=yt-short-amount]').get_property('value')=='40'
            browser.find_element(By.XPATH,"//nav[@id='sections']/button[text()='History']").click()
            assert browser.find_element(By.ID,'content').is_displayed()
            print('PASS cold /settings/ load: selected YouTube, rendered the 40-minute limit, and opened History.',flush=True)
            if not args.cold_start:
                planner_walkthrough(browser,f'http://127.0.0.1:{planner_server.server_port}/settings/',args.screenshots)
                walkthrough(browser,origin+'settings/',args.screenshots)
                upgraded_history(browser,f'http://localhost:{server.server_port}/settings/')
        finally:
            browser.cleanup();server.shutdown();planner_server.shutdown()


if __name__=='__main__':
    main()
