"""Installed editor review regressions in disposable Firefox profiles.
Run: python tests/website-editor-firefox.py --firefox <binary> [--case <scenario>]
"""
import argparse
import hashlib
import json
import runpy
from datetime import timedelta
from http.server import ThreadingHTTPServer
import tempfile
from pathlib import Path
from threading import Thread

from marionette_driver import By
from marionette_driver.keys import Keys
from marionette_driver.marionette import Marionette

helpers = runpy.run_path(str(Path(__file__).with_name('website-firefox.py')))
Walk, package, until, CLOCK, ALL = (helpers[k] for k in ('Walk', 'package', 'until', 'CLOCK', 'ALL'))


def backup(name='Alpha', domain='alpha.example'):
    return json.dumps(dict(numSets='1', oa='0', setName1=name+' allowance', sites1=domain,
                           limitMins1='30', limitPeriod1='7200', activeBlock1=True))


def nav(w, name):
    # A background settings update may replace the sidebar between lookup and click.
    until(lambda: w.b.find_element(By.XPATH, f"//button[.//span[@class='name' and text()='{name}']]").click() is None,
          f'could not open {name}')


def fill(w, selector, value):
    field = w.css(selector)
    field.send_keys(Keys.CONTROL, 'a', Keys.NULL, Keys.BACK_SPACE)
    if value:
        field.send_keys(value)


def transfers(w):
    nav(w, 'General settings')
    w.button('Import & export')


def preview(w, text):
    transfers(w)
    fill(w, '.settings-transfer textarea', text)
    w.button('Review import')
    until(lambda: w.text('#dialog-title') == 'Review imported settings' and w.css('#confirm').is_displayed(), 'import review did not open')


def save(w, revision):
    w.click('#save')
    until(lambda: f'Saved version {revision}' in w.text('#notice'), 'draft was not saved')
    return w.op('load')['workspace']['config']


def review_additions(w, opening):
    assert w.css('#save').is_enabled()
    w.click('#save')
    until(lambda: w.css('#confirm').is_displayed(), 'saving locked additions did not prompt for confirmation')
    assert w.text('#dialog-accept') == 'Save additions'
    assert opening in w.text('#dialog-body')


def confirm_additions(w, revision):
    w.click('#dialog-accept')
    until(lambda: f'Saved version {revision}' in w.text('#notice') and not w.css('#draft-bar').is_displayed(),
          'confirmed additions did not save and clear the draft')
    return w.op('load')['workspace']['config']


def advanced_preview(w):
    w.settings()
    raw = json.loads(backup())
    raw.update(numSets='3',
               setName2='Short alternative', sites2='alpha.example', limitMins2='7', limitPeriod2='7200',
               closeTab2=True, activeBlock2=True,
               setName3='Restricted path', regexpBlock3=r'^https://alpha\.example/restricted',
               times3='0000-2400', days3=127, activeBlock3=True)
    candidate = w.op('inspect-import', text=json.dumps(raw))
    w.op('accept-import', candidate=candidate['candidate'])
    w.op('commit', base=0, draft=candidate['config'], importId=candidate['candidate'])
    loaded = w.settings()
    before_tabs = w.physical()
    before_usage = loaded['checkpoint']['budgets']

    # Associated block sets are discoverable both from the website and as
    # advanced entries, without a second everyday website added by projection.
    nav(w, 'Alpha')
    assert 'Associated advanced restrictions' in w.text('#content')
    assert 'Short alternative' in w.text('#content')
    website_group = w.b.find_element(By.XPATH, "//section[h2='Websites']")
    assert [item.text for item in website_group.find_elements(By.CSS_SELECTOR, '.navitem')] == ['Alpha']
    w.button('Short alternative')
    assert 'Advanced restriction' in w.text('#content')
    assert w.css('#advanced-setName').get_property('value') == 'Short alternative'
    assert not w.css('#domains').is_displayed(), 'runtime projection should not be editable as an everyday website'

    nav(w, 'Alpha')
    w.button('Preview')
    w.click('[data-preview-control="advance-10m"]')
    assert 'Blocked' in w.text('.preview-gate-title')
    assert 'Short alternative' in w.text('.preview-gate')
    w.click('[data-preview-detail="rule-details"] > summary')
    results = w.b.find_elements(By.CSS_SELECTOR, '.preview-result')
    assert len(results)==2
    for result in results:
        assert 'Blocked' in result.text and 'Short alternative' in result.text

    # A custom expression has no whole-website archive association. Testing
    # a specific address nevertheless evaluates its independent native rule.
    nav(w, 'Restricted path')
    assert 'Advanced restriction' in w.text('#content')
    w.button('Preview')
    assert 'blocked' in w.text('.preview-gate-title').lower()
    assert 'Restricted path' in w.text('.preview-gate-title')
    nav(w, 'Alpha')
    w.button('Preview')
    w.css('[data-preview-control="scenario"] option[value="clean"]').click()
    until(lambda:w.css('[data-preview-control="scenario"]').get_property('value')=='clean', 'fresh visit was not selected')
    w.click('[data-preview-detail="page-test"] > summary')
    fill(w, '[data-preview-control="page-url"]', 'https://alpha.example/ordinary')
    w.click('[data-preview-control="page-test-submit"]')
    assert 'Access allowed' in w.text('.preview-gate-title')
    fill(w, '[data-preview-control="page-url"]', 'https://alpha.example/restricted')
    w.click('[data-preview-control="page-test-submit"]')
    assert 'blocked' in w.text('.preview-gate-title').lower()
    assert 'Restricted path' in w.text('.preview-gate-title')
    results = w.b.find_elements(By.CSS_SELECTOR, '.preview-result')
    assert len(results)==2
    assert all('Restricted path' in result.text and 'Blocked' in result.text for result in results)
    assert not w.css('#draft-bar').is_displayed()
    assert w.physical()==before_tabs, 'simulation opened, closed, or redirected a real tab'
    after = w.op('load')
    assert after['workspace']['revision']==loaded['workspace']['revision']
    assert after['checkpoint']['budgets']==before_usage, 'preview spent real usage'
    print('PASS associated and overlapping advanced restrictions appear in Preview without editing settings, spending real usage or opening a page.', flush=True)


def history_preview(w):
    w.settings()
    def sites_with_break(config):
        config['sites']=[dict(id=id, name=id.title(), patterns=[host], exceptions=[], basis='open')
                         for id,host in [('reader','127.0.0.1'),('other','other.example'),('third','third.example')]]
        config['rules']=[dict(id='shared-break', name='Shared break', kind='repeat', shared=True,
                              members=['reader','other','third'], enabled=True, schedule=ALL, interval=1,
                              waitSeconds=5, autoStart=False, requireFocus=False, autoContinue=False)]
    w.commit(sites_with_break)
    with ThreadingHTTPServer(('127.0.0.1',0),helpers['Media']) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            article=w.tab(f'http://127.0.0.1:{server.server_port}/review-reader')
            w.edit()
            for seconds in range(4,61,4):
                w.reach(CLOCK+timedelta(seconds=seconds))
            until(lambda:any(tab['url'].startswith(w.root+'website/gate.html#') for tab in w.physical()),'shared break was not due')
            def remove_reader(config):
                config['sites']=[s for s in config['sites'] if s['id']!='reader']
                config['rules'][0]['members'].remove('reader')
            w.commit(remove_reader)
            w.b.switch_to_window(article)
            w.b.close()
            w.edit()
        finally:
            server.shutdown()
    w.settings()
    nav(w,'Other')
    w.button('History')
    w.b.find_element(By.XPATH,"//article[.//h3[text()='Version 1']]//button[text()='Restore as draft']").click()
    w.click('#dialog-accept')
    nav(w,'Reader')
    w.button('Preview')
    expected='Repeat interruption: 5 s'
    until(lambda:expected in w.text('.preview-gate-title'),'History draft did not restore the pending break in Preview')
    w.click('[data-preview-control="snapshot-refresh"]')
    until(lambda:expected in w.text('.preview-gate-title'),'refresh lost the archived break')
    assert w.op('status')['revision']==2
    save(w,3)
    w.settings()
    nav(w,'Reader')
    w.button('Preview')
    until(lambda:expected in w.text('.preview-gate-title'),'saved usage disagreed with the restored draft')
    print('PASS History Preview, snapshot refresh and Save agree on an archived shared break without changing the saved baseline.',flush=True)


def history_password(w):
    w.settings()
    primary=w.b.current_window_handle
    amount='[data-editor-key$="-amount"]'
    password='#dialog-body input[type="password"]'

    def restore(revision):
        nav(w,'General settings')
        w.button('History')
        w.b.find_element(By.XPATH,f"//article[.//h3[text()='Version {revision}']]//button[text()='Restore as draft']").click()

    def keep_against_latest():
        until(lambda:'Another version was saved' in w.text('#draft-caption'),'concurrent save did not leave a draft conflict')
        w.click('#save')
        w.button('Keep draft for latest version')

    with ThreadingHTTPServer(('127.0.0.1',0),helpers['Media']) as server:
        Thread(target=server.serve_forever,daemon=True).start()
        try:
            host=f'127.0.0.1:{server.server_port}'
            url=f'http://{host}/history-password'
            first={**json.loads(backup('Retained','retained.example')),'timerId1':'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}
            raw={**first,'numSets':'2','setName2':'Protected reading',
                 'sites2':host+'/history-password','times2':'0000-2400','days2':127,
                 'activeBlock2':True,'blockURL2':'password.html?$S&$U','passwordSetSpec2':'old-reading-password'}
            inspected=w.op('inspect-import',text=json.dumps(raw))
            approved=w.op('accept-import',candidate=inspected['candidate'])
            w.op('commit',base=approved['base'],importId=approved['importId'],draft=inspected['config'])
            w.tab(w.root+'options.html')
            w.op('classic-save',base=1,options=first,allowLossy=True)
            w.b.close()
            w.edit()
            w.settings()
            restore(1)
            w.click('#dialog-accept')
            assert w.css('#confirm').is_displayed(), 'History staged a protected set without a replacement'
            assert 'Protected reading' in w.text('#dialog-body')
            fill(w,password,'first-draft-password')
            w.click('#dialog-accept')
            until(lambda:'staged as a draft' in w.text('#notice'),'replacement did not stage a History draft')
            assert w.op('status')['revision']==2
            w.tab(url)
            assert w.b.get_url()==url, 'staging the History draft installed the missing set'
            w.b.close()
            w.edit()
            nav(w,'Retained')
            fill(w,amount,'37')
            second=w.tab(w.root+'website/settings.html')
            w.commit(lambda c: next(r for r in c['rules'] if r['kind']=='budget')['timer'].update(size='2'))
            w.b.switch_to_window(primary)
            keep_against_latest()
            assert 'Protected reading' in w.text('#dialog-body')
            assert w.css(password).get_property('value')=='', 'conflict review should not reuse a discarded credential'
            replacement='replacement-reading-password'
            fill(w,password,replacement)
            w.click('#dialog-accept')
            until(lambda:'Draft retained for the latest version' in w.text('#notice'),'replacement did not rebase the History draft')
            assert w.op('status')['revision']==3
            config=save(w,4)
            assert next(r for r in config['rules'] if r['kind']=='budget')['amount']==37
            w.tab(url)
            until(lambda:w.b.get_url().startswith(w.root+'website/gate.html#'),'saved replacement did not protect the restored site')
            until(lambda:w.css('#password-input').is_displayed(),'restored gate did not ask for a password')
            w.click('#password button')
            until(lambda:'Password not accepted' in w.text('#notice'),'restored gate accepted a blank password')
            fill(w,'#password-input',replacement)
            w.click('#password button')
            until(lambda:w.b.get_url()==url,'replacement password did not grant access')
            w.b.close()
            w.b.switch_to_window(primary)

            # Stage a different protected set and edit it before a conflict.
            imported={**raw,'timerId2':'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                      'setName2':'Imported reading','sites2':host+'/import-password'}
            preview(w,json.dumps(imported))
            w.click('#dialog-accept')
            until(lambda:'staged as a draft' in w.text('#notice'),'protected import was not staged')
            nav(w,'Retained')
            fill(w,amount,'42')
            w.b.switch_to_window(second)
            w.commit(lambda c: next(r for r in c['rules'] if r['kind']=='budget')['timer'].update(size='3'))
            w.b.switch_to_window(primary)
            keep_against_latest()
            assert 'Imported reading' in w.text('#dialog-body')
            fill(w,password,'replacement-import-password')
            w.click('#dialog-accept')
            until(lambda:w.text('#dialog-title')=='Review retained import' and w.css('#confirm').is_displayed(),
                  'replacement did not reach the retained import comparison')
            w.click('#dialog-accept')
            until(lambda:'Draft edits retained' in w.text('#notice'),'protected import was not re-approved')
            config=save(w,6)
            assert next(r for r in config['rules'] if r['kind']=='budget')['amount']==42
            assert config['legacy']['options']['passwordSetSpec2']=='replacement-import-password'

            # Restoring a shared-password page must not recover the old global secret.
            shared={**raw,'setName2':'Shared reading','timerId2':'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                    'passwordRequire2':'1','passwordSetSpec2':'','orp':'retired-override-password'}
            imported=w.op('inspect-import',text=json.dumps(shared))
            approved=w.op('accept-import',candidate=imported['candidate'])
            w.op('commit',base=approved['base'],importId=approved['importId'],draft=imported['config'])
            access_password='history-settings-password'
            w.tab(w.root+'options.html')
            w.op('classic-save',base=7,options={**first,'oa':'1','password':access_password,'orp':''},allowLossy=True)
            w.b.close()
            w.b.switch_to_window(primary)
            w.settings()
            until(lambda:w.text('#view-title')=='Settings locked','settings password did not protect the editor')
            w.click('#settings-access')
            until(lambda:w.text('#dialog-title')=='Unlock settings' and w.css('#confirm').is_displayed(),'unlock prompt did not open')
            fill(w,'#dialog-body input',access_password)
            w.click('#dialog-accept')
            until(lambda:w.text('#settings-access')=='Lock settings','settings password did not unlock the editor')
            restore(7)
            assert 'Shared reading' in w.text('#dialog-body') and 'missing its override password' in w.text('#dialog-body')
            w.click('#dialog-accept')
            until(lambda:'staged as a draft' in w.text('#notice'),'shared-password restore was not staged')
            w.click('#save')
            until(lambda:'missing its override password' in w.text('#notice'),'restore saved without its shared password')
            assert w.op('status')['revision']==8
            nav(w,'Retained')
            fill(w,amount,'43')
            # Follow the review link with an edited restore already staged.
            restore(7)
            w.click('#dialog-body a')
            until(lambda:w.b.get_url()==w.root+'options.html' and w.css('#setName1').is_displayed(),
                  'History link did not open Advanced options in the unlocked tab')
            w.click('#tabGeneral a')
            if w.css('#fullOptsGen').is_displayed():
                w.click('#fullOptsGen')
            override=w.css('#overridePassword')
            assert override.is_displayed() and override.is_enabled(), 'Override password was not editable'
            assert override.get_property('value')=='', 'Advanced options recovered a retired override password'
            fill(w,'#overridePassword','new-override-password')
            w.click('#saveOptions')
            until(lambda:w.op('classic-read')['base']==9,'override password was not saved from Advanced options')
            w.b.go_back()
            keep_against_latest()
            until(lambda:'Draft retained for the latest version' in w.text('#notice'),'configured password did not rebase the restore')
            config=save(w,10)
            assert next(r for r in config['rules'] if r['kind']=='budget')['amount']==43
            assert config['legacy']['options']['orp']=='new-override-password'
            w.tab(url)
            until(lambda:w.b.get_url().startswith(w.root+'website/gate.html#'),'restored shared password page did not protect the site')
            until(lambda:w.css('#password-input').is_displayed(),'restored gate did not offer the new shared password')
            fill(w,'#password-input','new-override-password')
            w.click('#password button')
            until(lambda:w.b.get_url()==url,'new override password did not grant access')
        finally:
            server.shutdown()
    print('PASS History and retained imports recover missing set passwords; the shared-password link keeps the editor unlocked and preserves the restore draft.',flush=True)


def editor_cases(w):
    w.settings()
    primary = w.b.current_window_handle
    a, b = backup(), backup('Beta', 'beta.example')
    preview(w, a)
    w.click('#dialog-accept')
    until(lambda: 'staged as a draft' in w.text('#notice'), 'first import was not staged')
    nav(w, 'Alpha')
    amount = '[data-editor-key$="-amount"]'
    fill(w, amount, '35')
    preview(w, b)
    w.click('#confirm [value=cancel]')
    until(lambda: not w.css('#confirm').is_displayed(), 'second preview did not cancel')

    # Inspecting a file does not permit committing it, and a pending candidate
    # from another settings tab is not usable here.
    second = w.tab(w.root+'website/settings.html')
    until(lambda: w.text('#view-title') != '', 'second settings tab did not initialize')
    candidate = w.op('inspect-import', text=b)
    w.b.switch_to_window(primary)
    try:
        w.op('accept-import', candidate=candidate['candidate'])
        raise AssertionError('Another tab accepted the import candidate')
    except ValueError as error:
        assert 'preview' in str(error).lower()
    try:
        w.op('commit', base=0, draft=candidate['config'])
        raise AssertionError('A canceled import was accepted at commit')
    except ValueError as error:
        assert 'review changed classic' in str(error).lower()
    config = save(w, 1)
    assert config['legacy']['options']['setName1'] == 'Alpha allowance'
    rule = next(r for r in config['rules'] if r['kind'] == 'budget')
    assert rule['amount'] == 35
    site = rule['members'][0]
    amount = f'[data-editor-key="{rule["id"]}-amount"]'
    print('PASS canceling preview B preserves edited import A; previews and tab approvals remain separate.', flush=True)

    def add_native(config):
        config['sites'].append(dict(id='neighbor', name='Neighbor', basis='open', patterns=['neighbor.example'], exceptions=[]))
        config['rules'] += [
            dict(id='neighbor-budget', name='Other allowance', kind='budget', members=['neighbor'], enabled=True, schedule=ALL,
                 method='fixed', amount=30, period=120, offset=0, rollover=False),
            dict(id='editor-entry', name='Entry', kind='entry', members=['neighbor'], enabled=True, schedule=ALL,
                 seconds=30, autoStart=False, requireFocus=False, autoContinue=True),
            dict(id='editor-repeat', name='Repeat', kind='repeat', members=['neighbor'], enabled=True, schedule=ALL,
                 interval=10, waitSeconds=None, autoStart=False, requireFocus=False, autoContinue=True),
        ]
        config['protection'] = dict(enabled=True, surfaces=['groups'], windows=[dict(days=list(range(7)), start='10:00', end='10:06'), dict(days=list(range(7)), start='10:10', end='11:00')])
    w.b.switch_to_window(second)
    w.commit(add_native)
    w.b.switch_to_window(primary)
    until(lambda: 'Neighbor' in w.text('#sidebar'), 'latest settings did not reach the first tab')
    nav(w, 'Alpha')
    w.click('#domains')
    domain_fields = w.b.find_elements(By.CSS_SELECTOR, '#dialog-body textarea[data-domain-field]')
    # The domain fields are each nested under their own label.
    assert len(domain_fields) == 2
    domains, exceptions = domain_fields
    domains.clear();domains.send_keys('alpha.example', Keys.ENTER, 'new.example')
    exceptions.send_keys('alpha.example/work/*')
    pending = [domains.get_property('value'), exceptions.get_property('value')]

    def assert_pending():
        assert w.css('#confirm').is_displayed(), 'background refresh closed the domain dialog'
        assert [field.get_property('value') for field in w.b.find_elements(By.CSS_SELECTOR, '#dialog-body textarea[data-domain-field]')] == pending

    w.b.switch_to_window(second)
    w.commit(lambda c: next(r for r in c['rules'] if r['id']=='neighbor-budget').update(amount=40))
    w.b.switch_to_window(primary)
    until(lambda: 'Loaded the latest settings' in w.text('#notice'), 'unrelated save was not loaded')
    assert_pending()
    w.b.switch_to_window(second)
    w.clock(CLOCK.replace(minute=6))
    w.b.switch_to_window(primary)
    until(lambda: 'Locked' in w.text('#window-status'), 'unrelated editing window did not close')
    assert_pending()
    assert w.css('#dialog-accept').is_enabled(), (w.text('#dialog-body .field-error'), pending)

    # Revalidate against changed permissions without destroying the user's input.
    w.b.switch_to_window(second)
    w.commit(lambda c: c['protection'].update(surfaces=['sites']))
    w.b.switch_to_window(primary)
    until(lambda: not w.css('#dialog-accept').is_enabled(), 'related site lock did not prevent applying domains')
    assert_pending()
    w.b.switch_to_window(second)
    w.clock(CLOCK.replace(minute=10))
    w.b.switch_to_window(primary)
    until(lambda: w.css('#dialog-accept').is_enabled(), 'domain draft did not become applicable again')
    assert_pending()
    name = '#dialog-body .domain-fields > label:first-child input'
    old_name = w.css(name).get_property('value')
    fill(w, name, '')
    assert not w.css('#dialog-accept').is_enabled(), 'empty website name accepted'
    fill(w, name, old_name)
    assert w.css('#dialog-accept').is_enabled()
    w.click('#dialog-accept')
    until(lambda: w.css('#draft-bar').is_displayed(), 'domain inputs were not applied to the draft')
    config = save(w, 5)
    saved_site = next(s for s in config['sites'] if s['id']==site)
    assert saved_site['patterns'] == ['alpha.example', 'new.example'] and saved_site['exceptions']==['alpha.example/work/*']
    assert next(r for r in config['rules'] if r['id']=='neighbor-budget')['amount']==40
    print('PASS pending domain fields survive unrelated save and lock transitions, and are revalidated before application.', flush=True)

    # Undo the only draft change after a concurrent save. The old value must
    # not be displayed as a clean editor while the new value is enforced.
    fill(w, amount, '55')
    w.b.switch_to_window(second)
    w.commit(lambda c: next(r for r in c['rules'] if r['id']==rule['id']).update(amount=45))
    w.b.switch_to_window(primary)
    until(lambda: 'Another version was saved' in w.text('#draft-caption'), 'conflict did not appear')
    fill(w, amount, '35')
    until(lambda: w.css(amount).get_property('value')=='45' and not w.css('#draft-bar').is_displayed(), 'undo left the editor silently stale')
    print('PASS undoing last local edit adopts concurrent saved value.', flush=True)

    def open_wait():
        nav(w, 'Neighbor')
        w.click('[data-editor-key="editor-repeat-options"]')
        w.click('[data-editor-detail="editor-repeat-duration"] > summary')
    open_wait()
    w.click('[data-editor-key="editor-repeat-inherit-independent"]')
    wait_field = '[data-editor-key="editor-repeat-waitSeconds"]'
    fill(w, wait_field, '')
    assert w.css(wait_field).get_property('value') == ''
    assert w.css('[data-editor-key="editor-repeat-inherit-independent"]').is_selected()
    w.click('#save')
    until(lambda: 'Re-entry wait' in w.text('#notice'), 'blank independent wait was accepted as a link')
    assert w.op('load')['workspace']['revision']==6
    w.b.navigate(w.root+'website/settings.html')
    until(lambda: 'Unsaved draft recovered' in w.text('#notice'), 'blank draft did not survive reload')
    open_wait()
    assert w.css('[data-editor-key="editor-repeat-inherit-independent"]').is_selected()
    assert w.css(wait_field).get_property('value')==''
    fill(w, wait_field, '45')
    config = save(w, 7)
    assert next(r for r in config['rules'] if r['id']=='editor-repeat')['waitSeconds']==45
    print('PASS blank independent wait stays invalid across draft reload; a real duration saves independently.', flush=True)


def locked_additions(w):
    w.settings()

    def setup(config):
        config['sites'] = [dict(id='reading', name='Reading', basis='focused',
                                patterns=['reading.example'], exceptions=[])]
        config['rules'] = [dict(id='existing', name='Existing allowance', kind='budget', members=['reading'],
                                enabled=True, schedule=ALL, method='fixed', amount=30, period=120,
                                offset=0, rollover=False)]
        config['protection'] = dict(enabled=True, surfaces=['sites', 'groups'], windows=[
            dict(days=list(range(7)), start='10:00', end='10:06'),
            dict(days=list(range(7)), start='10:10', end='11:00'),
        ])

    baseline = w.commit(setup)['workspace']
    revision, before = baseline['revision'], baseline['config']
    w.clock(CLOCK.replace(minute=6))
    until(lambda: 'Reading' in w.text('#sidebar') and 'Locked' in w.text('#window-status'),
          'website fixture did not enter the scheduled lock')

    # A valid addition alone is not permission to bypass the reviewed save.
    bare = dict(id='bare', name='Bare commit', basis='focused', patterns=['bare.example'], exceptions=[])
    try:
        w.op('commit', base=revision, draft=dict(before, sites=[*before['sites'], bare]))
    except ValueError as error:
        assert 'lock' in str(error).lower()
    else:
        raise AssertionError('A bare additions commit succeeded during the lock')
    assert w.op('load')['workspace'] == baseline

    w.button('+ Add website')
    fill(w, '#dialog-body input[required]', 'Journal')
    fill(w, '#dialog-body input[placeholder="example.org"]', 'journal.example')
    w.click('#dialog-accept')
    until(lambda: w.text('#view-title') == 'Journal', 'locked website creation did not stage a draft')

    assert w.text('#domains').startswith('Edit domains')
    w.click('#domains')
    domains, exceptions = w.b.find_elements(By.CSS_SELECTOR, '#dialog-body textarea[data-domain-field]')
    domains.send_keys(Keys.END, Keys.ENTER, 'archive.journal.example')
    exceptions.send_keys('journal.example/work/*')
    w.click('#dialog-accept')
    until(lambda: w.text('#domains') == 'Edit domains (2)', 'domain edits to the new website were not applied')
    w.button('Set a time limit')
    budget = '[data-editor-key$="-amount"]'
    fill(w, budget, '22')
    journal_tracking = '[data-editor-key$="-basis-open"]'
    w.click('[data-editor-detail$="-tracking"] > summary')
    w.click(journal_tracking)

    nav(w, 'Reading')
    w.click('[data-editor-detail="reading-add-picker"] > summary')
    w.click('[data-editor-key="reading-add-entry"]')
    delay = '[data-editor-key$="-seconds"]'
    fill(w, delay, '45')
    delay_switch = f'.ed-rule:has({delay}) .ed-rule-switch input'
    w.click(delay_switch)
    assert not w.css('#confirm').is_displayed() and not w.css(delay_switch).is_selected()
    w.click(delay_switch)
    assert not w.css('#confirm').is_displayed() and w.css(delay_switch).is_selected()
    assert not w.css('[data-editor-key="existing-amount"]').is_enabled()
    assert not w.css('[data-editor-key="existing-enabled"]').is_enabled()
    assert not w.css('[data-editor-key="reading-basis-open"]').is_enabled()
    assert w.text('#domains').startswith('View domains')
    w.click('#domains')
    assert w.css('#dialog-body textarea[data-domain-field]').get_property('readOnly')
    assert not w.css('#dialog-accept').is_displayed()
    w.click('#confirm [value=cancel]')
    until(lambda: not w.css('#confirm').is_displayed(), 'saved domain viewer did not close')

    review_additions(w, '10:10')
    w.shot('locked-additions')
    assert w.op('load')['workspace'] == baseline, 'opening the warning saved changes'
    w.click('#confirm [value=cancel]')
    until(lambda: not w.css('#confirm').is_displayed() and w.css('#save').is_enabled(),
          'cancel did not return to the unsaved additions')
    assert w.op('load')['workspace'] == baseline, 'canceling the warning changed saved settings'
    assert w.css(delay).get_property('value') == '45'
    nav(w, 'Journal')
    assert w.css(budget).get_property('value') == '22'
    assert w.css(journal_tracking).is_selected() and w.text('#domains') == 'Edit domains (2)'

    review_additions(w, '10:10')
    config = confirm_additions(w, revision+1)
    journal = next(s for s in config['sites'] if s['name'] == 'Journal')
    assert journal['patterns'] == ['journal.example', 'archive.journal.example']
    assert journal['exceptions'] == ['journal.example/work/*'] and journal['basis'] == 'open'
    limit = next(r for r in config['rules'] if r['members'] == [journal['id']])
    entry = next(r for r in config['rules'] if r['members'] == ['reading'] and r['kind'] == 'entry')
    assert limit['kind'] == 'budget' and limit['amount'] == 22 and limit['enabled']
    assert entry['seconds'] == 45 and entry['enabled']
    assert dict(config,
                sites=[s for s in config['sites'] if s['id'] != journal['id']],
                rules=[r for r in config['rules'] if r['id'] not in (limit['id'], entry['id'])]) == before
    assert not w.css(budget).is_enabled() and not w.css(journal_tracking).is_enabled()
    assert w.text('#domains').startswith('View domains')
    nav(w, 'Reading')
    assert not w.css(delay).is_enabled()

    w.clock(CLOCK.replace(minute=10))
    until(lambda: 'Editing open' in w.text('#window-status') and w.css(delay).is_enabled(),
          'saved addition did not become editable at the next opening')
    print('PASS locked website and restriction drafts require a reviewed save; cancel retains edits and saving locks the additions.', flush=True)


def locked_enable(w):
    w.settings()
    budget = dict(method='fixed', amount=30, period=120, offset=0, rollover=False)
    wait = dict(autoStart=False, requireFocus=False, autoContinue=True)
    targets = [
        dict(id='hours', name='Reading hours', kind='block', members=['reading']),
        dict(id='limit', name='Reading limit', kind='budget', members=['reading'], **budget),
        dict(id='entry', name='Reading delay', kind='entry', members=['reading'], seconds=30, **wait),
        dict(id='break', name='Reading break', kind='repeat', members=['reading'], interval=10, waitSeconds=30, **wait),
        dict(id='pool', name='Shared allowance', kind='budget', members=['reading', 'research'], **budget),
    ]

    def setup(config):
        config['sites'] = [
            dict(id=site, name=site.title(), basis='open', patterns=[f'{site}.example'], exceptions=[])
            for site in ('reading', 'research')
        ]
        config['rules'] = [dict(enabled=False, schedule=ALL, **rule) for rule in targets]
        config['rules'].append(dict(id='existing', name='Existing allowance', kind='budget', members=['reading'],
                                    enabled=True, schedule=ALL, **budget))
        config['protection'] = dict(enabled=True, surfaces=['sites', 'groups'], windows=[
            dict(days=list(range(7)), start='10:00', end='10:06'),
            dict(days=list(range(7)), start='10:10', end='11:00'),
        ])

    def key(id, field='enabled'):
        return f'[data-editor-key="{id}-{field}"]'

    def review(rule, *, keyboard=False):
        switch = w.css(key(rule['id']))
        assert switch.is_enabled() and not switch.is_selected(), rule['name']
        if keyboard:
            switch.send_keys(Keys.SPACE)
        else:
            switch.click()
        until(lambda: w.css('#confirm').is_displayed(), f'{rule["name"]} did not prompt for confirmation')
        assert rule['name'] in w.text('#dialog-title')
        assert '10:10' in w.text('#dialog-body')
        assert w.text('#dialog-accept') == 'Turn on'

    baseline = w.commit(setup)['workspace']
    revision, expected = baseline['revision'], baseline['config']
    saved_rules = {rule['id']: rule for rule in expected['rules']}
    until(lambda: 'Reading' in w.text('#sidebar') and 'Editing open' in w.text('#window-status'),
          'locked-switch fixture did not load during the editing window')
    nav(w, 'Reading')
    amount = key('existing', 'amount')
    fill(w, amount, '35')
    w.click(key('existing'))  # Draft Off, but the saved rule is already On.
    assert not w.css('#confirm').is_displayed() and not w.css(key('existing')).is_selected()

    w.clock(CLOCK.replace(minute=6))
    until(lambda: 'Locked' in w.text('#window-status'), 'editing window did not close')
    assert not w.css(key('existing')).is_enabled(), 'a saved On rule became eligible from a draft Off edit'
    assert not w.css(amount).is_enabled() and not w.css(key('limit', 'amount')).is_enabled()
    assert not w.css('#save').is_enabled()
    w.click('[data-editor-detail="reading-add-picker"] > summary')
    assert w.css(key('reading', 'add-budget')).is_enabled()

    review(targets[0], keyboard=True)
    assert w.op('load')['workspace'] == baseline, 'opening the confirmation changed saved settings'
    w.click('#confirm [value=cancel]')
    until(lambda: not w.css('#confirm').is_displayed(), 'turn-on confirmation did not cancel')
    assert w.op('load')['workspace'] == baseline, 'canceling changed saved settings'
    assert not w.css(key('hours')).is_selected() and w.css(amount).get_property('value') == '35'

    for rule in targets:
        id = rule['id']
        if id == 'pool':
            nav(w, rule['name'])
            assert not w.css(key(id, 'member-reading')).is_enabled()
            assert not w.css(key(id, 'amount')).is_enabled()
        review(rule)
        w.click('#dialog-accept')
        revision += 1
        saved_rules[id]['enabled'] = True
        until(lambda: w.op('status')['revision'] == revision, f'{rule["name"]} did not save immediately')
        assert w.op('load')['workspace']['config'] == expected, f'turning on {rule["name"]} saved other changes'
        until(lambda: w.css(key(id)).is_selected() and not w.css(key(id)).is_enabled(),
              f'{rule["name"]} did not stay On and locked')

    w.clock(CLOCK.replace(minute=10))
    until(lambda: 'Editing open' in w.text('#window-status'), 'editing window did not reopen')
    assert w.css(key('pool')).is_enabled()
    nav(w, 'Reading')
    assert w.css(amount).get_property('value') == '35' and not w.css(key('existing')).is_selected()
    assert w.css(key('hours')).is_enabled()
    w.click(key('hours'))
    assert not w.css('#confirm').is_displayed() and not w.css(key('hours')).is_selected()
    assert w.op('status')['revision'] == revision, 'the unlocked switch saved without review'
    saved_rules['hours']['enabled'] = False
    saved_rules['existing'].update(amount=35, enabled=False)
    assert save(w, revision+1) == expected
    print('PASS locked switches confirm and save only the selected rule; other controls stay locked and draft edits survive.', flush=True)


def locked_timers(w):
    w.settings()

    def setup(config):
        config['sites'] = [dict(id='reading', name='Reading', patterns=['127.0.0.1'], exceptions=[], basis='open')]
        config['rules'] = [
            dict(id=id, name=name, kind='budget', enabled=True, members=['reading'], schedule=ALL,
                 method='fixed', amount=amount, period=1440, offset=0, rollover=False,
                 timer=dict(id=f'{id}-countdown', visible=True, label=True, size='3',
                            anchor=anchor, offsetX=x, offsetY=y))
            for id, name, amount, anchor, x, y in [
                ('allowance', 'YouTube · Daily limit', 178, '0', '2', '0'),
                ('playback', 'YouTube · Playback break', 13, '0', '2', '0'),
                ('neighbor', 'Nearby timer', 45, '3', '80', '0'),
            ]
        ]
        config['protection'] = dict(enabled=True, surfaces=['sites', 'groups'], windows=[
            dict(days=list(range(7)), start='10:00', end='10:06'),
        ])

    expected = w.commit(setup)['workspace']['config']
    w.clock(CLOCK.replace(minute=6))
    until(lambda: 'Locked' in w.text('#window-status'), 'editing window did not close')
    nav(w, 'Reading')
    assert not w.css('[data-editor-key="allowance-amount"]').is_enabled()

    target = '.leechblock-timer-handle[aria-label="Move YouTube · Daily limit"]'
    playback = '.leechblock-timer-handle[aria-label="Move YouTube · Playback break"]'
    peer = '.leechblock-timer-handle[aria-label="Move Nearby timer"]'

    def bounds(selector):
        return w.b.execute_script('''
          const row = document.querySelector(arguments[0])?.closest('.leechblock-timer-row');
          const r = row?.getBoundingClientRect();
          return r?.width && r.height ? [r.left, r.top, r.width, r.height] : null;
        ''', script_args=[selector])

    def near(actual, expected):
        return all(abs(a-b) < 1 for a,b in zip(actual, expected))

    def at(selector, point):
        rect = bounds(selector)
        return rect and near(rect[:2], point)

    def drag_to(x, y):
        left, top, _, _ = bounds(target)
        mouse = w.b.actions.sequence('pointer', 'countdown-mouse', pointer_params={'pointerType': 'mouse'})
        mouse.pointer_move(0, 0, origin=w.css(target)).pointer_down().pointer_move(
            round(x-left), round(y-top), duration=180, origin='pointer').pointer_up().perform()

    def verify_move(anchor, offsets, point):
        w.edit()

        def saved_config():
            config = w.op('load')['workspace']['config']
            timer = config['rules'][0]['timer']
            if timer['anchor'] == anchor and near((float(timer['offsetX']), float(timer['offsetY'])), offsets):
                return config

        config = until(saved_config, f'locked countdown did not save preset {anchor} with offsets {offsets}', timeout=5)
        expected['rules'][0]['timer'].update({key: config['rules'][0]['timer'][key]
                                              for key in ('anchor', 'offsetX', 'offsetY')})
        assert config == expected, 'a countdown gesture changed other saved settings'
        assert 'Locked' in w.text('#window-status')
        w.b.switch_to_window(article)
        assert at(target, point), f'dropped countdown did not stay at {point}'
        assert at(peer, peer_point), 'moving one countdown displaced its neighbor'
        w.b.refresh()
        until(lambda: at(target, point) and at(peer, peer_point),
              f'reloading did not restore both countdown positions after moving to {point}')

    with ThreadingHTTPServer(('127.0.0.1', 0), helpers['Media']) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            article = w.tab(f'http://127.0.0.1:{server.server_port}/timer-header')
            strip_bottom, header_bottom = w.b.execute_script('return ["#loading","header"].map(s => document.querySelector(s).getBoundingClientRect().bottom)')
            until(lambda: bounds(target) and bounds(playback) and bounds(peer), 'countdowns did not appear')
            _, top, _, height = bounds(target)
            _, second_top, _, second_height = bounds(playback)
            assert top >= strip_bottom, 'a saved zero offset must clear the loading strip'
            assert top + height == second_top, 'stacked countdowns must touch without overlapping'
            assert top == header_bottom - (second_top + second_height) == 3, 'expected 3px above and below the stack'
            w.shot('stacked-countdowns')
            print(f'PASS two extra-large countdowns leave {top}px above and below in a {header_bottom}px header.', flush=True)
            peer_left, peer_top, _, peer_height = bounds(peer)
            peer_point = (peer_left, peer_top)
            vw, vh = w.b.execute_script('return [visualViewport.width, visualViewport.height]')

            free = (round(vw/3), round(vh/3))
            drag_to(*free)
            verify_move('0', free, free)

            drag_to(free[0], 0)
            verify_move('0', (free[0], top), (free[0], top))
            w.css(target).send_keys(Keys.ARROW_UP)
            assert bounds(target)[1] == top, 'a nudge crossed the top inset'

            left, _, width, _ = bounds(playback)
            beside = (left + width, top)
            drag_to(beside[0] + 6, 0)
            verify_move('0', beside, beside)
            assert bounds(playback)[1] == top, 'snapping displaced the saved countdown'
            w.shot('countdowns-below-strip')

            _, _, width, height = bounds(target)
            right, bottom = vw-width-2, vh-height-2
            drag_to(right-6, bottom)  # Drop near, rather than on, the bottom-right preset.
            verify_move('8', (-2, -2), (right, bottom))

            w.css(target).send_keys(Keys.ARROW_LEFT)
            verify_move('8', (-3, -2), (right-1, bottom))

            peer_bottom = peer_top+peer_height
            drag_to(peer_left, peer_bottom+6)
            verify_move('3', (peer_left, peer_bottom-(vh-height)/2), (peer_left, peer_bottom))
        finally:
            server.shutdown()
    print('PASS locked countdowns can move, snap and nudge; reload preserves the moved countdown without changing its neighbor.', flush=True)


def editing_times(w):
    w.settings()
    original = ('10:00', '10:25')
    resized = ('09:45', '10:10')
    window = dict(days=list(range(7)), start=original[0], end=original[1])
    duration = '.planner-duration'

    def setup(config):
        config['protection'] = dict(enabled=True, surfaces=['protection'], windows=[window])

    def times():
        return tuple(w.css(f'[data-time={edge}]').get_property('value') for edge in ('start', 'end'))

    def mouse():
        return w.b.actions.sequence('pointer', 'editing-time-mouse', pointer_params={'pointerType': 'mouse'})

    def hold(edge, minutes):
        # Grab just inside the visible bar's edge, even when the grip is hidden by protection.
        x, y, width = w.b.execute_script('''
          const bar = arguments[0].getBoundingClientRect();
          const ruler = arguments[1].getBoundingClientRect();
          return [arguments[2] === 'start' ? bar.left + 2 : bar.right - 2,
                  bar.top + bar.height / 2, ruler.width];
        ''', script_args=[w.css('.interval-bar'), w.css('#schedule-track'), edge])
        mouse().pointer_move(round(x), round(y)).pointer_down().pointer_move(
            round(width * minutes / 1440), 0, duration=180, origin='pointer').perform()

    revision = w.commit(setup)['workspace']['revision']
    nav(w, 'Protection')
    until(lambda: times() == original and 'Editing open' in w.text('#window-status'),
          'saved editing window did not load unlocked')
    original_summary = w.text(duration)

    hold('end', 15)
    assert '10:00–10:40 · 40 min' in w.text(duration)
    w.b.actions.sequence('key', 'editing-time-keys').key_down(Keys.ESCAPE).key_up(Keys.ESCAPE).perform()
    assert w.text(duration) == original_summary
    mouse().pointer_up().perform()
    assert times() == original and w.text(duration) == original_summary
    assert not w.css('#draft-bar').is_displayed()

    current = original
    for edge, expected, minutes in [('start', ('09:45', '10:25'), 40), ('end', resized, 25)]:
        hold(edge, -15)
        live_summary = w.text(duration)
        assert f'{expected[0]}–{expected[1]} · {minutes} min' in live_summary, live_summary
        assert times() == current
        if edge == 'start':
            w.shot('editing-time-drag')
        mouse().pointer_up().perform()
        assert times() == expected
        current = expected

    w.click('#save')
    until(lambda: w.css('#confirm').is_displayed(), 'editing window save did not open its review')
    w.click('#dialog-accept')
    until(lambda: f'Saved version {revision+1}' in w.text('#notice'), 'resized editing window did not save')
    expected_windows = [dict(window, start=resized[0], end=resized[1])]
    assert w.op('load')['workspace']['config']['protection']['windows'] == expected_windows

    w.b.refresh()
    nav(w, 'Protection')
    until(lambda: times() == resized, 'reload did not restore the resized editing window')
    w.reach(CLOCK.replace(minute=10))
    until(lambda: 'Locked' in w.text('#window-status') and not w.css('[data-time=start]').is_enabled(),
          'Protection did not lock at the new closing time')
    locked_summary = w.text(duration)
    for edge, minutes in [('start', -15), ('end', 15)]:
        hold(edge, minutes)
        assert w.text(duration) == locked_summary
        mouse().pointer_up().perform()
        assert times() == resized and w.text(duration) == locked_summary
    assert not w.css('#draft-bar').is_displayed()
    assert w.op('load')['workspace']['revision'] == revision+1
    print('PASS editing window edges preview, cancel, save and reload while unlocked, and do not resize when locked.', flush=True)


def creation_windows(w):
    w.settings()
    name = '#dialog-body input[required]'
    pattern = '#dialog-body input[placeholder="example.org"]'
    member = '#dialog-body input[value="reading"]'

    def setup(config):
        config['sites'] = [
            dict(id=site, name=site.title(), basis='focused', patterns=[f'{site}.example'], exceptions=[])
            for site in ('reading', 'research', 'reference')
        ]
        config['rules'] = [dict(id='existing-pool', name='Existing pool', kind='budget',
                                members=['reading', 'reference'], shared=True, enabled=True, schedule=ALL,
                                method='fixed', amount=30, period=120, offset=0, rollover=False)]
        config['protection'] = dict(enabled=True, surfaces=['sites', 'groups', 'general'], windows=[
            dict(days=list(range(7)), start='10:00', end='10:06'),
            dict(days=list(range(7)), start='10:10', end='11:00'),
        ])

    def open_dialog(action, title):
        w.button(action)
        assert w.css('#confirm').is_displayed() and w.text('#dialog-title') == title

    def move(hour, minute, label, *, next_day=False):
        w.clock((CLOCK+timedelta(days=next_day)).replace(hour=hour, minute=minute))
        until(lambda: label in w.text('#window-status'), f'editing window did not become {label}')

    baseline = w.commit(setup)['workspace']
    revision = baseline['revision']
    until(lambda: 'Existing pool' in w.text('#sidebar') and 'Editing open' in w.text('#window-status'),
          'creation fixture did not load during the editing window')

    open_dialog('+ Add website', 'Add a website')
    fill(w, name, 'New website')
    fill(w, pattern, 'new.example')
    move(10, 6, 'Locked')
    assert w.css('#confirm').is_displayed() and w.css('#dialog-accept').is_enabled()
    assert w.css(name).get_property('value') == 'New website'
    assert w.css(pattern).get_property('value') == 'new.example'
    assert not w.css('#draft-bar').is_displayed()
    fill(w, pattern, 'final.example')
    w.click('#dialog-accept')
    until(lambda: w.text('#view-title') == 'New website', 'website creation could not apply after the closing boundary')

    open_dialog('+ Add pool', 'Add a shared allowance')
    w.click('#confirm [value=cancel]')
    until(lambda: not w.css('#confirm').is_displayed(), 'pool form opened during the lock did not cancel')

    move(10, 10, 'Editing open')
    open_dialog('+ Add pool', 'Add a shared allowance')
    fill(w, name, 'New pool')
    w.click(member)
    move(11, 0, 'Locked')
    assert w.css('#confirm').is_displayed() and w.css('#dialog-accept').is_enabled()
    assert w.css(name).get_property('value') == 'New pool' and w.css(member).is_selected()
    w.click('#dialog-body input[value="research"]')
    w.click('#dialog-accept')
    until(lambda: w.text('#view-title') == 'New pool', 'pool creation could not apply after the closing boundary')

    w.click('[data-editor-detail$="-scope"] > summary')
    w.click('[data-editor-key$="-member-reference"]')
    pool_amount = '[data-editor-key$="-amount"]'
    fill(w, pool_amount, '60')
    nav(w, 'Existing pool')
    assert not w.css('[data-editor-key="existing-pool-member-research"]').is_enabled()
    assert not w.css(pool_amount).is_enabled()
    assert w.op('load')['workspace'] == baseline, 'creation or configuring a draft saved without review'

    nav(w, 'New pool')
    review_additions(w, '10:00')
    revision += 1
    config = confirm_additions(w, revision)
    assert next(s for s in config['sites'] if s['name'] == 'New website')['patterns'] == ['final.example']
    pool = next(r for r in config['rules'] if r['name'] == 'New pool')
    assert pool['shared'] and pool['amount'] == 60
    assert set(pool['members']) == {'reading', 'research', 'reference'}
    assert [r for r in config['rules'] if r['id'] != pool['id']] == baseline['config']['rules']
    assert not w.css(pool_amount).is_enabled()
    assert not w.css('[data-editor-key$="-member-reference"]').is_enabled()

    move(10, 0, 'Editing open', next_day=True)
    transfers(w)
    open_dialog('Upload saved settings', 'Upload saved settings to browser sync?')
    move(10, 6, 'Locked', next_day=True)
    assert not w.css('#confirm').is_displayed(), 'stale sync approval was retained'
    assert w.op('status')['revision']==revision

    move(10, 10, 'Editing open', next_day=True)
    open_dialog('+ Add pool', 'Add a shared allowance')
    fill(w, name, 'Pending selection')
    w.click(member)
    w.commit(lambda c: next(s for s in c['sites'] if s['id']=='reading').update(name='Renamed reading'))
    until(lambda: 'Reopen' in w.text('#dialog-body .field-error'), 'stale pool choices did not require a new review')
    assert not w.css('#dialog-accept').is_enabled()
    assert w.css(member).is_selected() and w.css(name).get_property('value')=='Pending selection'
    w.click('#confirm [value=cancel]')
    until(lambda: not w.css('#confirm').is_displayed(), 'pool creation did not cancel')
    assert not w.css('#draft-bar').is_displayed()

    open_dialog('+ Add pool', 'Add a shared allowance')
    fill(w, name, 'Private pending input')
    w.commit(lambda c: c['protection'].update(accessMode='code'))
    until(lambda: w.text('#view-title')=='Settings locked' and not w.css('#confirm').is_displayed()
          and not w.b.find_elements(By.CSS_SELECTOR, '#dialog-body input'), 'access lock did not clear the open editor')
    print('PASS website and pool forms remain editable through closing boundaries; reviewed additions lock when saved and stale approvals stay unavailable.', flush=True)


def classic_after_website_import(w):
    w.settings()
    source = json.loads(w.op('export', includePasswords=True))
    source['config'].pop('legacy', None)
    source['config']['sites'] = [dict(id='reading', name='Reading', patterns=['reading.example'], exceptions=[], basis='open')]
    preview(w, json.dumps(source))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'website-only backup not staged')
    assert 'legacy' not in save(w, 1)

    w.b.navigate(w.root+'options.html')
    until(lambda:w.css('#setName1').is_displayed(), 'Classic editor did not open')
    fill(w, '#setName1', 'After website import')
    w.click('#saveOptions')  # Classic first previews the edit, then commits it.
    until(lambda:w.op('classic-read')['base']==2, 'Classic edit did not save after website import')
    saved = w.settings()['workspace']['config']
    assert saved['legacy']['options']['setName1']=='After website import'
    assert next(s for s in saved['sites'] if s['id']=='reading')['patterns']==['reading.example']
    print('PASS Classic previews and saves a form edit after a website-only import without losing the imported website.', flush=True)


def deleted_advanced(w, folder):
    w.settings()
    editor = w.b.current_window_handle
    raw = json.loads(backup())
    raw.update(numSets='2', setName2='Beta advanced', sites2='beta.example',
               times2='0000-2400', days2=127, activeBlock2=True, closeTab2=True)
    preview(w, json.dumps(raw))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'Classic fixture was not staged')
    initial = save(w, 1)
    deleted = next(rule for rule in initial['rules'] if rule.get('legacySet') == 1)
    timer = deleted['timer']['id']
    nav(w, 'Alpha')
    w.click(f'[data-editor-key="{deleted["id"]}-options"]')
    w.click(f'[data-editor-detail="{deleted["id"]}-manage"] > summary')
    w.button('Remove restriction')
    assert all(rule['id'] != deleted['id'] for rule in save(w, 2)['rules'])

    classic = w.tab(w.root+'options.html')
    until(lambda:w.css('#deletedSetNotice1').is_displayed(), 'Classic did not explain the deleted set')
    notice = w.text('#deletedSetNotice1')
    assert 'no longer blocks' in notice and 'History' in notice
    assert w.text('#blockSetName1') == 'Alpha allowance (deleted)'
    assert not w.css('#sites1').is_enabled() and not w.css('#resetOpts1').is_enabled()

    # Classic files have no tombstone metadata; a fresh import must see an
    # empty row, not a live copy of the deleted rule or its identity.
    w.click('#tabGeneral a')
    if w.css('#fullOptsGen').is_displayed():
        w.click('#fullOptsGen')
    w.click('#exportPasswords')
    w.click('#exportOptionsJSON')

    def downloaded():
        for file in folder.glob('*.json'):
            if file.stat().st_size:
                return file, json.loads(file.read_text(encoding='utf-8'))

    file, exported = until(downloaded, 'Classic export was not downloaded')
    assert exported['numSets'] == '2' and exported['sites2'] == 'beta.example'
    assert {key:value for key,value in exported.items() if key.endswith('1')} == {'sites1':''}
    w.click('.ui-dialog[aria-describedby="alertExportSuccess"] .ui-dialog-buttonpane button')

    w.click('#tabBlockSet1 a')
    w.click('#moveSetR1')
    assert w.css('#deletedSetNotice2').is_displayed() and not w.css('#sites2').is_enabled()
    w.click('#tabBlockSet1 a')
    assert w.css('#sites1').is_enabled() and not w.css('#deletedSetNotice1').is_displayed()
    fill(w, '#sites1', 'beta.example edited.example')
    w.click('#saveOptions')
    until(lambda:w.op('classic-read')['base']==3, 'edit to the other set did not save')

    popup = w.tab(w.root+'add-sites.html')
    until(lambda:w.css('#addSites').is_enabled() and w.css('#addSites').is_displayed(), 'Add Sites did not open')
    choices = w.b.find_elements(By.CSS_SELECTOR, '#blockSet option')
    assert not any(option.text.startswith('Alpha allowance') for option in choices)
    next(option for option in choices if option.text=='Beta advanced').click()
    fill(w, '#sites', 'added.example')
    w.click('#addSites')
    until(lambda:popup not in w.b.window_handles, 'Add Sites did not save to Beta')
    w.b.switch_to_window(editor)
    current = w.settings()['workspace']['config']
    assert current['legacy']['options']['timerId2'] == timer
    assert current['legacy']['options']['sites2'] == 'alpha.example'
    assert current['legacy']['options']['sites1'].split() == ['beta.example', 'edited.example', 'added.example']
    assert 2 in current['legacy']['converted'] and 2 not in current['legacy']['sets']
    assert all(rule['id'] != deleted['id'] for rule in current['rules'])

    # Importing a fresh row into the old numbered position must not inherit
    # a deleted row's UI state. History can still restore the original.
    w.b.switch_to_window(classic)
    w.b.navigate(w.root+'options.html')
    until(lambda:w.css('#setName1').is_displayed(), 'Classic editor did not reload')
    w.click('#tabBlockSet2 a')
    assert w.css('#deletedSetNotice2').is_displayed() and not w.css('#sites2').is_enabled()
    w.click('#tabGeneral a')
    w.css('#importFile').send_keys(str(file))
    w.click('#importOptions')
    imported = '.ui-dialog[aria-describedby="alertImportSuccess"] .ui-dialog-buttonpane button'
    until(lambda:w.css(imported).is_displayed(), 'Classic backup was not staged')
    w.click(imported)
    w.click('#tabBlockSet2 a')
    assert w.css('#sites2').is_enabled() and not w.css('#deletedSetNotice2').is_displayed()
    w.b.switch_to_window(editor)
    nav(w, 'General settings')
    w.button('History')
    w.b.find_element(By.XPATH,"//article[.//h3[text()='Version 1']]//button[text()='Restore as draft']").click()
    w.click('#dialog-accept')
    restored = save(w, 5)
    assert any(rule['id'] == deleted['id'] for rule in restored['rules'])
    print('PASS Deleted Classic sets are read-only, stay deleted when moved, and can be restored through History.', flush=True)


def import_draft_cases(w):
    w.settings()
    primary = w.b.current_window_handle
    preview(w, backup())
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'initial settings not staged')
    save(w, 1)

    # A different imported archive is not in the current record or History.
    # Its native edits must survive an explicit comparison with the latest save.
    preview(w, backup('Beta', 'beta.example'))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'replacement not staged')
    nav(w, 'Beta')
    amount = '[data-editor-key$="-amount"]'
    fill(w, amount, '37')
    second = w.tab(w.root+'website/settings.html')
    until(lambda:w.text('#view-title')=='Alpha', 'other tab did not load saved configuration')
    fill(w, amount, '32')
    save(w, 2)
    w.b.switch_to_window(primary)
    until(lambda:'Another version was saved' in w.text('#draft-caption'), 'import conflict not displayed')
    w.click('#save')
    w.button('Keep draft for latest version')
    until(lambda:w.text('#dialog-title')=='Review retained import' and w.css('#confirm').is_displayed(), 'retained import not offered for explicit review')
    assert 'Beta' in w.text('#dialog-body')
    w.click('#confirm [value=cancel]')
    until(lambda:not w.css('#confirm').is_displayed(), 're-review cancel did not close')
    nav(w, 'Beta')
    assert w.css(amount).get_property('value')=='37'
    assert w.op('load')['workspace']['revision']==2
    w.b.navigate('about:blank')  # Forget the background plan, but keep this tab's edited draft.
    w.settings()
    until(lambda:'Unsaved draft recovered' in w.text('#notice'), 'retained import did not survive reload')
    nav(w, 'Beta')
    assert w.css(amount).get_property('value')=='37'
    w.click('#save')
    w.button('Keep draft for latest version')
    until(lambda:w.text('#dialog-title')=='Review retained import' and w.css('#confirm').is_displayed(), 'retained import could not reopen')
    w.click('#dialog-accept')
    until(lambda:'Draft edits retained' in w.text('#notice'), 'import comparison not acknowledged')
    nav(w, 'Beta')
    assert w.css(amount).get_property('value')=='37'
    config = save(w, 3)
    assert config['legacy']['options']['sites1']=='beta.example' and config['rules'][0]['amount']==37
    print('PASS History freshly inspects the recovered import after leaving Settings and preserves its edits across a concurrent save.', flush=True)

    w.b.switch_to_window(second)
    w.commit(lambda c:c.update(protection=dict(enabled=True, surfaces=['general'], windows=[
        dict(days=list(range(7)), start='10:00', end='10:06'),
        dict(days=list(range(7)), start='10:10', end='11:00')
    ])))
    w.b.switch_to_window(primary)
    until(lambda:w.op('load')['workspace']['revision']==4 and 'Loaded the latest settings' in w.text('#notice'), 'General protection not loaded')
    source = json.loads(w.op('export', includePasswords=True))
    source['config']['rules'][0]['amount'] = 50
    preview(w, json.dumps(source))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'website-only import not staged')
    first_approval = w.op('status')['importApproval']['importId']
    source['config']['rules'][0]['amount'] = 55
    preview(w, json.dumps(source))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'replacement import not staged')
    assert w.op('status')['importApproval']['importId']!=first_approval
    nav(w, 'Beta')
    assert w.css(amount).get_property('value')=='55'
    w.click('#discard')
    w.click('#dialog-accept')
    until(lambda:'Draft discarded' in w.text('#notice'), 'import draft did not discard')
    assert 'importApproval' not in w.op('status')

    # Only General is protected. A normal website edit following Discard
    # must not inherit the General authorization required of a staged import.
    w.clock(CLOCK.replace(minute=6))
    until(lambda:'Locked' in w.text('#window-status'), 'General window did not close')
    nav(w, 'Beta')
    fill(w, amount, '38')
    assert w.css('#save').is_enabled()
    config = save(w, 5)
    assert config['rules'][0]['amount']==38
    print('PASS discarding an import permits an ordinary website Save after General closes.', flush=True)

    # Restoring a saved version is also a replacement of the imported draft.
    w.clock(CLOCK.replace(minute=10))
    until(lambda:'Editing open' in w.text('#window-status'), 'General window did not reopen')
    source = json.loads(w.op('export', includePasswords=True))
    source['config']['rules'][0]['amount'] = 60
    preview(w, json.dumps(source))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'second website-only import not staged')
    nav(w, 'Beta')
    w.button('History')
    version = w.b.find_element(By.XPATH, "//article[.//h3[text()='Version 4']]")
    version.find_element(By.XPATH, ".//button[text()='Restore as draft']").click()
    w.click('#dialog-accept')
    until(lambda:'Version staged as a draft' in w.text('#notice'), 'history restore did not stage')
    assert 'importApproval' not in w.op('status')
    w.clock(CLOCK.replace(hour=11, minute=0))
    until(lambda:'Locked' in w.text('#window-status'), 'General window did not close again')
    config = save(w, 6)
    assert config['rules'][0]['amount']==37
    print('PASS restoring History replaces the approved import, even when its archive is unchanged.', flush=True)


def challenge_cases(w):
    w.settings()

    def apply_classic(**options):
        # Use explicit, synthetic settings-only fixtures; no real profile or credentials.
        raw = json.loads(backup())
        raw.update(options)
        base = w.op('status')['revision']
        candidate = w.op('inspect-import', text=json.dumps(raw))
        w.op('accept-import', candidate=candidate['candidate'])
        w.op('commit', base=base, draft=candidate['config'], importId=candidate['candidate'])
        w.settings()
        if w.text('#settings-access') == 'Lock settings':
            w.click('#settings-access')
        until(lambda: w.text('#settings-access')=='Unlock settings' and w.text('#view-title')=='Settings locked', 'new access challenge not active')

    def prompt(mode, *, image=False, hidden=False, paste=False):
        challenge = w.op('status')['challenge']
        assert challenge['mode']==mode
        w.click('#settings-access')
        until(lambda: w.css('#confirm').is_displayed(), 'unlock dialog did not open')
        field = w.css('#dialog-body input')
        assert field.get_attribute('type') == ('password' if hidden else 'text')
        canceled = w.b.execute_script("return !arguments[0].dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true}))", script_args=[field])
        assert canceled == paste, 'unexpected paste preference'
        canvases = w.b.find_elements(By.CSS_SELECTOR, '#dialog-body canvas')
        assert bool(canvases)==image
        if image:
            assert canvases[0].is_displayed() and challenge['code'] not in w.text('#dialog-body')
            assert w.b.execute_script("const c=arguments[0];return c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===0&&v<128)", script_args=[canvases[0]])
        elif mode=='code':
            assert challenge['code'] in w.text('#dialog-body')
        return challenge, field

    def unlock(field, value):
        field.send_keys(value)
        w.click('#dialog-accept')
        until(lambda: w.text('#settings-access')=='Lock settings' and w.text('#view-title')!='Settings locked', 'active credential did not unlock settings')

    def choose_mode(mode):
        nav(w, 'Protection')
        if not w.css('#protection-access').get_property('open'):
            w.click('#protection-access > summary')
        w.click(f'#settings-access-mode option[value="{mode}"]')

    def review_challenge(label):
        revision = w.op('status')['revision']
        w.click('#save')
        until(lambda: w.css('#confirm').is_displayed(), 'protection review did not open')
        details = w.text('#dialog-body')
        assert f'{label} required' in details and 'This tab will lock when you save' in details
        assert 'Challenge removed' not in details and 'No challenge' not in details
        return revision

    def assert_challenge_saved(revision):
        until(lambda: w.text('#view-title')=='Settings locked' and w.text('#settings-access')=='Unlock settings',
              'saving a changed challenge did not lock settings')
        assert w.op('status')['revision']==revision+1

    def use_native_code():
        choose_mode('code')
        revision = review_challenge('Random access code')
        w.click('#dialog-accept')
        assert_challenge_saved(revision)
        c, field = prompt('code')
        assert len(c['code'])==8
        unlock(field, c['code'])

    def review_advanced_fallback(label):
        choose_mode('none')
        assert label in w.text('#protection-access > summary')
        assert w.css('#settings-access-mode option[value="none"]').get_property('textContent')==label
        assert 'Protection → Advanced access' in w.text('#protection-access fieldset')
        revision = review_challenge(label)
        assert 'Protection → Advanced access' in w.text('#dialog-body')
        return revision

    apply_classic(oa='2', accessCodeImage=True)
    c, field = prompt('code', image=True, paste=True)
    unlock(field, c['code'])
    apply_classic(oa='2', accessCodeImage=False)
    c, field = prompt('code', paste=True)
    unlock(field, c['code'])
    use_native_code()
    revision = review_advanced_fallback('Random access code from Advanced settings')
    assert not w.b.find_elements(By.CSS_SELECTOR, '#dialog-body input')
    w.click('#dialog-accept')
    assert_challenge_saved(revision)
    c, field = prompt('code', paste=True)
    assert len(c['code'])==32
    unlock(field, c['code'])
    print('PASS returning from a Website code to the Advanced code explains and activates the inherited challenge.', flush=True)

    fixture_password = 'disposable-example-credential'
    apply_classic(oa='1', password=fixture_password, hpp=True, prevPastePassword=False)
    _, field = prompt('password', hidden=True)
    unlock(field, fixture_password)
    apply_classic(oa='1', password=fixture_password, hpp=False, prevPastePassword=True)
    _, field = prompt('password', paste=True)
    unlock(field, fixture_password)
    use_native_code()

    revision = review_advanced_fallback('Password from Advanced settings')
    proof = w.css('#dialog-body input')
    assert proof.get_attribute('type')=='password' and proof.get_property('value')==''
    assert fixture_password not in w.text('#dialog-body')
    assert w.b.execute_script("return !arguments[0].dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true}))", script_args=[proof])
    assert not w.css('#dialog-accept').is_enabled()
    proof.send_keys('wrong-password', Keys.ENTER)
    assert w.css('#confirm').is_displayed() and not w.css('#dialog-accept').is_enabled()
    assert 'did not match' in w.text('#dialog-body') and w.op('status')['revision']==revision
    w.click('#confirm [value="cancel"]')
    until(lambda: not w.css('#confirm').is_displayed(), 'cancel did not dismiss the password review')
    assert w.text('#settings-access')=='Lock settings' and w.op('load')['workspace']['config']['protection']['accessMode']=='code'

    assert review_challenge('Password from Advanced settings')==revision
    proof = w.css('#dialog-body input')
    assert proof.get_property('value')==''
    proof.send_keys(fixture_password)
    assert w.css('#dialog-accept').is_enabled()
    proof.send_keys(Keys.ENTER)
    assert_challenge_saved(revision)
    _, field = prompt('password', paste=True)
    unlock(field, fixture_password)
    assert fixture_password not in json.dumps(w.op('load')['workspace']['versions'])
    print('PASS returning from a Website code to the Advanced password requires masked proof before saving or locking.', flush=True)

    replacement = json.loads(backup('Beta', 'beta.example'))
    replacement.update(oa='1', password=fixture_password, hpp=False, prevPastePassword=True)
    revision = w.op('status')['revision']
    preview(w, json.dumps(replacement))
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'replacement not staged')
    nav(w, 'Beta')
    fill(w, '[data-editor-key$="-amount"]', '45')
    w.click('#settings-access')
    until(lambda:w.text('#view-title')=='Settings locked', 'draft did not lock')
    _, field = prompt('password', paste=True)
    unlock(field, fixture_password)
    nav(w, 'Beta')
    assert w.css('[data-editor-key$="-amount"]').get_property('value')=='45'
    assert 'importApproval' not in w.op('status'), 'locking retained an import approval'
    w.click('#save')
    w.button('Review retained import')
    until(lambda:w.text('#dialog-title')=='Review retained import' and w.css('#confirm').is_displayed(), 'unlock did not require import re-review')
    w.click('#dialog-accept')
    until(lambda:'Draft edits retained' in w.text('#notice'), 'retained import not reapproved after unlock')
    config = save(w, revision+1)
    assert config['legacy']['options']['sites1']=='beta.example' and config['rules'][0]['amount']==45
    print('PASS an edited import survives Lock settings, but requires re-review after access is reauthorized.', flush=True)

    salt = b'fixture-salt-123'
    native_password = 'different-disposable-credential'
    digest = hashlib.pbkdf2_hmac('sha256', native_password.encode(), salt, 600000)
    verifier = f'pbkdf2-sha256:600000:{salt.hex()}:{digest.hex()}'
    w.commit(lambda c: c['protection'].update(accessMode='password', accessPassword=verifier))
    until(lambda:w.text('#view-title')=='Settings locked', 'native challenge did not become active')
    _, field = prompt('password', hidden=True)
    unlock(field, native_password)
    revision = review_advanced_fallback('Password from Advanced settings')
    fill(w, '#dialog-body input', native_password)
    assert not w.css('#dialog-accept').is_enabled()
    fill(w, '#dialog-body input', fixture_password)
    w.click('#dialog-accept')
    assert_challenge_saved(revision)
    _, field = prompt('password', paste=True)
    unlock(field, fixture_password)
    print('PASS Classic and native passwords retain their presentation; fallback requires the Classic password, not the native one.', flush=True)


def sync_password_cases(w):
    w.settings()
    original=w.b.current_window_handle
    salt=b'synthetic-source'
    digest=hashlib.pbkdf2_hmac('sha256',b'source password',salt,600000)
    verifier=f'pbkdf2-sha256:600000:{salt.hex()}:{digest.hex()}'
    site=dict(id='reading',name='Reading',patterns=['reading.example'],exceptions=[],basis='focused',
              blockAction='password',blockPassword=verifier)
    rule=dict(id='daily',name='Daily',kind='budget',members=['reading'],schedule=ALL,
              enabled=True,amount=45,period=1440,method='fixed',offset=0,rollover=False)
    w.commit(lambda c:c.update(sites=[site],rules=[rule]))
    w.settings()
    transfers(w)
    w.button('Upload saved settings')
    assert 'Passwords, access codes' in w.text('#dialog-body')
    w.click('#dialog-accept')
    until(lambda:'uploaded' in w.text('#notice'),'protected settings were not uploaded')
    remote=w.api('return api.storage.sync.get(null);')
    assert verifier not in json.dumps(remote)
    redacted=w.op('export')
    w.commit(lambda c:c.update(sites=[],rules=[]))
    w.settings()
    password='#dialog-body input[type="password"]'
    preview(w,redacted)
    assert 'Reading · replacement website password' in w.text('#dialog-body')
    w.css(password).send_keys('file replacement',Keys.ENTER)
    until(lambda:'staged as a draft' in w.text('#notice'),'redacted file was not staged')
    assert not w.op('load')['workspace']['config']['sites']
    w.click('#discard')
    w.click('#dialog-accept')
    until(lambda:'Draft discarded' in w.text('#notice'),'file draft was not discarded')
    transfers(w)
    def review():
        w.button('Review synced settings')
        until(lambda:w.css(password).is_displayed() and not w.css('#dialog-accept').get_property('disabled'),
              'Sync did not offer a replacement')
        assert 'Reading · replacement website password' in w.text('#dialog-body')
        assert w.css(password).get_property('value')==''
    review()
    w.click('#confirm [value=cancel]')
    until(lambda:not w.css('#confirm').is_displayed(),'empty replacement prevented cancel')
    assert not w.op('load')['workspace']['config']['sites']
    review()
    w.css(password).send_keys(Keys.ENTER)
    assert w.css('#confirm').is_displayed(), 'Enter dismissed the comparison without a password'
    w.css(password).send_keys('first replacement',Keys.ENTER)
    until(lambda:'staged as a draft' in w.text('#notice'),'Sync replacement was not staged')
    assert not w.op('load')['workspace']['config']['sites']
    nav(w,'Reading')
    fill(w,'[data-editor-key$="-amount"]','37')
    w.tab(w.root+'website/settings.html')
    w.commit(lambda c:c.update(general={'timerBadge':False}))
    w.b.switch_to_window(original)
    until(lambda:'Another version was saved' in w.text('#draft-caption'),'protected import did not see conflicting save')
    w.b.navigate('about:blank')
    w.settings()
    until(lambda:'Unsaved draft recovered' in w.text('#notice'),'edited import was not retained')
    w.click('#save')
    w.button('Keep draft for latest version')
    until(lambda:w.css(password).is_displayed(),'rebase stripped the verifier without offering a replacement')
    assert w.css(password).get_property('value')==''
    fill(w,password,'local replacement')
    w.click('#dialog-accept')
    until(lambda:w.text('#dialog-title')=='Review retained import' and w.css('#confirm').is_displayed(),
          'protected import could not be reviewed after reopening')
    w.click('#dialog-accept')
    until(lambda:'Draft edits retained' in w.text('#notice'),'recovered protected import was not staged')
    config=save(w,4)
    assert config['rules'][0]['amount']==37
    actual=config['sites'][0]['blockPassword']
    _,iterations,salt,digest=actual.split(':')
    assert hashlib.pbkdf2_hmac('sha256',b'local replacement',bytes.fromhex(salt),int(iterations)).hex()==digest
    assert actual not in json.dumps(w.op('load')['workspace']['versions'])
    assert remote==w.api('return api.storage.sync.get(null);')
    print('PASS Sync omits credentials; cancel, replacement and edited-import recovery after a concurrent save keep the new password local.',flush=True)


def confirm_imported_password(w, password):
    until(lambda:w.css('#confirm').is_displayed(), 'imported password confirmation did not open')
    assert 'Confirm imported access password' in w.text('#dialog-body')
    assert not w.css('#dialog-accept').is_enabled()
    w.css('#dialog-body input[type=password]').send_keys(password)
    w.click('#dialog-accept')


def transfer_cases(w):
    w.settings()
    raw = json.loads(backup())
    raw.update(numSets='2', setName2='Read first', sites2='alpha.example', times2='0000-2400',
               blockURL2='delayed.html?$S&$U', delayFirst2=True, delayFirstMode2='0', delaySecs2='30', activeBlock2=True)
    plan = w.op('inspect-import', text=json.dumps(raw))
    w.op('accept-import', candidate=plan['candidate'])
    w.op('commit', base=0, draft=plan['config'], importId=plan['candidate'])
    config = w.settings()['workspace']['config']
    delay = next(r for r in config['rules'] if r.get('legacyEntry'))
    budget = next(r for r in config['rules'] if r['kind']=='budget')
    editor = w.b.current_window_handle
    nav(w, 'Alpha')
    fill(w, f'[data-editor-key="{budget["id"]}-amount"]', '50')
    w.click(f'[data-editor-key="{delay["id"]}-options"]')
    w.click(f'[data-editor-detail="{delay["id"]}-manage"] > summary')
    w.button('Duplicate restriction')
    config = save(w, 2)
    copy = next(r for r in config['rules'] if r['name']=='Read first (copy)')
    assert copy['seconds']==30 and 'legacySet' not in copy and 'legacyEntry' not in copy
    assert copy['timer']['id']!=delay['timer']['id']
    print('PASS Duplicate → Save produces an independent native delay and keeps the Classic original.', flush=True)

    classic = w.tab(w.root+'options.html')
    until(lambda:w.css('#setName1').get_property('value')==raw['setName1'] and w.css('#setName1').is_displayed(), 'Classic settings did not load the saved set')
    fill(w, '#setName1', 'unsaved Classic name')
    # Commit the input's blur before clicking the tab strip: the first tab
    # changes width when it takes the new name.
    w.css('#setName1').send_keys(Keys.TAB)
    until(lambda:w.text('#blockSetName1')=='unsaved Classic name', 'Classic tab title did not settle')
    w.click('#tabGeneral a')
    until(lambda:w.css('#exportOptionsSync').is_displayed(), 'Classic General did not show Sync controls')
    assert not w.b.find_elements(By.CSS_SELECTOR, '#syncStorage, #autoExportSync')
    assert 'Saving changes updates this profile only' in w.text('#syncOpts2')

    def open_sync(button, title):
        handles = set(w.b.window_handles)
        w.click(button)
        handle = until(lambda:next(iter(set(w.b.window_handles)-handles),None), 'Sync did not open website settings')
        w.b.switch_to_window(handle)
        until(lambda:w.css('#confirm').is_displayed() and w.text('#dialog-title')==title, 'Sync review did not open')

    open_sync('#exportOptionsSync', 'Upload saved settings to browser sync?')
    w.click('#dialog-accept')
    until(lambda:'uploaded' in w.text('#notice'), 'saved settings were not uploaded')
    w.b.switch_to_window(editor)

    def edit(config):
        next(r for r in config['rules'] if r['id']==budget['id'])['amount']=55
        config['rules']=[r for r in config['rules'] if r['id']!=copy['id']]
    w.commit(edit)
    w.b.switch_to_window(classic)
    open_sync('#importOptionsSync', 'Review synced settings')
    assert copy['name'] in w.text('#dialog-body')
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'Sync import not staged')
    assert w.op('load')['workspace']['revision']==3
    restored = save(w, 4)
    assert next(r for r in restored['rules'] if r['id']==budget['id'])['amount']==50
    assert next(r for r in restored['rules'] if r['id']==copy['id'])==copy
    w.b.switch_to_window(classic)
    assert w.css('#setName1').get_property('value')=='unsaved Classic name'
    print('PASS Classic Sync reviews and restores native rules and website-edited allowances without overwriting the Classic draft.', flush=True)

    flat = dict(numSets='1', sites1='old-sync.example', setName1='Recovered Classic list', limitMins1='10', limitPeriod1='3600', sitesURL1='data:text/plain,fetched.example',
                sites2='removed.example', timedata1=[0, 999], unrelated='keep')
    w.api('await api.storage.sync.set(JSON.parse(args[0]));', json.dumps(flat))
    open_sync('#importOptionsSync', 'Review synced settings')
    assert 'Source: website settings backup.' in w.text('#dialog-body')
    w.click('#confirm [value=cancel]')
    until(lambda:not w.css('#confirm').is_displayed(), 'website Sync comparison did not close')
    # The background successfully inspected Classic, but this editor never
    # presented that result (as when the draft changes during a read).
    unseen=w.op('sync-read',source='classic')
    w.op('cancel-import',candidate=unseen['candidate'])
    w.button('Upload saved settings')
    w.click('#dialog-accept')
    until(lambda:'Review both website and Classic settings' in w.text('#notice'), 'unreviewed Classic backup was not protected')
    # Supersede this candidate just as its comparison opens, before the
    # presentation acknowledgement reaches the actual background service.
    w.api('document.getElementById("confirm").addEventListener("beforetoggle",()=>api.runtime.sendMessage({type:"website-settings",op:"inspect-import",text:args[0]}),{once:true});', backup())
    w.button('Review Classic synced settings')
    until(lambda:'comparison is no longer current' in w.text('#notice') and not w.css('#confirm').is_displayed(),
          'rejected Sync comparison still offered a dead Use as draft button')
    assert w.op('load')['workspace']['revision']==4
    w.button('Review Classic synced settings')
    until(lambda:w.css('#confirm').is_displayed() and w.text('#dialog-title')=='Review Classic synced settings', 'Classic comparison did not open separately')
    assert 'Source: Classic Sync backup.' in w.text('#dialog-body')
    assert 'Recovered Classic list' in w.text('#dialog-body')
    w.click('#confirm [value=cancel]')
    until(lambda:not w.css('#confirm').is_displayed(), 'Classic Sync comparison did not close')
    w.button('Upload saved settings')
    w.click('#dialog-accept')
    until(lambda:'uploaded' in w.text('#notice'), 'upload after both comparisons failed')
    assert w.api('return api.storage.sync.get(Object.keys(JSON.parse(args[0])));',json.dumps(flat))==flat
    print('PASS mixed Sync exposes both comparisons and keeps the Classic settings and counters after website upload.', flush=True)

    w.api('const all=await api.storage.sync.get(); await api.storage.sync.remove(Object.keys(all).filter(k=>k==="websiteSyncV1" || k.startsWith("websiteSyncPart")));')
    w.b.switch_to_window(classic)
    open_sync('#importOptionsSync', 'Review synced settings')
    assert 'Recovered Classic list' in w.text('#dialog-body')
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'Old Classic backup was not staged for review')
    assert w.op('load')['workspace']['revision']==4
    recovered = save(w, 5)
    assert recovered['legacy']['options']['sites1']=='old-sync.example'
    assert 'sites2' not in recovered['legacy']['options']
    print('PASS installed Classic opens a pre-redesign flat Sync backup and applies it only after Save.', flush=True)

    # A hosted option survives Classic's form reload; a refresh is one-shot.
    # Use a deterministic Firefox fetch, not an external service.
    w.b.navigate(w.root+'options.html')
    until(lambda:w.css('#setName1').is_displayed() and w.css('#setName1').get_property('value')==flat['setName1'], 'Classic did not open the recovered set')
    def open_hosted_options():
        if w.css('#fullOpts1').is_displayed():
            w.click('#fullOpts1')
        if not w.css('#refreshHosted1').is_displayed():
            w.click('#showAdvOpts1')
        until(lambda:w.css('#refreshHosted1').is_displayed(), 'Classic advanced options did not open')
    open_hosted_options()
    w.click('#refreshHosted1');w.click('#saveOptions')
    until(lambda:w.op('classic-read')['options']['sites1']=='fetched.example', 'explicit refresh skipped the unchanged URL')
    until(lambda:w.css('#sites1').is_displayed() and w.css('#sites1').get_property('value')=='fetched.example', 'Classic did not reload the refreshed list')
    open_hosted_options()
    until(lambda:w.css('#refreshHosted1').is_displayed() and not w.css('#refreshHosted1').get_property('checked'), 'refresh choice did not reset')
    print('PASS Classic refresh button fetched an unchanged source and reset without becoming automatic.', flush=True)

    raw_password = r'literal\ncredential'
    w.api('await api.storage.sync.set({oa:"1",password:args[0]});', raw_password)
    w.settings()
    transfers(w)
    w.button('Review Classic synced settings')
    until(lambda:w.css('#confirm').is_displayed() and w.text('#dialog-title')=='Review Classic synced settings', 'password backup review did not open')
    w.click('#dialog-accept')
    until(lambda:'staged as a draft' in w.text('#notice'), 'password backup was not staged')
    w.click('#save')
    confirm_imported_password(w, raw_password)
    until(lambda:'Saved version' in w.text('#notice') or w.text('#view-title')=='Settings locked', 'password backup was not committed')
    if w.text('#settings-access')=='Lock settings':
        w.click('#settings-access')
    until(lambda:w.text('#view-title')=='Settings locked', 'restored password did not lock the editor')
    w.click('#settings-access')
    until(lambda:w.css('#confirm').is_displayed(), 'restored password challenge did not open')
    w.css('#dialog-body input').send_keys(raw_password)
    w.click('#dialog-accept')
    until(lambda:w.text('#settings-access')=='Lock settings' and w.text('#view-title')!='Settings locked', 'literal backslash-n did not unlock the restored settings')
    assert w.op('load')['workspace']['config']['legacy']['options']['password']==raw_password
    print('PASS installed Classic Sync restore preserves a literal backslash-n password in the single-line unlock input.', flush=True)


def classic_password_files(w, folder):
    w.settings()
    editor = w.b.current_window_handle
    w.tab(w.root+'options.html')
    until(lambda:w.css('#setName1').is_displayed(), 'Classic settings did not load')
    w.click('#tabGeneral a')
    if w.css('#fullOptsGen').is_displayed():
        w.click('#fullOptsGen')
    w.css('#optionsAccess option[value="1"]').click()
    w.click('#exportPasswords')
    files = []
    for suffix, button in [('txt', '#exportOptions'), ('json', '#exportOptionsJSON')]:
        password = suffix + r'\ncredential'
        fill(w, '#accessPassword', password)
        w.click(button)
        file = until(lambda:next((f for f in folder.glob('*.'+suffix) if f.stat().st_size),None),
                     'Classic did not download its '+suffix+' export')
        files.append((file,password))
        w.click('.ui-dialog[aria-describedby="alertExportSuccess"] .ui-dialog-buttonpane button')

    w.b.switch_to_window(editor)
    for file, password in files:
        transfers(w)
        w.css('.settings-transfer input[type=file]').send_keys(str(file))
        w.button('Review import')
        until(lambda:w.text('#dialog-title')=='Review imported settings', 'file import review did not open')
        w.click('#dialog-accept')
        until(lambda:'staged as a draft' in w.text('#notice'), 'file was not staged')
        w.click('#save')
        confirm_imported_password(w, password)
        until(lambda:'Saved version' in w.text('#notice') or w.text('#view-title')=='Settings locked', 'file was not saved')
        if w.text('#settings-access')=='Lock settings':
            w.click('#settings-access')
        until(lambda:w.text('#view-title')=='Settings locked', 'restored file did not lock settings')
        w.click('#settings-access')
        until(lambda:w.css('#confirm').is_displayed(), 'unlock prompt did not open')
        w.css('#dialog-body input').send_keys(password)
        w.click('#dialog-accept')
        until(lambda:w.text('#settings-access')=='Lock settings', 'exported password could not unlock '+file.suffix+' import')
        assert w.op('load')['workspace']['config']['legacy']['options']['password']==password
        print('PASS Classic '+file.suffix+' export → website file import → save → unlock with literal backslash-n.', flush=True)


def recovery_cases(w, xpi):
    w.settings()
    raw = dict(numSets='1', oa='0', setName1='Classic schedule', sites1='classic.example',
               times1='1200-1230', days1=127, prevOpts1=True, prevGenOpts1=True, activeBlock1=True)
    candidate = w.op('inspect-import', text=json.dumps(raw))
    w.op('accept-import', candidate=candidate['candidate'])
    w.op('commit', base=0, draft=candidate['config'], importId=candidate['candidate'])
    # Seed the on-disk representation that the old validator accepted in
    # this disposable profile: the only native window is inside a scheduled
    # Classic General lock. Keep its actual usage record/revision intact.
    protected = dict(enabled=True, surfaces=['sites','groups','general','protection','about:addons'],
                     windows=[{'days':list(range(7)), 'start':'12:00', 'end':'12:30'}])
    assert w.api('''
        const {websiteSettingsV1: record}=await api.storage.local.get('websiteSettingsV1');
        const protection=JSON.parse(args[0]);
        record.workspace.config.protection=protection;
        record.workspace.versions.at(-1).config.protection=protection;
        await api.storage.local.set({websiteSettingsV1:record});
        return record.workspace.revision;
    ''', json.dumps(protected))==1
    w.b.navigate('about:blank')
    replacement = xpi.with_name('recovery-reload.xpi')
    replacement.write_bytes(xpi.read_bytes())
    w.install(replacement)
    restored = w.settings()
    assert restored['workspace']['config']['protection']==protected
    assert restored['protectionRecovery']
    assert 'Locked' in w.text('#window-status')
    add_controls = w.b.find_elements(By.CSS_SELECTOR, '#sidebar .addlink')
    assert len(add_controls) == 2 and all(not control.is_enabled() for control in add_controls)

    # Native enforcement is running, not just the editor, after replacement.
    before = {tab['id'] for tab in w.physical()}
    handle = w.tab('about:blank')
    w.edit()
    created = next(tab['id'] for tab in w.physical() if tab['id'] not in before)
    w.b.switch_to_window(handle)
    try: w.b.navigate('about:addons')
    except Exception: pass  # Firefox may redirect or close the tab during navigation
    w.edit()
    w.wait_gate(created, True)

    nav(w, 'Protection')
    assert 'Save Protection separately.' in w.text('#content')
    assert 'cannot be added during recovery' in w.text('#protection-help')
    until(lambda: 'Classic General' in w.text('#content .ed-root > .field-error'), 'Protection did not display the installed Classic schedule')
    assert not w.css('#protection-add-window').get_property('disabled')
    assert w.css('#protection-access fieldset').get_property('disabled')
    w.reach(CLOCK.replace(hour=12, minute=5))
    until(lambda: w.css('#protection-add-window').get_property('disabled'), 'Classic General lock did not lock the repair editor')
    w.reach(CLOCK.replace(hour=12, minute=30))
    until(lambda: not w.css('#protection-add-window').get_property('disabled'), 'Repair editor did not reopen outside Classic lock')

    w.click('#protection-add-window')
    assert not w.css('#save').get_property('disabled')
    w.click('#save')
    until(lambda: w.css('#confirm').is_displayed(), 'repair review did not open')
    w.click('#dialog-accept')
    until(lambda: 'Saved version 2' in w.text('#notice'), 'reachable editing windows did not save')
    repaired = w.op('load')
    assert not repaired.get('protectionRecovery')
    saved_protection = repaired['workspace']['config']['protection']
    assert saved_protection['enabled'] and saved_protection['surfaces']==protected['surfaces']
    assert {'days':list(range(7)), 'start':'12:30', 'end':'13:00'} in saved_protection['windows']
    w.reach(CLOCK.replace(hour=13, minute=0))
    until(lambda: w.css('#protection-add-window').get_property('disabled'), 'ordinary native lock did not resume after recovery')
    print('PASS previously accepted unreachable editing windows keep enforcement running and permit a reviewed repair only outside the Classic General lock.', flush=True)

    # The administrator lifts the archived General lock. Leave only the
    # window the archived policy considered unreachable.
    managed_build = xpi.with_name('managed-reload.xpi')
    package(managed_build, managed={'prevGenOpts1':False})
    w.b.navigate('about:blank')
    w.install(managed_build)
    w.settings()
    w.reach(CLOCK.replace(hour=12, minute=5))
    nav(w, 'Protection')
    until(lambda: not w.css('#protection-add-window').get_property('disabled'), 'effective policy did not unlock Protection')
    w.click('[aria-label="Remove editing time 2"]')
    assert not w.text('#content .ed-root > .field-error')
    w.click('#save')
    until(lambda: w.css('#confirm').is_displayed(), 'editor rejected a window the managed policy permits')
    w.click('#dialog-accept')
    until(lambda:'Saved version 3' in w.text('#notice'), 'window allowed by managed policy did not save')
    final = w.op('load')['workspace']['config']
    assert final['protection']==protected and final['legacy']['options']['prevGenOpts1']
    print('PASS Protection displays and saves an editing window permitted by managed policy without modifying the archived lock.', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--firefox', required=True)
    parser.add_argument('--screenshots', type=Path)
    cases = {'editor': editor_cases, 'import-drafts': import_draft_cases, 'classic-after-import': classic_after_website_import, 'challenge': challenge_cases, 'transfer': transfer_cases, 'recovery': recovery_cases, 'password-files': classic_password_files, 'advanced-preview': advanced_preview, 'history-preview': history_preview, 'history-password': history_password}
    cases['sync-password']=sync_password_cases
    cases['deleted-advanced']=deleted_advanced
    cases['creation-windows']=creation_windows
    cases['locked-additions']=locked_additions
    cases['locked-enable']=locked_enable
    cases['locked-timers']=locked_timers
    cases['editing-times']=editing_times
    parser.add_argument('--case', choices=[*cases, 'both', 'all'], default='all')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        xpi = Path(temp)/'website.xpi'
        package(xpi)
        for case in (cases if args.case=='all' else ['editor', 'challenge'] if args.case=='both' else [args.case]):
            downloads = Path(temp)/f'{case}-downloads'
            prefs = {}
            if case in ('password-files', 'deleted-advanced'):
                downloads.mkdir()
                prefs = {'browser.download.folderList':2, 'browser.download.dir':str(downloads), 'browser.download.useDownloadDir':True,
                         'browser.download.alwaysOpenPanel':False, 'browser.helperApps.neverAsk.saveToDisk':'application/json,text/plain'}
            browser = Marionette(bin=args.firefox, port=0, headless=True, app_args=['--remote-allow-system-access'], prefs=prefs, gecko_log='-')
            try:
                browser.start_session()
                browser.set_window_rect(width=1280,height=960)
                w = Walk(browser, args.screenshots)
                w.install(xpi)
                if case=='recovery':
                    cases[case](w, xpi)
                elif case in ('password-files', 'deleted-advanced'):
                    cases[case](w, downloads)
                else:
                    cases[case](w)
            finally:
                browser.cleanup()


if __name__=='__main__':
    main()
