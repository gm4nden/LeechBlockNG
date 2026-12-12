"""Render localized Advanced gates in an isolated Firefox profile."""
import argparse
import runpy
import tempfile
from datetime import timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from marionette_driver.marionette import Marionette

helpers = runpy.run_path(str(Path(__file__).with_name('website-firefox.py')))
Walk, package, until, CLOCK, Media = (helpers[k] for k in ('Walk', 'package', 'until', 'CLOCK', 'Media'))


def classic_save(w, **changes):
    scope = w.op('classic-read')
    options = {**scope['options'], **changes}
    for name in changes:
        if name.startswith('sites') and name[5:].isdigit():
            for prefix in ('blockRE', 'allowRE', 'referRE', 'keywordRE'):
                options.pop(prefix + name[5:], None)
    return w.op('classic-save', base=scope['base'], options=options, allowLossy=True)


def localized_gates(w, port):
    origin = f'http://127.0.0.1:{port}'
    target = origin + '/gate-password'
    delay = origin + '/review-wait/advanced'
    w.b.navigate(w.root + 'options.html')
    editor = w.b.current_window_handle
    until(lambda: w.css('#setName1').is_displayed(), 'Classic editor did not initialize')
    color = 'rgb(12, 34, 56)'
    style = ('body { --classic-gate-test: present; } '
             f'html[id^="lb"] #lbWarningMsgDiv h1 {{ color: {color}; }} '
             '/* </style><p id="gate-style-injection">not markup</p> */')
    classic_save(w, numSets='4', customStyle=style,
                 setName1='Nachrichtenseite', sites1=f'127.0.0.1:{port}/gate-password',
                 blockURL1='password.html?$S&$U', passwordRequire1='3', passwordSetSpec1='test password',
                 setName2='Artikel', sites2=f'127.0.0.1:{port}/review-wait/advanced ~Waitmarker',
                 blockURL2='delayed.html?$S&$U', titleOnly2=True, showKeyword2=True,
                 delaySecs2='4', delayCancel2=False, delayAutoLoad2=False,
                 setName3='Archiv', sites3=f'127.0.0.1:{port}/gate-block', customMsg3='Meine Nachricht',
                 setName4='Firefox-Konfiguration', regexpBlock4='^about:config$',
                 blockURL4='delayed.html?$S&$U', delaySecs4='5', delayCancel4=False, delayAutoLoad4=True,
                 **{f'{key}{n}': value for n in (1, 2, 3, 4) for key, value in
                    [('times', '0000-2400'), ('days', [True]*7), ('activeBlock', True)]})

    def gate_title(text):
        try:
            until(lambda: w.b.get_url().startswith(w.root + 'website/gate.html#') and w.text('#title') == text,
                  f'expected localized gate title {text}')
        except AssertionError as error:
            raise AssertionError((w.b.get_url(), w.text('body'))) from error
        assert w.css('html').get_attribute('lang') == 'de'
        assert w.b.execute_script('return getComputedStyle(document.querySelector("#title")).color') == color
        assert w.b.execute_script('return document.querySelector("#gate-style-injection") === null')

    password_tab = w.tab(target)
    gate_title('Nachrichtenseite ist gesperrt')
    assert w.text('label[for="password-input"]') == 'Gib das Passwort ein, um auf die gesperrte Seite zuzugreifen:'
    assert w.text('#password button') == 'Passwort bestätigen'
    w.css('#password-input').send_keys('incorrect')
    w.click('#password button')
    until(lambda: w.text('#notice') == 'Das Passwort wurde nicht akzeptiert.', 'password rejection was not localized')

    # Old localized extension documents also land on the same localized gate.
    recovered = w.tab(w.root + 'de/password.html?1&' + target)
    gate_title('Nachrichtenseite ist gesperrt')
    assert w.text('#password button') == 'Passwort bestätigen'

    w.tab(origin + '/gate-block')
    gate_title('Archiv ist gesperrt')
    assert w.text('#custom-message') == 'Meine Nachricht'

    w.tab(delay)
    gate_title('Warten auf Artikel')
    assert w.text('#keyword') == 'Schlüsselwort gefunden: Waitmarker'
    assert 'Nach Ablauf der Wartezeit wirst du zum Fortfahren aufgefordert.' in w.text('#hint')
    w.clock(CLOCK + timedelta(seconds=4))
    gate_title('Wartezeit abgelaufen')
    assert w.text('#keyword') == 'Schlüsselwort gefunden: Waitmarker'
    assert w.text('#primary') == 'Weiter'
    w.click('#primary')
    until(lambda: w.b.get_url() == delay, 'localized Continue did not return to the article')
    assert not w.b.execute_script('return getComputedStyle(document.body).getPropertyValue("--classic-gate-test")')

    w.tab('about:config')
    gate_title('Warten auf Firefox-Konfiguration')
    assert 'Öffne die Seite nach Ablauf der Wartezeit selbst' in w.text('#hint')
    address = w.b.get_url()
    w.clock(CLOCK + timedelta(seconds=9))
    until(lambda: w.text('#title') == 'Du kannst diese Firefox-Seite erneut öffnen',
          'completed wait did not offer manual return to about:config')
    assert w.b.get_url() == address and not w.css('#primary').is_displayed()

    w.b.switch_to_window(recovered)
    address = w.b.get_url()
    w.b.switch_to_window(editor)
    classic_save(w, customStyle='')
    w.b.switch_to_window(recovered)
    until(lambda: w.b.execute_script('return getComputedStyle(document.querySelector("#title")).color') != color,
          'cleared CSS remained on the recovered gate')
    assert w.b.get_url() == address
    w.b.switch_to_window(password_tab)
    w.css('#password-input').send_keys('test password')
    w.click('#password button')
    until(lambda: w.b.get_url() == target, 'localized password action did not return to the page')
    assert not w.b.execute_script('return getComputedStyle(document.body).getPropertyValue("--classic-gate-test")')
    print('PASS German installed and recovered gates: password rejection and admission, keyword wait and Continue, scoped and cleared Classic CSS', flush=True)


def advanced_pages(w, port):
    origin = f'http://127.0.0.1:{port}'
    # Firefox can reload the document when removing a fragment entirely.
    # Navigate between two fragments to exercise the same receiver both ways.
    address = origin + '/navigation/lb-custom'
    source, destination = address+'#article', address+'#break'
    w.b.navigate(w.root + 'options.html')
    editor = w.b.current_window_handle
    until(lambda: w.css('#setName1').is_displayed(), 'Classic editor did not initialize')
    classic_save(w, numSets='2',
                 setName1='Reading break', regexpBlock1='^' + source.replace('.', r'\.') + '$',
                 ignoreHash1=False, activeBlock1=True, blockURL1=destination,
                 times1='1006-1007', days1=[True]*7, reloadSecs1='5',
                 setName2='News allowance', sites2=f'127.0.0.1:{port}/review-wait/nonmatch ~News',
                 titleOnly2=True, activeBlock2=True, blockURL2='blocked.html?$S&$U',
                 times2='', limitMins2='1', limitPeriod2='3600', days2=[True]*7,
                 countFocus2=False, warnSecs='30')
    w.settings()
    article = w.tab(origin + '/review-wait/nonmatch')
    until(lambda: w.b.get_url().endswith('/nonmatch') and w.b.title == 'Different subject', 'article not loaded')
    w.b.switch_to_window(editor)
    # A single gap over five seconds is idle time, not reading time.
    for seconds in range(14, 45, 5):
        w.reach(CLOCK + timedelta(seconds=seconds))
    w.b.switch_to_window(article)
    until(lambda: 'does not block this page' in w.text('.leechblock-alert-text'), 'accounting-only warning missing')
    w.b.execute_script("document.title='News'")
    until(lambda: 'will block access soon' in w.text('.leechblock-alert-text'), 'changed title kept its old warning')
    w.b.close()
    w.b.switch_to_window(editor)
    print('PASS live accounting and blocking warnings on the same Firefox document.', flush=True)

    receiver = w.tab(source)
    assert w.text('#lbBlockedSet') == 'Break'
    w.b.switch_to_window(editor)
    w.clock(CLOCK + timedelta(minutes=1))
    w.b.switch_to_window(receiver)
    until(lambda: w.b.get_url() == destination and w.text('#lbBlockedSet') == 'Reading break',
          'fragment redirect did not populate the existing custom page')
    assert w.text('#lbBlockedURL') == source
    w.b.switch_to_window(editor)
    w.clock(CLOCK + timedelta(minutes=2))
    w.b.switch_to_window(receiver)
    until(lambda: w.b.get_url() == source, 'fragment retry did not return to the source')
    assert Media.navigation_requests.count('/navigation/lb-custom') == 1, Media.navigation_requests
    print('PASS fragment-only custom page receives the block and returns on retry without a new document.', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--firefox', required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(('127.0.0.1', 0), Media) as server:
        xpi = Path(temp)/'website.xpi'
        package(xpi)
        Thread(target=server.serve_forever, daemon=True).start()
        browser = Marionette(bin=args.firefox, port=0, headless=True, app_args=['--remote-allow-system-access'],
                             gecko_log='-')
        try:
            browser.start_session()
            # Use Gecko's own locale negotiation without requiring a language
            # pack in the user's Firefox installation.
            with browser.using_context('chrome'):
                locale = browser.execute_script('''
                    Services.locale.availableLocales = ['de', 'en-US'];
                    Services.locale.requestedLocales = ['de'];
                    return Services.locale.appLocale ?? Services.locale.appLocaleAsBCP47;
                ''')
                assert locale == 'de', locale
            w = Walk(browser, None)
            w.install(xpi)
            localized_gates(w, server.server_port)
            advanced_pages(w, server.server_port)
        finally:
            browser.cleanup()
            server.shutdown()


if __name__ == '__main__':
    main()
