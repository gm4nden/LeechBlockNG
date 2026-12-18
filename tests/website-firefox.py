"""GM4-57 installed-extension acceptance. Never uses an existing Firefox profile.

Requires marionette_driver, Firefox, restored jquery-ui assets and the pre-redesign
commit. The disposable build adds a test clock and optionally supplies an
administrator policy. Real Firefox emits tab, media, navigation and focus events.
"""
import argparse
import base64
import io
import json
import socket
import subprocess
import tempfile
import time
import wave
import zipfile
from contextlib import ExitStack
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from urllib.parse import quote, unquote, urlsplit

from marionette_driver import By
from marionette_driver.addons import Addons
from marionette_driver.keys import Keys
from marionette_driver.marionette import Marionette

ROOT = Path(__file__).resolve().parents[1]
CLOCK = datetime(2026, 12, 7, 10, 5)
GECKO_ID = '{812249fc-1116-4407-9aae-02ac7dcb2946}'
ALL = [{'days': list(range(7)), 'start': '00:00', 'end': '24:00'}]

def millis(dt):
    return round(dt.timestamp() * 1000)


def package(destination, revision=None, *, managed=None):
    sources = {}
    if revision:
        data = subprocess.check_output(['git', 'archive', '--format=zip', revision], cwd=ROOT)
        with zipfile.ZipFile(io.BytesIO(data)) as base:
            sources.update({n: base.read(n) for n in base.namelist() if not n.endswith('/')})
    else:
        for file in ROOT.rglob('*'):
            name = file.relative_to(ROOT)
            if any(p.startswith('.') for p in name.parts) or name.parts[0] in ('tests','dist','node_modules') or 'screenshots' in name.parts:
                continue
            if file.is_file() and file.suffix.lower() in {'.js','.mjs','.json','.html','.css','.png','.gif','.jpg','.svg','.woff','.woff2','.txt'}:
                sources[name.as_posix()] = file.read_bytes()
    for file in (ROOT/'jquery-ui').rglob('*'):
        if file.is_file(): sources[file.relative_to(ROOT).as_posix()] = file.read_bytes()
    assert 'jquery-ui/external/jquery/jquery.js' in sources, 'Restore jquery-ui as documented in README first'
    manifest = json.loads(sources['manifest.json']); assert manifest['browser_specific_settings']['gecko']['id'] == GECKO_ID
    if revision: assert manifest['options_ui']['page'].endswith('options.html'), 'Expected pre-redesign baseline'
    manifest['background']['scripts'].insert(0,'disposable-clock.js')
    sources['manifest.json'] = json.dumps(manifest).encode()
    sources['disposable-clock.js'] = ('''let disposableNow=%d,disposableElapsed=0;
Date.now=()=>disposableNow;
performance.now=()=>disposableElapsed;
function setDisposableClock(time) {
  disposableElapsed+=Math.max(0,time-disposableNow);disposableNow=time;return disposableNow;
}
browser.runtime.onMessage.addListener((msg,sender)=>{
  if(sender.id!==browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL(''))) return;
  if(msg.type==='disposable-counting') return websiteService().then(({live})=>live.snapshot()[msg.site]?.qualifying);
  if(msg.type==='disposable-clock') return Promise.resolve(setDisposableClock(msg.time));
  if(msg.type==='disposable-active-clock') return websiteService().then(async ({live})=>{
    // Sample in normal heartbeat-sized steps so usage is not treated as sleep.
    while(disposableNow<msg.time) {
      setDisposableClock(Math.min(msg.time,disposableNow+5000));
      await live.flush();
    }
    return disposableNow;
  });
});''' % millis(CLOCK)).encode()
    if managed is not None:
        sources['disposable-clock.js'] += ('\nbrowser.storage.managed.get=async()=>(' + json.dumps(managed) + ');\n').encode()
    with zipfile.ZipFile(destination,'w',zipfile.ZIP_DEFLATED) as xpi:
        for name,data in sources.items(): xpi.writestr(name,data)


def player_track(half_cycle=8):
    track=io.BytesIO()
    with wave.open(track,'wb') as wav:
        wav.setparams((1,1,8000,0,'NONE','not compressed'))
        wav.writeframes((bytes([132])*half_cycle+bytes([124])*half_cycle)*(240000//half_cycle))
    return track.getvalue()


def player_page(src):
    return (b'<!doctype html><title>Local player</title><video id="sample" preload="none" controls src="'
            +src+b'"></video><button id="play" onclick="sample.play()">Play sample</button>')


class Media(BaseHTTPRequestHandler):
    track=player_track()
    page=player_page(b'data:audio/wav;base64,'+base64.b64encode(track))
    playlist={
        '/resume-route/track.wav?token=private-track-one':track,
        '/resume-route/track.wav?token=private-track-two':player_track(10),
    }
    reader_delays={}
    navigation_requests=[]
    resume_delays={}
    def do_GET(self):
        delay=self.resume_delays.get(self.path)
        if self.path=='/resume-route/direct.mp3':
            # Silent 128 kb/s mono MPEG-1 frames. Let Firefox create its own
            # standalone player before there is enough data for metadata.
            data=(bytes.fromhex('fffb90c0')+bytes(413))*700
            self.send_response(200);self.send_header('Content-Type','audio/mpeg')
            self.send_header('Content-Length',str(len(data)));self.end_headers()
            self.wfile.write(data[:640])
            if delay:
                requested,metadata,finish=delay
                requested.set();metadata.wait(20)
            self.wfile.write(data[640:32768])
            if delay:finish.wait(20)
            self.wfile.write(data[32768:])
            return
        if delay or self.path in self.playlist:
            if delay:
                requested,release=delay
                requested.set();release.wait(20)
            track=self.playlist.get(self.path,self.track)
            start,_,end=self.headers.get('Range','').removeprefix('bytes=').partition('-')
            offset=int(start) if start else 0
            stop=min(len(track),int(end)+1) if end else len(track)
            try:
                self.send_response(206 if start else 200)
                self.send_header('Content-Type','audio/wav')
                self.send_header('Accept-Ranges','bytes')
                if start:self.send_header('Content-Range',f'bytes {offset}-{stop-1}/{len(track)}')
                self.send_header('Content-Length',str(stop-offset));self.end_headers()
                self.wfile.write(memoryview(track)[offset:stop])
            except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):
                pass  # Replacing the source cancels this browser request.
            return
        if self.path.startswith('/navigation/'):
            self.navigation_requests.append(self.path)
            if self.path in ('/navigation/redirect','/navigation/cross'):
                landing='/navigation/landing' if self.path.endswith('/redirect') else f'http://localhost:{self.server.server_port}/navigation/landing'
                self.send_response(302);self.send_header('Location',landing);self.end_headers();return
            if self.path=='/navigation/empty':
                self.send_response(204);self.end_headers();return
            if delay:=self.reader_delays.get(self.path):
                requested,release=delay
                requested.set();release.wait(30)
        if self.path in ('/navigation/player','/navigation/capped'):
            data=b'<!doctype html><title>Embedded player</title><style>iframe{width:460px;height:240px}</style>'
            if self.path=='/navigation/player':
                data+=b'<iframe id="decoy" src="/navigation/embedded"></iframe>'
            data+=b'<iframe id="player" src="/navigation/embedded"></iframe>'
        elif self.path in ('/navigation/capped-cross','/navigation/allowed-cross'):
            src=f'http://localhost:{self.server.server_port}/navigation/embedded'
            data=f'<!doctype html><title>Third-party player</title><iframe id="player" src="{src}" width="460" height="240"></iframe>'.encode()
        elif self.path=='/navigation/lb-custom':
            data=b'<!doctype html><title>Local break</title><span id="lbBlockedSet">Break</span><span id="lbBlockedURL"></span>'
        elif self.path in ('/resume-route/playlist-changed','/resume-route/playlist-same'):
            first,second=self.playlist
            changed=self.path.endswith('changed')
            data=player_page((first if changed else second).encode())
            if changed:data+=f'<video id="neighbor" preload="none" src="{second}"></video>'.encode()
        elif self.path=='/timer-header':
            data=b'<!doctype html><title>Countdown layout</title><style>body{margin:0;background:#90a09e}header{height:56px;background:#0f0f0f}#loading{height:2px;background:#f03}</style><header><div id="loading"></div></header>'
        elif self.path=='/review-reader':
            data=b'<!doctype html><title>Local article</title><article><h1>Local article</h1>'+b'<p>A local article for the Firefox reading view. Each paragraph has enough text to be read in the simplified view.</p>'*12+b'</article>'
        elif self.path.startswith('/review-wait/'):
            delay=self.reader_delays.get(self.path)
            if delay:
                requested,release=delay
                requested.set();release.wait(45)
            title='Different subject' if self.path.endswith('nonmatch') else 'Waitmarker article'
            data=f'<!doctype html><title>{title}</title><article><h1>{title}</h1>'.encode()+b'<p>A local article for this reading test. Each paragraph has enough text to be read in the simplified view.</p>'*12+b'</article>'
        else:data=self.page
        try:
            self.send_response(200); self.send_header('Content-Type','text/html'); self.send_header('Content-Length',str(len(data))); self.end_headers(); self.wfile.write(data)
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):
            if self.path!='/navigation/break': raise  # The test cancels this request before it gets a response.
    def log_message(self,*_): pass


def until(fn, message, timeout=12):
    deadline=time.monotonic()+timeout; observed=None
    while time.monotonic()<deadline:
        try:
            observed=fn()
            if observed: return observed
        except Exception as error: observed=repr(error)
        time.sleep(.08)
    raise AssertionError(f'{message}; last observation: {observed!r}')


class Walk:
    def __init__(self, browser, shots): self.b=browser; self.shots=shots
    def install(self, xpi):
        assert Addons(self.b).install(str(xpi),temp=True)==GECKO_ID
        with self.b.using_context('chrome'):
            self.root=self.b.execute_script('return WebExtensionPolicy.getByID(arguments[0]).getURL("")',script_args=[GECKO_ID])
    def css(self,s): return self.b.find_element(By.CSS_SELECTOR,s)
    def text(self,s): return self.css(s).text
    def click(self,s): self.css(s).click()
    def button(self,text): self.b.find_element(By.XPATH,f'//button[normalize-space(text())="{text}"]').click()
    def api(self,script,*args):
        # Run against the actual extension page principal, not background globals.
        result=self.b.execute_async_script('const args=arguments,done=args[args.length-1];const api=window.wrappedJSObject.browser;Promise.resolve().then(async()=>{'+script+'}).then(v=>done({value:JSON.stringify(v)}),e=>done({error:e.message || String(e)}));',script_args=list(args))
        if 'error' in result: raise ValueError(result['error'])
        return json.loads(result['value']) if result.get('value') else None
    def send(self,payload): return self.api('return api.runtime.sendMessage(JSON.parse(args[0]));',json.dumps(payload))
    def statistics(self):
        before=self.b.current_window_handle
        self.tab(self.root+'stats.html')
        try: return self.op('statistics')
        finally:
            self.b.close()
            self.b.switch_to_window(before)
    def op(self,op,**kw): return self.send({'type':'website-settings','op':op,**kw})
    def clock(self,dt): assert self.send({'type':'disposable-clock','time':millis(dt)})==millis(dt)
    def settings(self):
        self.b.navigate(self.root+'website/settings.html');self.editor=self.b.current_window_handle
        until(lambda:self.text('#window-status') not in ('Loading…',''), 'real editor did not initialize')
        return self.op('load')
    def tab(self,url):
        handle=self.b.open(type='tab')['handle'];self.b.switch_to_window(handle);self.b.navigate(url);return handle
    def shot(self,name):
        if self.shots:
            self.shots.mkdir(parents=True,exist_ok=True);(self.shots/(name+'.png')).write_bytes(self.b.screenshot(format='binary',full=False))
    def commit(self,mutate):
        data=self.op('load')['workspace'];config=data['config'];mutate(config)
        return self.op('commit',base=data['revision'],draft=config)
    def edit(self):self.b.switch_to_window(self.editor)
    def physical(self):return self.api('return (await api.tabs.query({})).map(({id,url,active,audible})=>({id,url,active,audible}));')
    def reach(self,dt):
        self.clock(dt);until(lambda:self.op('load')['checkpoint']['time']>=millis(dt),'heartbeat did not reach the fixture clock')
    def wait_gate(self,id,expected):
        def checked():
            t=next((t for t in self.physical() if t['id']==id),None)
            return (not t or t['url'].startswith(self.root+'website/gate.html#')) if expected else t and t['url'].startswith('about:')
        until(checked,f'tab {id}: expected protected={expected}')


def resume_route(w,port):
    w.settings()
    base=f'http://127.0.0.1:{port}/resume-route/'
    handoff='''
      const tab=(await api.tabs.query({})).find(tab=>tab.url===args[0]);
      return api.tabs.sendMessage(tab.id,{type:'website-resume-media',url:tab.url,
        media:[{kind:'video',index:0,seconds:13,playing:args[1],...(args[2] ? {sourceKey:args[2]} : {})}]},{frameId:0});
    '''
    button='.leechblock-resume-media'
    def accept(url,handle,playing,source_key=None):
        w.edit()
        assert w.api(handoff,url,playing,source_key)=={'accepted':True}
        w.b.switch_to_window(handle)
    def script(source,*args):
        return w.b.execute_script("const sample=document.getElementById('sample');"+source,script_args=list(args))
    def metadata():
        until(lambda:script('return document.body.dataset.metadataSeen;'),'the local player did not load metadata')
    def paused_position():
        return script('return [sample.paused,sample.currentTime];')

    for change in ('route','source'):
        url=base+change
        handle=w.tab(url)
        path='/resume-route/wait-'+change
        requested,release=Event(),Event()
        Media.resume_delays[path]=(requested,release)
        try:
            script('''
              sample.dataset.nextSource=sample.src;
              sample.src=arguments[0];
              sample.addEventListener('loadedmetadata',()=>document.body.dataset.metadataSeen='yes',{once:true});
            ''',path)
            accept(url,handle,playing=change=='source')
            assert requested.wait(8),'handoff did not trigger the deferred metadata request'
            if change=='route':
                # The same element and source can survive a route change.
                script("history.pushState({},'',arguments[0]);",base+'next')
                release.set()
            else:
                until(lambda:w.css(button).is_displayed(),'blocked autoplay did not offer a retry')
                script('''
                  const oldResume=document.querySelector(arguments[0]);
                  document.querySelector('#play').onclick=()=>oldResume.click();
                  sample.src=sample.dataset.nextSource;
                ''',button)
            metadata()
            assert paused_position()==[True,0],change
            assert not w.b.find_elements(By.CSS_SELECTOR,button),change
            if change=='source':
                # Genuine user activation would allow the retained control to
                # play the replacement if its old click handler still worked.
                w.click('#play')
                assert paused_position()==[True,0],change
        finally:
            release.set()
            Media.resume_delays.pop(path)
            w.b.close()
            w.edit()

    first,second=Media.playlist
    for i,scenario in enumerate(('changed','same')):
        path='playlist-'+scenario
        url=base+path
        def cap(c):
            c['sites']=[dict(id=path,name=path,patterns=['127.0.0.1/resume-route/'+path],exceptions=[],basis='audio')]
            c['rules']=[dict(id=path+'-cap',name='Playlist limit',kind='budget',enabled=True,members=[path],
                             schedule=ALL,amount=.1,method='fixed',period=120,offset=0,rollover=False)]
        w.commit(cap)
        handle=w.tab(url)
        if scenario=='changed':
            script('sample.src=arguments[0];',second)
        w.click('#play')
        until(lambda:script('return !sample.paused && sample.readyState>=2;'),'playlist playback did not start')
        script('sample.currentTime=6;')
        until(lambda:script('return !sample.seeking && sample.currentTime>=6;'),'playlist did not reach the saved position')
        w.edit()
        until(lambda:any(t['url']==url and t['audible'] for t in w.physical()),'playlist never became audible')
        start=CLOCK+timedelta(seconds=16*i)
        for seconds in (4,8,12): w.reach(start+timedelta(seconds=seconds))
        w.b.switch_to_window(handle)
        until(lambda:'Playlist limit' in w.text('#bindings'),'playlist did not reach its cap')
        gate=unquote(urlsplit(w.b.get_url()).fragment)
        capture,=json.loads(gate)['media']
        assert capture['playing'] and capture['seconds']>=6,capture
        assert 'private-track' not in gate and 'track.wav' not in gate,gate
        w.edit();w.commit(lambda c:c['rules'][0].update(enabled=False));w.b.switch_to_window(handle)
        expected=first if scenario=='changed' else second
        until(lambda:w.b.get_url()==url and script('return document.readyState==="complete" && sample.getAttribute("src")===arguments[0];',expected),
              'the playlist did not return with its initial track')
        if scenario=='changed':
            # Let tab completion and another enforcement pass deliver the
            # handoff; a rejected match must not even preload the wrong track.
            w.edit();w.reach(start+timedelta(seconds=16));w.b.switch_to_window(handle)
            # The neighboring player happens to use the captured source. It
            # is not the player that the extension paused.
            assert script('return Array.from(document.querySelectorAll("video"),media=>[media.preload,media.paused,media.currentTime]);')==[['none',True,0]]*2
            assert not w.b.find_elements(By.CSS_SELECTOR,button)
        else:
            until(lambda:w.css(button).is_displayed(),'same track did not offer Resume after blocked autoplay')
            until(lambda:script('return sample.paused && Math.abs(sample.currentTime-arguments[0])<.25;',capture['seconds']),
                  'same track did not restore the saved position')
            w.click(button)
            until(lambda:script('return !sample.paused && sample.currentTime > arguments[0]+.2;',capture['seconds']),
                  'same track did not resume from the saved position')
        w.b.close()
        w.edit()
    print('PASS a real playlist cap restores the same HTTP track but does not seek, play or offer Resume on a different track.',flush=True)

    for moved in (False,True):
        url=base+('empty' if moved else 'lazy')
        handle=w.tab(url)
        script('sample.remove();')
        accept(url,handle,playing=moved,source_key=capture['sourceKey'])
        script('''
          if(arguments[0]) history.pushState({},'',arguments[1]);
          const player=document.createElement('video');
          player.id='sample';
          player.preload=arguments[0] ? 'metadata' : 'none';
          const unsupported=document.createElement('source');
          unsupported.src=arguments[2]+'-unsupported';
          unsupported.type='audio/unsupported-local-test';
          const source=document.createElement('source');
          source.src=arguments[2];
          player.append(unsupported,source);
          player.addEventListener('loadedmetadata',()=>document.body.dataset.metadataSeen='yes',{once:true});
          document.body.prepend(player);
        ''',moved,base+'new-player',second)
        metadata()
        if moved:
            assert paused_position()==[True,0]
        else:
            until(lambda:paused_position()==[True,13],'the lazy paused player did not restore')
        assert not w.b.find_elements(By.CSS_SELECTOR,button),moved
        w.b.close()
        w.edit()
    print('PASS obsolete route and source handoffs neither seek nor play the next player; a lazy paused player still restores.',flush=True)

    url=base+'direct.mp3'
    handle=w.tab(url)
    until(lambda:script('const p=document.querySelector("video");return p.seekable.length && p.seekable.end(0)>=7;'),
          'standalone MP3 did not become seekable')
    script('const player=document.querySelector("video");player.pause();player.currentTime=7;')
    until(lambda:script('return document.querySelector("video").currentTime>=6.9;'),'direct MP3 did not seek')
    w.edit()
    saved=w.api('''
      const tab=(await api.tabs.query({})).find(tab=>tab.url===args[0]);
      return api.tabs.sendMessage(tab.id,{type:'website-pause-media',url:tab.url},{frameId:0});
    ''',url)
    entry,=saved['media']
    assert not entry['playing'] and entry['sourceKey']
    w.b.switch_to_window(handle);w.b.close();w.edit()
    path=urlsplit(url).path
    requested,metadata_ready,finish=Media.resume_delays[path]=(Event(),Event(),Event())
    try:
        w.api('await api.tabs.create({url:args[0]});',url)
        assert requested.wait(8)
        handle=next(h for h in w.b.window_handles if h!=w.editor)
        w.b.switch_to_window(handle)
        until(lambda:script('''
          const player=document.querySelector("video");
          return document.readyState!=="loading" && player?.currentSrc===document.URL && !player.readyState;
        '''),'no native player before metadata')
        accept(url,handle,False,entry['sourceKey'])
        metadata_ready.set()
        until(lambda:script('''
          const player=document.querySelector("video");
          return player.readyState>=1 && player.seekable.length && player.seekable.end(0)<13;
        '''),'test did not exercise a partially seekable MP3')
    finally:
        metadata_ready.set();finish.set()
        del Media.resume_delays[path]
    until(lambda:script('''
      const player=document.querySelector("video");
      return player.paused && !player.seeking && Math.abs(player.currentTime-13)<.25;
    '''),'standalone player lost the pending seek')
    print('PASS a standalone MP3 restores the requested position even when the handoff precedes metadata.',flush=True)


def gate_history(w,port):
    w.settings()
    def settings(c):
        c['sites']=[dict(id='reading',name='Reading',patterns=['127.0.0.1'],basis='open',exceptions=[])]
        c['rules']=[dict(id='break',kind='repeat',name='Pause',enabled=True,members=['reading'],interval=1,
                         waitSeconds=5,schedule=ALL,autoStart=False,autoContinue=False,requireFocus=False)]
    w.commit(settings)
    prior=f'http://localhost:{port}/previous'
    target=f'http://127.0.0.1:{port}/review-reader'
    handle=w.tab(prior);w.b.navigate(target);w.edit()
    until(lambda:w.op('load')['liveSites']['reading']['matchedTabCount']==1,'missing article')
    for step in range(5,61,5):w.reach(CLOCK+timedelta(seconds=step))

    def complete(handle,seconds):
        w.b.switch_to_window(handle)
        until(lambda:'Start' in w.text('#primary'),'new visit was given a completed wait')
        w.click('#primary')
        until(lambda:w.css('#clock').is_displayed(),'no countdown')
        w.edit();w.reach(CLOCK+timedelta(seconds=seconds));w.b.switch_to_window(handle)
        until(lambda:w.text('#primary')=='Continue','no manual Continue')

    complete(handle,65)
    gate=w.b.get_url()
    w.b.close();w.edit()
    w.api('''
      const [closed]=await api.sessions.getRecentlyClosed({maxResults:1});
      await api.sessions.restore(closed.tab.sessionId);
    ''')
    until(lambda:len(w.b.window_handles)>1,'no restored tab')
    handle=next(h for h in w.b.window_handles if h!=w.editor)
    w.b.switch_to_window(handle)
    until(lambda:w.b.get_url()==gate,'Undo did not restore the interrupted article')
    complete(handle,70)
    w.click('#primary')
    until(lambda:w.b.get_url()==target,'Continue did not return to the article')
    w.b.go_back()
    until(lambda:w.b.get_url()==prior,'Back replayed the interruption or the same article')
    print('PASS Undo Close Tab does not restore a canceled Continue; Back after a new wait goes to the preceding page.',flush=True)


def navigation(w,port):
    w.settings()
    prefix=w.root+'website/gate.html#'
    base=f'http://127.0.0.1:{port}/navigation/'
    def site(path,**options):
        return dict(id=path,name=path,patterns=['127.0.0.1/navigation/'+path],exceptions=[],basis='open',**options)
    def rule(path,kind,**options):
        return dict(id='rule-'+path,name=path,kind=kind,enabled=True,members=[path],schedule=ALL,**options)
    def background(c):
        audio=site('player',tabScope='background')
        audio['basis']='audio'
        c['sites']=[audio]
        c['rules']=[rule('player','repeat',interval=1,waitSeconds=2,autoStart=False,requireFocus=True,autoContinue=True)]
    def play_embed():
        w.b.switch_to_frame(w.css('#player'))
        w.click('#play')
        w.b.switch_to_frame()
    def embed(script,*args):
        return w.b.execute_script("const media=document.querySelector('#player').contentDocument.querySelector('video');"+script,script_args=list(args))
    w.commit(background)
    player=w.tab(base+'player')
    play_embed();w.edit()
    until(lambda:any(t['url']==base+'player' and t['audible'] and not t['active'] for t in w.physical()),
          'background audio never started')
    for seconds in range(4,61,4): w.reach(CLOCK+timedelta(seconds=seconds))
    until(lambda:any(t['url'].startswith(prefix) for t in w.physical()),'background repeat never interrupted')
    w.b.switch_to_window(player)
    until(lambda:'Start' in w.text('#primary'),'selecting the tab lost its background wait')
    capture=json.loads(unquote(urlsplit(w.b.get_url()).fragment))['media']
    assert len(capture)==1 and capture[0]['frame'][0]['id']=='player' and capture[0]['playing'],capture
    w.click('#primary')
    until(lambda:w.css('#clock').is_displayed(),'focus-required background wait did not start')
    w.shot('background-focused-wait')
    requested,release=Event(),Event()
    Media.navigation_requests.clear()
    Media.reader_delays['/navigation/player']=(requested,release)
    try:
        w.clock(CLOCK+timedelta(seconds=62))
        assert requested.wait(8),'the focused wait did not release the tab'
        w.edit()
        for seconds in (64,66,68): w.reach(CLOCK+timedelta(seconds=seconds))
        assert Media.navigation_requests==['/navigation/player'],Media.navigation_requests
    finally:
        release.set()
        Media.reader_delays.pop('/navigation/player')
    until(lambda:any(t['url']==base+'player' for t in w.physical()),'slow return never committed')
    w.b.switch_to_window(player)
    def resumed_embed():
        if w.b.find_elements(By.CSS_SELECTOR,'.leechblock-resume-media'):
            w.click('.leechblock-resume-media')
        return embed('return !media.paused && arguments[0]-.25 <= media.currentTime && media.currentTime < arguments[0]+3;',capture[0]['seconds'])
    until(resumed_embed,'the return did not restore playback in the same-origin frame')
    assert w.b.execute_script('const v=document.querySelector("#decoy").contentDocument.querySelector("video"); return v.paused && v.currentTime===0;')
    w.edit()
    print('PASS focused background-only wait, one slow return request, and playback restored in the same-origin frame.',flush=True)

    def cap(c,path='capped'):
        audio=site(path,blockAction='redirect',redirectUrl=base+'break')
        audio['basis']='audio'
        c['sites']=[audio]
        c['rules']=[rule(path,'budget',amount=0.1,method='fixed',period=120,offset=0,rollover=False)]
    w.commit(cap)
    capped_handle=w.tab(base+'capped')
    play_embed()
    embed('''media.addEventListener("pause", () => {
      media.play().catch(() => {});
      media.dataset.rapidRestart = String(!media.paused);
    }, {once:true});''')
    w.edit()
    capped=until(lambda:next((t['id'] for t in w.physical() if t['url']==base+'capped' and t['audible']),None),
                 'capped audio never started')
    requested,release=Event(),Event()
    replacing,resume=Event(),Event()
    Media.navigation_requests.clear()
    Media.reader_delays['/navigation/break']=(requested,release)
    Media.reader_delays['/navigation/allowed']=(replacing,resume)
    try:
        for seconds in (72,76): w.reach(CLOCK+timedelta(seconds=seconds))
        assert requested.wait(8),'the allowance did not redirect the playing tab'
        w.b.switch_to_window(capped_handle)
        until(lambda:embed('return media.dataset.rapidRestart === "true" && media.paused;'),
              'the embedded player was not held through a rapid restart')
        w.edit()
        w.reach(CLOCK+timedelta(seconds=80))
        w.api('await api.tabs.update(args[0],{url:args[1]});',capped,base+'allowed')
        assert replacing.wait(8),'the replacement navigation was not started'
        w.b.switch_to_window(capped_handle)
        assert embed('media.play().catch(() => {}); return !media.paused;'), 'the outgoing frame did not attempt replay'
        until(lambda:embed('return media.paused;'),'the outgoing player restarted during the slow replacement')
        w.edit()
        w.reach(CLOCK+timedelta(seconds=84))
        assert Media.navigation_requests==['/navigation/break','/navigation/allowed'],Media.navigation_requests
    finally:
        resume.set();release.set()
        Media.reader_delays.pop('/navigation/break')
        Media.reader_delays.pop('/navigation/allowed')
    until(lambda:any(t['id']==capped and t['url']==base+'allowed' for t in w.physical()),
          'the fallback gate replaced the user navigation')
    w.b.switch_to_window(capped_handle)
    until(lambda:w.css('#sample').get_property('paused'),'the replacement page inherited old playback')
    assert not w.b.find_elements(By.CSS_SELECTOR,'.leechblock-resume-media')
    w.edit()
    print('PASS an embedded capped player stays paused through rapid replay and slow replacement; the new document stays paused.',flush=True)

    cross_base=base.replace('127.0.0.1','localhost')
    def redirects(c):
        routes=[('source','redirect'),('landing','source'),('refused','empty'),('foreign','cross'),('other-origin','foreign')]
        c['sites']=[site(path,blockAction='redirect',redirectUrl=base+dest) for path,dest in routes]
        c['sites'][-1]['patterns']=['localhost/navigation/landing']
        c['rules']=[rule(path,'block') for path,_ in routes]
    w.commit(redirects)
    def gated():
        url=next((t['url'] for t in w.physical() if t['id']==tab),'')
        return url.startswith(prefix) and json.loads(unquote(urlsplit(url).fragment))['url']==expected
    scenarios=[('source',base+'landing','redirect'),('refused',base+'refused','empty'),('foreign',cross_base+'landing','cross')]
    for index,(path,expected,route) in enumerate(scenarios):
        Media.navigation_requests.clear()
        tab=w.api('return (await api.tabs.create({url:args[0],active:false})).id;',base+path)
        try: until(gated,'missing fallback gate for '+path)
        except AssertionError as error:
            raise AssertionError((Media.navigation_requests[:10],w.physical())) from error
        w.reach(CLOCK+timedelta(seconds=88+4*index))
        assert gated() and Media.navigation_requests.count('/navigation/'+route)==1,Media.navigation_requests
    print('PASS same- and cross-site server redirect cycles and a 204 stop at a single Firefox gate.',flush=True)

    # A non-listening bound port produces a real Firefox error document.
    with socket.socket() as unavailable:
        unavailable.bind(('127.0.0.1',0))
        destination=f'http://127.0.0.1:{unavailable.getsockname()[1]}/refused'
        def new_failure(c):
            c['sites'].append(site('unreachable',blockAction='redirect',redirectUrl=destination))
            c['rules'].append(rule('unreachable','block'))
        w.commit(new_failure)
        expected=base+'unreachable'
        tab=w.api('return (await api.tabs.create({url:args[0],active:false})).id;',expected)
        until(gated,'connection refusal did not recover the original page at the gate',timeout=18)
        w.reach(CLOCK+timedelta(seconds=100))
        assert gated()
    print('PASS a refused redirect returns to a stable Firefox gate for the original page.',flush=True)

    w.commit(lambda c:cap(c,'capped-cross'))
    cross_handle=w.tab(base+'capped-cross')
    assert w.b.execute_script('return document.querySelector("#player").contentDocument === null;')
    def in_cross_player(script):
        w.b.switch_to_frame(w.css('#player'))
        try: return w.b.execute_script('const media=document.querySelector("video");'+script)
        finally: w.b.switch_to_frame()
    play_embed()
    in_cross_player('''media.addEventListener("pause", () => {
      media.play().catch(() => {});
      media.dataset.rapidRestart = String(!media.paused);
    }, {once:true});''')
    w.edit()
    cross_tab=until(lambda:next((t['id'] for t in w.physical() if t['url']==base+'capped-cross' and t['audible']),None),
                    'third-party audio never started')
    requested,release=Event(),Event()
    replacing,resume=Event(),Event()
    Media.reader_delays['/navigation/break']=(requested,release)
    Media.reader_delays['/navigation/allowed-cross']=(replacing,resume)
    try:
        for seconds in (104,108): w.reach(CLOCK+timedelta(seconds=seconds))
        assert requested.wait(8),'the capped third-party player did not redirect'
        w.b.switch_to_window(cross_handle)
        until(lambda:in_cross_player('return media.dataset.rapidRestart === "true" && media.paused;'),
              'the third-party player was not held through a rapid restart')
        w.b.execute_script('document.querySelector("#player").src += "?replacement";')
        until(lambda:in_cross_player('return location.search === "?replacement" && !!media;'),
              'the replacement third-party frame did not load')
        w.edit()
        w.api('await api.tabs.update(args[0],{url:args[1]});',cross_tab,base+'allowed-cross')
        assert replacing.wait(8),'the third-party tab did not start its replacement navigation'
        w.b.switch_to_window(cross_handle)
        in_cross_player('''document.querySelector("#play").onclick = () => {
          media.play().catch(() => {});
          media.dataset.attempt = String(!media.paused);
        };''')
        play_embed()
        until(lambda:in_cross_player('return media.dataset.attempt === "true" && media.paused;'),
              'the replacement frame could play in the still-capped outgoing document')
    finally:
        resume.set();release.set()
        Media.reader_delays.pop('/navigation/break')
        Media.reader_delays.pop('/navigation/allowed-cross')
    w.edit()
    until(lambda:any(t['id']==cross_tab and t['url']==base+'allowed-cross' for t in w.physical()),
          'the replacement for the third-party tab did not commit')
    w.b.switch_to_window(cross_handle)
    until(lambda:in_cross_player('return media.paused;'),'the replacement page inherited old playback')
    play_embed()
    until(lambda:in_cross_player('return !media.paused && media.currentTime > 0;'),
          'the replacement page inherited the old hold')
    w.edit()
    print('PASS a capped third-party player and its replacement frame stay paused only on the outgoing document.',flush=True)


def fresh(w,port):
    ws=w.settings()['workspace'];assert ws['revision']==0 and not ws['config']['sites'] and not ws['config']['protection']['enabled'];assert not w.b.find_elements(By.CSS_SELECTOR,'#clock-controls')
    assert w.text('#window-status')=='Settings unlocked'
    w.button('+ Add website');inputs=w.b.find_elements(By.CSS_SELECTOR,'#dialog-body input');inputs[0].clear();inputs[0].send_keys('Local audio');inputs[1].clear();inputs[1].send_keys('127.0.0.1');w.click('#dialog-accept')
    until(lambda:w.text('#view-title')=='Local audio','website was not staged')
    assert 'Saved enforcement' not in w.text('#content') and 'Count time when' not in w.text('#content')
    w.button('Set a time limit')
    assert w.css('[data-editor-key$="-period-preset"]').is_displayed() and 'Count time when' in w.text('#content')
    assert 'Saved enforcement' not in w.text('#content')
    w.shot('add-restriction');w.click('#save')
    until(lambda:w.op('load')['workspace']['revision']==1,'first site and restriction not saved');w.shot('editable')
    rule=w.op('load')['workspace']['config']['rules'][0];site=rule['members'][0];key=f'[data-editor-key="{rule["id"]}-amount"]'
    field=w.css(key);field.clear();field.send_keys('50');w.button('Preview');w.shot('draft-preview');w.click('#save');until(lambda:w.op('load')['workspace']['revision']==2,'changed allowance not saved');w.button('History');w.click('#content article:nth-of-type(2) button');w.click('#dialog-accept');w.shot('restore-as-draft');w.click('#save');until(lambda:w.op('load')['workspace']['revision']==3,'history restore did not save')
    print('PASS fresh install: empty, no lock; add website and restriction, preview a draft, restore to a new version',flush=True)
    def install_rules(c):
        c['sites'][0]['basis']='audio';c['sites'].append({'id':'neighbor','name':'Neighbour','basis':'open','patterns':['localhost'],'exceptions':[]})
        def rule(id,name,kind,members,**kw):return dict(id=id,name=name,kind=kind,members=members,enabled=True,schedule=ALL,**kw)
        c['rules']=[rule('private','Personal allowance','budget',[site],amount=4,period=120,method='fixed',offset=0,rollover=False),rule('repeat','Playback break','repeat',[site],interval=1,waitSeconds=2,autoStart=False,requireFocus=False,autoContinue=True),rule('pool','Shared allowance','budget',[site,'neighbor'],shared=True,amount=2,method='fixed',period=120,offset=0,rollover=False)]
    w.commit(install_rules)
    target=f'http://127.0.0.1:{port}/';media=w.tab(target);w.click('#play');w.edit()
    until(lambda:any(t['url']==target and t['audible'] and not t['active'] for t in w.physical()),'Firefox did not report audible background playback')
    # Firefox can answer tabs.query before the extension has handled the
    # audible event. Start the 60s clock only once accounting has begun.
    def counting(): return w.send({'type':'disposable-counting','site':site})
    until(counting,'extension did not begin counting background playback')
    for seconds in range(4,61,4):w.reach(CLOCK+timedelta(seconds=seconds))
    until(lambda:any(t['url'].startswith(w.root+'website/gate.html#') for t in w.physical()),'background playback was not interrupted');w.b.switch_to_window(media)
    until(lambda:'Start' in w.text('#primary'),'manual restart button not shown');assert 'Personal allowance' in w.text('#budgets');w.shot('repeat-interruption')
    capture=json.loads(unquote(urlsplit(w.b.get_url()).fragment))
    video=next(m for m in capture['media'] if m['kind']=='video')
    assert capture['url']==target and video['playing'] and video['seconds']>1, capture
    w.click('#primary');until(lambda:w.css('#clock').is_displayed(),'manual wait did not start');w.edit();w.reach(CLOCK+timedelta(seconds=62));w.b.switch_to_window(media)
    until(lambda:w.b.get_url()==target and w.css('.leechblock-resume-media').is_displayed(),'original document did not offer Resume playback')
    position=lambda:w.b.execute_script('return document.querySelector("video").currentTime')
    until(lambda:abs(position()-video['seconds'])<.25,'paused player lost its captured position')
    assert w.b.execute_script('return document.querySelector("video").paused')
    w.click('.leechblock-resume-media')
    until(lambda:video['seconds']+.2<position()<video['seconds']+3,'Resume did not play from the captured position')
    print(f"PASS preload=none player resumed from {video['seconds']:.2f}s with autoplay blocked",flush=True);w.edit()
    until(lambda:any(t['url']==target and t['audible'] for t in w.physical()),'second audio not observed')
    until(counting,'extension did not resume counting background playback')
    for seconds in range(66,123,4):w.reach(CLOCK+timedelta(seconds=seconds))
    w.b.switch_to_window(media);until(lambda:'Shared allowance' in w.text('#bindings'),'cap did not win over repeat');assert not w.css('#primary').is_displayed();w.shot('pool-cap-over-repeat')
    assert 'earn time back' not in w.text('#bindings') and not w.css('#hint').is_displayed()
    w.tab(f'http://localhost:{port}/');until(lambda:'Shared allowance' in w.text('#bindings'),'pool did not block another member');w.edit()
    snapshot=w.op('load');assert snapshot['seeds']['private']['spent']==2
    print('PASS Firefox audible background tab stopped at repeat, wait restored the page, shared cap beat simultaneous repeat with two personal minutes left, second site blocked',flush=True)
    pages=['about:addons','about:support','about:profiles','about:debugging']
    # Extension tabs.create cannot open some privileged URLs; navigate from the
    # browser harness just as the user would from the address bar.
    def open_about(url):
        w.tab(url);w.edit();return next(t['id'] for t in w.physical() if t['url'].split('#')[0]==url)
    ids={p:open_about(p) for p in pages};unselected=open_about('about:preferences')
    ordinary_url=f'http://127.0.0.1:{port}/ordinary'
    def protect(c):
        c['sites']=[];c['rules']=[]
        c['protection']={'enabled':True,'surfaces':['sites','groups','general','protection',*pages],'windows':[{'days':list(range(7)),'start':'10:00','end':'10:20'},{'days':list(range(7)),'start':'12:00','end':'12:20'}]}
    w.commit(protect);w.settings();w.reach(CLOCK.replace(minute=20));until(lambda:'Locked' in w.text('#window-status'),'editing window did not close');w.shot('locked')
    add_controls=w.b.find_elements(By.CSS_SELECTOR,'#sidebar .addlink')
    assert len(add_controls)==2 and all(control.is_enabled() for control in add_controls)
    stale=w.op('load')['workspace'];stale['config']['sites'].append(snapshot['workspace']['config']['sites'][0])
    try:w.op('commit',base=stale['revision'],draft=stale['config']);raise AssertionError('Locked commit succeeded')
    except ValueError as error:assert 'lock' in str(error).lower()
    for p,id in ids.items():w.wait_gate(id,True)
    assert next(t for t in w.physical() if t['id']==unselected)['url'].startswith('about:preferences')
    for p in pages:
        before={t['id'] for t in w.physical()};h=w.tab('about:blank');w.edit()
        created=next(t['id'] for t in w.physical() if t['id'] not in before);w.b.switch_to_window(h)
        try:w.b.navigate(p)
        except Exception:pass  # the extension can redirect before navigation completes
        w.edit();w.wait_gate(created,True)
        observed=next((t for t in w.physical() if t['id']==created),None)
        print(f'{p}: {"redirected to protection gate" if observed else "closed by Firefox extension"}',flush=True)
    w.tab(ordinary_url);assert w.css('#play').is_displayed() and w.b.get_url()==ordinary_url;w.edit()
    w.reach(CLOCK.replace(hour=12,minute=0));until(lambda:'open' in w.text('#window-status').lower(),'editor did not reopen');print('PASS selected Firefox management targets across closing and on new navigation:',', '.join(pages),'; about:preferences unaffected; stale save rejected and editor reopened',flush=True)


def playback_warning(w, port):
    w.settings()
    def setup(config):
        config['sites'] = [dict(id='player', name='Player', patterns=['127.0.0.1'], exceptions=[],
                                basis='audio', warningSeconds=55)]
        config['rules'] = [dict(id='short', name='Playback', kind='budget', members=['player'], enabled=True,
                                schedule=ALL, amount=1, method='rolling', period=2,
                                timer=dict(id='media-timer', visible=True, label=True, size='1',
                                           anchor='0', offsetX='2', offsetY='2'))]
    w.commit(setup)
    url = f'http://127.0.0.1:{port}/watch'
    first = w.tab(url)
    def tick(seconds, remaining, playing=True):
        handle = w.b.current_window_handle
        w.edit()
        until(lambda: w.send({'type':'disposable-counting', 'site':'player'}) == playing,
              'Firefox did not observe the playback change')
        w.reach(CLOCK + timedelta(seconds=seconds))
        w.b.switch_to_window(handle)
        until(lambda: remaining in w.text('.leechblock-timer-row'), f'countdown did not show {remaining}')

    def warning():
        return any(node.is_displayed() for node in w.b.find_elements(By.CSS_SELECTOR, '.leechblock-alert-box'))

    w.click('#play')
    tick(5, '0:55')
    until(warning, 'first low-time warning missing')
    w.shot('playback-warning')
    w.click('.leechblock-alert-box')
    assert not warning()
    w.b.execute_script('document.querySelector("video").pause()')
    tick(8, '0:55', False)
    w.click('#play')
    tick(10, '0:53')
    assert not warning(), 'resuming playback repeated the warning'
    w.b.execute_script('history.pushState({}, "", "/watch?next")')
    tick(11, '0:52')
    assert not warning(), 'same-document navigation repeated the warning'
    w.b.refresh()
    w.click('#play')
    tick(12, '0:51')
    assert not warning(), 'reload repeated the warning'
    w.b.navigate(url + '?another')
    w.click('#play')
    tick(13, '0:50')
    assert not warning(), 'navigation repeated the warning'
    second = w.tab(url + '?second')
    tick(14, '0:49')
    assert not warning(), 'another tab repeated the warning'
    w.b.switch_to_window(first)
    w.b.close()
    w.b.switch_to_window(second)
    tick(150, '1:00', False)
    w.click('#play')
    tick(155, '0:55')
    until(warning, 'a replenished allowance did not warn again')
    print('PASS Firefox dismissed one rolling warning across pause/resume, SPA navigation, reload, a new page and a second tab; a fresh low balance warned again.', flush=True)


def repeat_break(w, port):
    w.settings()

    def setup(config):
        config['sites'] = [dict(id='player', name='Local player', patterns=['127.0.0.1/repeat-break'],
                                exceptions=[], basis='audio')]
        config['rules'] = [dict(id='repeat', name='Playback break', kind='repeat', members=['player'],
                                enabled=True, schedule=ALL, interval=1, waitSeconds=5,
                                autoStart=False, requireFocus=False, autoContinue=False,
                                timer=dict(id='playback-countdown', visible=True, label=True, size='1',
                                           anchor='0', offsetX='2', offsetY='2'))]

    # Start with a saved rule from before the setting existed.
    w.commit(setup)
    w.settings()
    options = '[data-editor-key="repeat-options"]'
    disclosure = '[data-editor-detail="repeat-reset"]'
    mode = '[data-editor-key="repeat-reset"]'
    duration = '[data-editor-key="repeat-resetAfterSeconds"]'

    def open_reset():
        site = '//button[.//span[@class="name" and text()="Local player"]]'
        until(lambda: w.b.find_element(By.XPATH, site).click() is None, 'could not open Local player')

        def opened():
            if w.css(options).get_attribute('aria-expanded') == 'false':
                w.click(options)
            if not w.css(disclosure).get_property('open'):
                w.click(disclosure + ' > summary')
            return w.css(mode).is_displayed()

        until(opened, 'repeat reset setting did not open')

    open_reset()
    assert w.css(mode).get_property('value') == 'wait'
    w.click(f'{mode} option[value="custom"]')
    minimum = w.css(duration)
    assert minimum.get_property('value') == '5'
    minimum.clear()
    minimum.send_keys('12')
    w.click('#save')
    until(lambda: w.op('load')['workspace']['revision'] == 2, 'custom break threshold was not saved')
    saved, = w.op('load')['workspace']['config']['rules']
    assert saved['resetAfterSeconds'] == 12 and saved['waitSeconds'] == 5, saved

    w.settings()
    open_reset()
    assert w.css(mode).get_property('value') == 'custom'
    assert w.css(duration).get_property('value') == '12'
    if w.shots:
        w.b.execute_script("arguments[0].scrollIntoView({block: 'center', behavior: 'instant'});",
                           script_args=[w.css(disclosure)])
        w.shot('repeat-break-settings')

    url = f'http://127.0.0.1:{port}/repeat-break'
    player = w.tab(url)

    def advance(seconds, playing=None):
        w.edit()
        if playing is not None:
            until(lambda: w.send({'type':'disposable-counting', 'site':'player'}) == playing,
                  f'Firefox did not observe qualifying playback={playing}')
        target = millis(CLOCK + timedelta(seconds=seconds))
        assert w.send({'type':'disposable-active-clock', 'time':target}) == target
        w.b.switch_to_window(player)

    def timer(seconds, expected, *, playing=True):
        advance(seconds, playing)
        until(lambda: w.b.get_url() == url and w.text('.leechblock-timer-time') == expected,
              f'playback countdown did not show {expected} at +{seconds}s')

    def pause():
        w.b.execute_script('document.querySelector("video").pause()')

    w.click('#play')
    timer(15, '0:45')
    pause()
    # Eight seconds exceeds the re-entry wait but not the custom threshold.
    timer(23, '0:45', playing=False)
    w.click('#play')
    timer(38, '0:30')
    pause()
    timer(49, '0:30', playing=False)
    timer(50, '1:00', playing=False)
    w.click('#play')
    timer(65, '0:45')
    timer(95, '0:15')
    advance(110, True)

    def start_available():
        return (w.b.get_url().startswith(w.root + 'website/gate.html#')
                and 'Playback break' in w.text('#reason')
                and 'Start' in w.text('#primary') and w.css('#primary').is_enabled())

    until(start_available, 'the reset interval did not eventually interrupt playback')
    advance(122)
    until(start_available, 'a due interruption did not keep its manual wait')
    w.click('#primary')
    until(lambda: w.text('#clock') == '0:05', 'manual wait did not start at five seconds')
    advance(126)
    until(lambda: w.text('#clock') == '0:01', 'manual wait completed too early')
    advance(127)
    until(lambda: w.text('#primary') == 'Continue' and w.css('#primary').is_enabled(),
          'the completed wait did not offer Continue')
    w.click('#primary')
    until(lambda: w.b.get_url() == url and w.css('#play').is_displayed(),
          'Continue did not return to the player')
    print('PASS Firefox saved and reopened a custom reset, preserved a short pause, reset on a full pause, and enforced a due wait.', flush=True)


def recovery_gate(w, port):
    w.settings()
    def instant(minutes, seconds=0):
        return CLOCK + timedelta(minutes=minutes, seconds=seconds)

    def setup(config):
        site = dict(patterns=['127.0.0.1/recovery-gate'], exceptions=[], basis='open')
        config['sites'] = [dict(site, id='reading', name='Local reading'),
                           dict(site, id='schedule', name='Reading schedule')]
        config['rules'] = [
            dict(id='allowance', name='Reading allowance', kind='budget', members=['reading'],
                 enabled=True, schedule=ALL, method='regen', amount=30, earn=1, away=2,
                 minBreak=10, recoveryStart='retroactive', awayBasis='left'),
            dict(id='quiet-hours', name='Quiet hours', kind='block', members=['schedule'], enabled=True,
                 schedule=[dict(days=list(range(7)), start=instant(42).strftime('%H:%M'),
                                end=instant(44).strftime('%H:%M'))]),
        ]

    w.commit(setup)
    url = f'http://127.0.0.1:{port}/recovery-gate'
    gate_url = w.root + 'website/gate.html#'
    tab = w.tab(url)
    assert w.b.get_url() == url and w.css('#play').is_displayed()
    w.edit()

    def counting():
        return w.send({'type':'disposable-counting', 'site':'reading'})

    def balance_seconds():
        return round(w.op('load')['liveSites']['reading']['budgets'][0]['balance'] * 60)

    def sample_active(minutes, seconds=0):
        target = millis(instant(minutes, seconds))
        assert w.send({'type':'disposable-active-clock', 'time':target}) == target

    def reach(minutes, seconds=0, *, active=False):
        w.edit()
        if active:
            sample_active(minutes, seconds)
        else:
            w.reach(instant(minutes, seconds))
        w.b.switch_to_window(tab)

    def gate_shows(allowance, *, elapsed=None, can_continue=False):
        def check():
            assert w.b.get_url().startswith(gate_url), w.b.get_url()
            bars = [('allowance', (allowance, 30 * 60))]
            if elapsed is not None:
                bars.append(('break', (elapsed, 10 * 60)))
            for name, expected in bars:
                bar = w.css(f'[data-progress="{name}"]')
                assert bar.is_displayed() and bar.get_attribute('role') == 'progressbar', name
                actual = tuple(float(bar.get_attribute(f'aria-value{key}')) for key in ('now', 'max'))
                assert actual == expected, (name, actual, expected)
            primary = any(button.is_displayed() and button.is_enabled()
                          for button in w.b.find_elements(By.CSS_SELECTOR, '#primary'))
            assert primary == can_continue, ('Continue availability', primary, can_continue)
            return True
        until(check, f'recovery gate did not show {allowance}s available and {elapsed!r}s of break')
        if can_continue:
            assert 'Continue' in w.text('#primary')

    until(counting, 'the installed extension did not begin counting the local page')
    assert balance_seconds() == 30 * 60
    # Limit each Marionette request to five simulated minutes of active usage.
    for minute in (5, 10, 15, 20, 25, 29):
        sample_active(minute)
    assert balance_seconds() == 60
    w.b.switch_to_window(tab)
    assert w.b.get_url() == url

    reach(30, active=True)
    gate_shows(0, elapsed=0)
    assert w.text('#title') and w.text('#reason') and w.css('#close').is_displayed()
    assert 'Reading allowance' in w.text('#budgets')
    reach(35)
    gate_shows(0, elapsed=5 * 60)
    w.shot('recovery-break')
    reach(39, 30)
    gate_shows(0, elapsed=9 * 60 + 30)
    assert '0:30' in w.text('body')

    reach(40)
    gate_shows(5 * 60, can_continue=True)
    w.shot('recovery-available')
    # A regular sample while Continue is visible earns rather than spends.
    reach(40, 4, active=True)
    gate_shows(5 * 60 + 2, can_continue=True)

    reach(42)
    gate_shows(6 * 60)
    assert 'Quiet hours' in w.text('#bindings')
    reach(44)
    gate_shows(7 * 60, can_continue=True)
    reach(89)
    gate_shows(29 * 60 + 30, can_continue=True)
    reach(90)
    gate_shows(30 * 60, can_continue=True)
    reach(92)
    gate_shows(30 * 60, can_continue=True)
    w.shot('recovery-full')

    # Firefox has a minimum desktop-window width; zoom to a narrow CSS viewport.
    w.b.set_window_rect(width=780, height=1200)
    scale = w.b.execute_script('return window.devicePixelRatio')
    with w.b.using_context('chrome'):
        w.b.execute_script('window.ZoomManager.setZoomForBrowser(window.gBrowser.selectedBrowser, 2)')
    until(lambda: w.b.execute_script('return window.devicePixelRatio') / scale >= 1.99,
          'the gate did not reach its narrow viewport')
    width, scroll = w.b.execute_script('return [window.innerWidth, document.documentElement.scrollWidth]')
    assert scroll <= width <= 400, (width, scroll)
    w.shot('recovery-narrow')

    w.click('#primary')
    until(lambda: w.b.get_url() == url and w.css('#play').is_displayed(),
          'Continue did not return to the original local page')
    w.edit()
    until(counting, 'continuing did not resume usage accounting')
    sample_active(92, 5)
    assert balance_seconds() == 30 * 60 - 5
    print('PASS Firefox held the recovery gate through the minimum break, stacked Quiet hours and a full refill; only Continue resumed spending.', flush=True)


def voluntary_break(w, port):
    w.settings()
    def setup(config):
        config['sites'] = [dict(id='reading', name='Local reading',
                                patterns=['127.0.0.1/voluntary-break'], exceptions=[], basis='open')]
        config['rules'] = [
            dict(id='allowance', name='Reading allowance', kind='budget', members=['reading'],
                 enabled=True, schedule=ALL, method='regen', amount=30, earn=1, away=2,
                 minBreak=10, recoveryStart='retroactive', awayBasis='left',
                 timer=dict(id='reading-timer', visible=True, label=False, size='3',
                            anchor='0', offsetX='2', offsetY='2')),
            dict(id='daily', name='Daily limit', kind='budget', members=['reading'],
                 enabled=True, schedule=ALL, method='fixed', amount=45, period=1440,
                 timer=dict(id='daily-timer', visible=True, label=True, size='3',
                            anchor='5', offsetX='-8', offsetY='0')),
        ]

    w.commit(setup)
    url = f'http://127.0.0.1:{port}/voluntary-break'
    gate_url = w.root + 'website/gate.html#'
    tab = w.tab(url)
    break_button = '.leechblock-timer-break'

    def instant(minutes):
        return CLOCK + timedelta(minutes=minutes)

    def counting():
        return w.send({'type':'disposable-counting', 'site':'reading'})

    def spend(remaining, *minutes):
        w.edit()
        until(counting, 'the local page did not start spending')
        # As in recovery-gate, advance in heartbeat-size steps while spending.
        for minute in minutes:
            target = millis(instant(minute))
            assert w.send({'type':'disposable-active-clock', 'time':target}) == target
        w.b.switch_to_window(tab)
        timer = '.leechblock-timer-no-label .leechblock-timer-time'
        until(lambda: w.b.get_url() == url and w.text(timer) == remaining,
              f'the countdown did not show {remaining} left on the original page')
        until(lambda: w.css(break_button).is_displayed() and w.css(break_button).is_enabled(),
              'the running recovery countdown did not offer Take a break')

    def reach(minutes, handle):
        w.edit()
        w.reach(instant(minutes))
        w.b.switch_to_window(handle)

    def meter(selector, value, maximum):
        bar = w.css(selector)
        assert bar.is_displayed() and bar.get_attribute('role') == 'progressbar', selector
        actual = tuple(float(bar.get_attribute(f'aria-value{key}')) for key in ('now', 'max'))
        assert actual == (value, maximum), (selector, actual, (value, maximum))

    def earned_text(selector, value):
        text = w.text(selector)
        assert value in text, (selector, text, value)
        return text

    def gate_shows(allowance_minutes, earned, *, elapsed_minutes=None):
        def check():
            assert w.b.current_window_handle == tab and w.b.get_url().startswith(gate_url), w.b.get_url()
            meter('[data-progress=allowance]', allowance_minutes * 60, 30 * 60)
            if elapsed_minutes is not None:
                meter('[data-progress=break]', elapsed_minutes * 60, 10 * 60)
            primary = w.css('#primary')
            assert primary.is_displayed() and primary.is_enabled(), 'Continue was not available'
            return earned_text('[data-earned]', earned)
        return until(check, f'the same-tab recovery screen did not show {allowance_minutes}:00 and {earned}')

    def resume():
        w.click('#primary')
        until(lambda: w.b.get_url() == url and w.css('#play').is_displayed(),
              'Continue did not restore the original page in the same tab')

    spend('15:00', 5, 10, 15)
    assert len(w.b.find_elements(By.CSS_SELECTOR, break_button)) == 1
    assert w.css(break_button).get_attribute('aria-label') == 'Take a break'
    assert w.b.execute_script('return Array.from(document.querySelectorAll(".leechblock-timer-row"), row=>row.getBoundingClientRect().height)') == [25, 25]
    def placement():
        return w.b.execute_script('''
          const point = node => {
            const {left, top} = node.getBoundingClientRect();
            return [left, top];
          };
          return [point(document.querySelector(arguments[0])),
                  ...Array.from(document.querySelectorAll(".leechblock-timer-row"), point)];
        ''', script_args=[break_button])

    start, *timers = placement()
    assert w.b.execute_script('''
      const button = document.querySelector(arguments[0]).getBoundingClientRect();
      return Array.from(document.querySelectorAll(".leechblock-timer-row")).every(row => {
        const r = row.getBoundingClientRect();
        return r.right <= button.left || r.left >= button.right || r.top >= button.bottom || r.bottom <= button.top;
      });
    ''', script_args=[break_button]), 'Pause obscured a countdown at the same preset'
    mouse = w.b.actions.sequence('pointer', 'break-mouse', pointer_params={'pointerType': 'mouse'})
    mouse.pointer_move(0, 0, origin=w.css(break_button)).pointer_down().pointer_move(
        480, 190, duration=180).pointer_up().perform()
    moved, *after = placement()
    assert start != moved and after == timers, 'dragging Pause must not move or activate a countdown'
    w.css(break_button).send_keys(Keys.ARROW_RIGHT)
    dropped = [moved[0] + 1, moved[1]]
    assert placement() == [dropped, *timers], 'nudging Pause must move only the button'
    w.shot('voluntary-break-countdown')
    w.click(break_button)
    gate_shows(15, '+0:00', elapsed_minutes=0)
    reach(20, tab)
    gate_shows(15, '+0:00', elapsed_minutes=5)
    w.shot('voluntary-break-before-minimum')
    # Leaving before the minimum does not credit the pending five minutes.
    resume()
    spend('14:00', 21)
    assert placement() == [dropped, *timers], 'Continue should restore the saved Pause position'

    w.css(break_button).send_keys(Keys.ENTER)
    gate_shows(14, '+0:00', elapsed_minutes=0)
    reach(31, tab)
    gate_shows(19, '+5:00')
    reach(33, tab)
    gate_shows(20, '+6:00')
    assert '14:00' in w.text('[data-slot=departure]')
    w.shot('voluntary-break-after-minimum')
    resume()
    spend('19:00', 34)

    # Ordinary navigation away, not the gate or the Take a break button.
    w.b.navigate('about:blank')
    w.edit()
    until(lambda: not counting(), 'navigating away did not stop spending')
    popup = w.tab(w.root + 'popup.html')

    def check_recovery(minutes, available, earned):
        w.edit()
        w.reach(instant(minutes))
        budget = w.op('load')['liveSites']['reading']['budgets'][0]
        assert round(budget['balance'] * 60) == available * 60
        assert round(budget['recovery']['earnedSeconds']) == earned * 60
        w.b.switch_to_window(popup)

    def check_menu(enabled):
        button = w.css('#takeBreak')
        assert button.is_displayed() and button.is_enabled() == enabled
        assert button.text == 'Take a break'
        assert button.rect['width'] == w.css('#override').rect['width']
        assert not w.b.find_elements(By.CSS_SELECTOR, '[role=progressbar]')
        assert 'Reading allowance' not in w.text('body')
        return True

    # Background recovery must not add a dashboard or enable a break on an unrelated tab.
    check_recovery(39, 19, 0)
    until(lambda: check_menu(False), 'the popup should show a disabled break button')
    check_recovery(44, 24, 5)
    check_recovery(46, 25, 6)
    check_menu(False)
    w.shot('voluntary-break-popup')

    # The same menu button follows the active tab without showing its balance.
    w.b.switch_to_window(tab)
    w.b.navigate(url)
    spend('21:00', 50)
    # Inspect the live popup without changing the selected article.
    w.b.switch_to_window(popup, focus=False)
    until(lambda: check_menu(True), 'the popup did not enable Take a break while spending')
    w.b.switch_to_window(tab)
    w.b.close()
    w.edit()
    until(lambda: not counting(), 'closing the tab did not stop spending')
    check_recovery(62, 27, 6)
    until(lambda: check_menu(False), 'closing the spending tab should disable Take a break')
    w.b.navigate(url)
    until(lambda: w.css(break_button).is_displayed(), 'reopening did not offer another break')
    w.css(break_button).send_keys(Keys.SPACE)
    until(lambda: w.b.get_url().startswith(gate_url) and w.css('#primary').is_enabled(),
          'Space did not open the recovery screen')
    print('PASS Firefox recovered after leaving or closing a tab, resumed before and after the minimum, '
          'and showed a standalone Take a break button only enabled on the eligible tab.', flush=True)


def gates(w,port):
    # Two definitions match the same document: one blurs it and one requires
    # a keyword-dependent wait. Loading the article again must not restart it.
    def article_rules(c):
        site=dict(patterns=['127.0.0.1/review-keyword'],exceptions=[],basis='open')
        rule=dict(enabled=True,schedule=ALL)
        c['sites']=[dict(site,id='keyword',name='Article',keywords=['sample']),dict(site,id='cosmetic',name='Filter',blockAction='filter',filter='blur')]
        c['rules']=[dict(rule,id='article-delay',name='Entry wait',kind='entry',members=['keyword'],seconds=2,autoStart=False,requireFocus=False,autoContinue=True),
                    dict(rule,id='article-filter',name='Blur',kind='block',members=['cosmetic'])]
    w.commit(article_rules)
    article_url=f'http://127.0.0.1:{port}/review-keyword';article=w.tab(article_url)
    until(lambda:'Start' in w.text('#primary'),'filter hid required keyword wait');w.click('#primary')
    try:until(lambda:w.css('#clock').is_displayed(),'keyword wait not running')
    except AssertionError as error:raise AssertionError((w.b.get_url(),w.text('body'),w.send({'type':'website-gate','action':'status'}))) from error
    assert 'Your page returns automatically' in w.text('#hint')
    w.edit();w.reach(CLOCK+timedelta(seconds=2));w.b.switch_to_window(article)
    until(lambda:w.b.get_url()==article_url and w.css('#play').is_displayed(),'keyword wait did not restore the original article')
    w.edit();w.reach(CLOCK+timedelta(seconds=5))
    assert w.op('load')['liveSites']['keyword']['state']=='allowed'
    w.b.switch_to_window(article);assert w.b.get_url()==article_url
    print('PASS required wait wins over overlapping blur, and Firefox reload preserves keyword admission',flush=True)
    # Reader View must match its article, not the about: wrapper.
    w.edit()
    def reader_block(c):
        c['sites']=[dict(id='reader',name='Reading',patterns=['127.0.0.1/review-reader'],exceptions=[],basis='open')]
        c['rules']=[dict(id='reader-block',name='Reading hours',members=['reader'],kind='block',enabled=True,schedule=ALL)]
    w.commit(reader_block)
    reader_url='about:reader?url='+quote(f'http://127.0.0.1:{port}/review-reader',safe='')
    reader=w.tab(reader_url);until(lambda:'Reading hours' in w.text('#bindings'),'Reader View did not apply the article restriction')
    assert w.text('#target')==reader_url
    w.edit();w.commit(lambda c:c['rules'][0].update(enabled=False));w.b.switch_to_window(reader)
    until(lambda:w.b.get_url()==reader_url,'clearing the restriction did not restore Reader View')
    print('PASS Reader View applied the article rule and returned to the reader after the restriction cleared',flush=True)

    w.edit()
    def layered(c):
        site=dict(patterns=['127.0.0.1/review-forecast'],exceptions=[],basis='open')
        c['sites']=[dict(site,id='hard',name='Reading'),dict(site,id='soft',name='Appearance',blockAction='filter',filter='grayscale')]
        def block(key, title, end):
            return dict(id=key+'-rule',name=title,members=[key],kind='block',enabled=True,
                        schedule=[dict(days=list(range(7)),start='09:00',end=end)])
        c['rules']=[block('hard','Reading hours','10:10'),block('soft','Monochrome','11:00')]
        c['rules'][0]['schedule'].append(dict(days=list(range(7)),start='10:12',end='10:14'))
    w.commit(layered)
    url=f'http://127.0.0.1:{port}/review-forecast'
    layered_tab=w.tab(url)
    until(lambda:'Monochrome' in w.text('#bindings'), 'gate omitted continuing filter')
    rows=[row.text for row in w.b.find_elements(By.CSS_SELECTOR,'#bindings li')]
    assert any('Reading hours' in row and 'clears' in row for row in rows)
    assert any('Monochrome' in row and 'filter effect' in row and 'clears' not in row for row in rows)
    if 'not yet confirmed' in w.text('#bindings'):
        assert 'cannot return before' in w.text('#reason') and 'may delay' in w.text('#hint')
    w.edit();w.reach(CLOCK.replace(minute=10));w.b.switch_to_window(layered_tab)
    until(lambda:w.b.get_url()==url and 'grayscale' in w.b.execute_script('return getComputedStyle(document.documentElement).filter'),
          'clearing the hard block did not restore the filtered article')
    print('PASS gate separates a hard block from a longer filter; Firefox returns to the filtered article at the earlier boundary.',flush=True)
    # An SPA can retain its filter after changing to an address where the
    # manifest will not inject that receiver on the next full navigation.
    w.b.execute_script("history.pushState(null,'','/review-forecast/lb-custom')")
    w.edit();w.reach(CLOCK.replace(minute=12));w.b.switch_to_window(layered_tab)
    until(lambda:'Reading hours' in w.text('#bindings'),'second hard block did not gate the SPA route')
    assert 'cannot return before' in w.text('#reason')
    w.edit();w.reach(CLOCK.replace(minute=14));w.b.switch_to_window(layered_tab)
    until(lambda:'filter unavailable' in w.text('#bindings'),'fresh excluded document did not fall back to the filter gate')
    print('PASS filtering an SPA route does not promise early access after Firefox reloads an excluded URL.',flush=True)

    # A session-restored gate can point at a filesystem URL. Exercise the
    # actual gate UI without trying to access the user’s filesystem.
    w.edit()
    def file_wait(c):
        c['sites']=[dict(id='files',name='Shared files',legacyMatch=True,patterns=['share.example'],exceptions=[],basis='open')]
        c['rules']=[dict(id='file-entry',name='File wait',kind='entry',members=['files'],seconds=5,
                         enabled=True,schedule=ALL,autoStart=True,requireFocus=False,autoContinue=True)]
    w.commit(file_wait)
    target='file://share.example/archive/article.html'
    file_gate=w.tab(w.root+'website/gate.html#'+quote(json.dumps(dict(url=target,media=[])),safe=''))
    until(lambda:w.css('#clock').is_displayed() and 'reopen the page yourself' in w.text('#hint'),
          'automatic file countdown did not explain manual return')
    w.edit();w.reach(CLOCK.replace(minute=14,second=5));w.b.switch_to_window(file_gate)
    until(lambda:w.text('#title')=='You can reopen this file','file gate did not offer manual return')
    assert w.text('#target')==target and 'address bar' in w.text('#hint')
    w.edit()
    def file_repeat(c):
        c['sites']=[dict(id='local-file',name='Local file',legacyMatch=True,patterns=[],regexBlock='^file:///',exceptions=[],basis='open')]
        c['rules']=[dict(id='file-break',name='File break',kind='repeat',members=['local-file'],interval=1,waitSeconds=5,
                         enabled=True,schedule=ALL,autoStart=True,requireFocus=False,autoContinue=True,
                         timer=dict(id='file-countdown',visible=True,label=True,size='1',anchor='0',offsetX='2',offsetY='2',badge=True))]
    w.commit(file_repeat)
    with tempfile.TemporaryDirectory() as folder:
        page=Path(folder)/'article.html'
        page.write_text('<title>Local reading fixture</title><main style="padding:5rem"><a id="chapter-link" href="#chapter">Next chapter</a><p id="chapter">Chapter two</p></main>')
        # Grant only this add-on the file access a user can enable in about:addons.
        # Without it Firefox can match a file tab but cannot inject its timer.
        with w.b.using_context('chrome'):
            grant=w.b.execute_async_script('''
              const [id, done] = arguments, policy = WebExtensionPolicy.getByID(id);
              if (!Services.prefs.getBoolPref("extensions.webextensions.fileSchemeAccess.requireOptIn", false)) {
                done(true); return;
              }
              const {ExtensionPermissions} = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
              ExtensionPermissions.add(id, {permissions:["internal:fileSchemeAllowed"], origins:[]}, policy.extension)
                .then(() => done(true), error => done(String(error)));
            ''',script_args=[GECKO_ID])
            assert grant is True, grant
        article=w.tab(page.as_uri())
        until(lambda:'1:00' in w.text('.leechblock-timer-row'), 'local article did not display its running countdown')
        w.edit()
        until(lambda:w.op('load')['liveSites']['local-file']['matchedTabCount']==1,'local article was not counted')
        start=CLOCK.replace(minute=14,second=5)
        for seconds in range(5,61,5): w.reach(start+timedelta(seconds=seconds))
        w.b.switch_to_window(article)
        until(lambda:w.css('#clock').is_displayed() and 'File break' in w.text('#reason'),'repeat did not interrupt the local file')
        assert 'reopen the page yourself' in w.text('#hint')
        w.edit();w.reach(start+timedelta(seconds=65));w.b.switch_to_window(article)
        until(lambda:w.text('#title')=='You can reopen this file','finished file interruption did not offer manual return')
        w.b.navigate(page.as_uri())
        until(lambda:'1:00' in w.text('.leechblock-timer-row'),'manually reopened file did not resume its countdown')
        w.click('#chapter-link')
        until(lambda:w.b.get_url().endswith('#chapter'),'article did not navigate to its chapter')
        w.css('.leechblock-timer-handle').send_keys(Keys.ARROW_RIGHT)
        w.edit()
        until(lambda:w.op('load')['workspace']['config']['rules'][0]['timer']['offsetX']=='3',
              'Firefox did not save the keyboard timer move after the fragment navigation')
        print('PASS moving the visible timer after a chapter link saves its new position.',flush=True)
    print('PASS file-access opt-in shows the countdown on a local page; its completed interruption allows manual return and the countdown resumes.',flush=True)


def shared_wait(w,port,new):
    base=f'http://127.0.0.1:{port}/review-wait/'
    reader=lambda path:'about:reader?url='+quote(base+path,safe='')
    # Start the background with an already-rendered Reader document. Firefox
    # reports the article title before any extension title-change listener.
    cold=w.tab(reader('cold'))
    def content_title():
        with w.b.using_context('chrome'):
            return w.b.execute_script('return gBrowser.selectedBrowser.contentTitle')
    until(lambda:content_title()=='Waitmarker article','cold Reader article did not load')
    w.tab('about:blank');w.install(new);w.settings()
    gate_prefix=w.root+'website/gate.html#'
    def tabs():
        w.edit();return w.api('return await api.tabs.query({});')
    def observe(id):
        return next((tab for tab in tabs() if tab['id']==id),None)
    def create(path,discarded=False):
        w.edit()
        return w.api('return (await api.tabs.create(JSON.parse(args[0]))).id;',
                     json.dumps(dict(url=base+path,active=False,discarded=discarded)))
    match=create('discard-match',True)
    nonmatch=create('discard-nonmatch',True)
    excluded=create('lb-custom')
    until(lambda:(t:=observe(excluded)) and t['status']=='complete','excluded document did not complete')
    assert observe(match)['discarded'] and observe(nonmatch)['discarded']
    def rules(c):
        c['sites']=[dict(id='wait',name='Shared wait',patterns=['127.0.0.1/review-wait/'],exceptions=[],basis='open',keywords=['waitmarker'],keywordScope='title')]
        c['rules']=[dict(id='wait-rule',name='Shared entry',kind='entry',enabled=True,members=['wait'],schedule=ALL,seconds=60,autoStart=True,autoContinue=True,requireFocus=False)]
    w.commit(rules);w.b.switch_to_window(cold)
    until(lambda:w.b.get_url().startswith(gate_prefix),'cold Reader title did not match')
    original=w.tab(base+'ordinary')
    def countdown():
        w.b.switch_to_window(original)
        return w.text('#clock') if w.css('#clock').is_displayed() else None
    def paused():
        w.b.switch_to_window(original)
        return 'paused' in w.text('#reason')
    until(lambda:w.b.get_url().startswith(gate_prefix),'ordinary article did not enter the shared gate')
    until(lambda:countdown()=='1:00' and not paused(),'discarded or excluded candidates stopped the shared wait')
    current=CLOCK+timedelta(seconds=10)
    w.edit();w.reach(current)
    until(lambda:countdown()=='0:50','shared countdown did not advance ten seconds')
    for id,matches in [(match,True),(nonmatch,False)]:
        w.edit();w.api('await api.tabs.update(args[0],{active:true});return true;',id)
        def activated():
            tab=observe(id)
            return tab and not tab['discarded'] and (tab['url'].startswith(gate_prefix) if matches else tab['url']==base+'discard-nonmatch' and tab['status']=='complete')
        until(activated,'activated discarded article did not resolve its match')
        until(lambda:countdown()=='0:50' and not paused(),'activated article still holds the shared wait')
    assert observe(excluded)['url']==base+'lb-custom'
    print('PASS a cold real Reader title matches, excluded and discarded candidates do not hold the wait, and activated candidates resolve independently.',flush=True)

    for matches in (True,False):
        path='reader-match' if matches else 'reader-nonmatch'
        requested,release=Event(),Event()
        Media.reader_delays['/review-wait/'+path]=(requested,release)
        try:
            handle=w.tab(reader(path))
            assert requested.wait(10),'Reader did not request the delayed article'
            # Reader's privileged shell completes even while its article
            # fetch (and thus document.title) is pending.
            until(lambda:any(t['url']==reader(path) and t['status']=='complete' for t in tabs()),'Reader shell did not complete before article delivery')
            until(paused,'completed Reader shell released the shared wait')
            current+=timedelta(seconds=120)
            w.edit();w.reach(current)
            assert paused() and countdown()=='0:50'
        finally:
            release.set();Media.reader_delays.pop('/review-wait/'+path,None)
        if matches:
            w.b.switch_to_window(handle)
            until(lambda:w.b.get_url().startswith(gate_prefix),'late matching Reader article escaped the gate')
            until(lambda:w.text('#target')==reader(path),'Reader gate lost the selected article')
        else:
            until(lambda:any(t['url']==reader(path) and t['title']=='Different subject' for t in tabs()),'late nonmatching Reader title did not arrive')
        until(lambda:countdown()=='0:50' and not paused(),'Reader title did not settle the shared wait')
    w.edit();w.reach(current+timedelta(seconds=50));w.b.switch_to_window(original)
    until(lambda:w.b.get_url()==base+'ordinary','shared countdown did not finish')
    assert observe(excluded)['url']==base+'lb-custom'
    print('PASS Reader shell completion did not release a pending title; only the matching article was gated, and the shared wait completed.',flush=True)


def upgrade(w,old,new,unmanaged,port,managed):
    w.install(old);w.b.navigate(w.root+'options.html');until(lambda:w.css('#form').is_displayed(),'classic editor not loaded')
    # An actual legacy extension owns the profile and writes its original format.
    allowance=f'http://localhost:{port}/upgrade-allowance'
    raw={'numSets':'1','setName1':'Upgrade allowance','sites1':'localhost','limitMins1':'40','limitPeriod1':'7200','activeBlock1':True,'times1':'','timerId1':'11111111-1111-4111-8111-111111111111','countFocus1':False,'days1':[True]*7}
    raw.update(numSets='2',setName2='Classic exception',sites2=f'127.0.0.1:{port}/offset',times2='',limitMins2='30',limitPeriod2='3600',activeBlock2=True,allowOverride2=True,timerId2='22222222-2222-4222-8222-222222222222',days2=[True]*7)
    raw.update(numSets='4',setName3='Active lockdown',sites3=f'127.0.0.1:{port}/locked',times3='',limitMins3='40',limitPeriod3='3600',activeBlock3=True,timerId3='33333333-3333-4333-8333-333333333333',days3=[True]*7)
    sec=millis(CLOCK)//1000;offset=int(CLOCK.astimezone().utcoffset().total_seconds());boundary=((sec+offset)//7200)*7200-offset
    raw['timedata1']=[sec,2100,boundary,2100,0,0,0,0,0]
    raw['timedata2']=[sec,1800,((sec+offset)//3600)*3600-offset,1800,0,0,0,0,0]
    raw['timedata3']=[sec,600,((sec+offset)//3600)*3600-offset,600,sec+3600,0,0,0,0]
    # Classic stored regexes compiled in the editor. Use its actual compiler
    # before writing a profile, then reload its background from that profile.
    for n in (1,2,3):
        regexps=json.loads(w.b.execute_script('return JSON.stringify(window.wrappedJSObject.getRegExpSites(arguments[0],false));',script_args=[raw[f'sites{n}']]))
        for key in ('block','allow','refer','keyword'):raw[f'{key}RE{n}']=regexps[key]
    w.api('await api.storage.local.set(JSON.parse(args[0]));return true;',json.dumps(raw))
    w.b.navigate('about:blank');w.b.restart(in_app=True);w.install(old)
    w.b.navigate(w.root+'options.html');until(lambda:w.css('#setName1').is_displayed(),'classic editor did not reload')
    live_tab=w.api('return (await api.tabs.create({url:args[0],active:false})).id;',allowance)
    target=f'http://127.0.0.1:{port}/offset'
    locked=f'http://127.0.0.1:{port}/locked'
    administrator=f'http://127.0.0.1:{port}/administrator'
    def expect_blocked(page,address=target):
        tab=w.api('return (await api.tabs.create({url:args[0],active:false})).id;',address)
        def blocked():
            url=w.api('return (await api.tabs.get(args[0])).url;',tab)
            return url.startswith(w.root) and urlsplit(url).path.endswith(page)
        until(blocked,f'{address} did not open {page}')
        w.api('await api.tabs.remove(args[0]);',tab)
    def expect_all_blocked(page):
        for address in (target,locked,administrator):expect_blocked(page,address)
    def no_admin_export(backup):
        assert managed['sites4'] not in backup and managed['setName4'] not in backup,'administrator rule leaked into authored backup'
    expect_all_blocked('/blocked.html')
    assert next(t for t in w.physical() if t['id']==live_tab)['url']==allowance
    old_stats=w.api('return await api.storage.local.get(["timedata1","timedata2","timedata3","sites4"]);')
    assert old_stats['sites4']==managed['sites4'],'Classic actually loaded administrator policy into its local shadow'
    old_balances={n:max(0,int(raw[f'limitMins{n}'])*60-old_stats[f'timedata{n}'][3]) for n in (1,2,3)}
    assert old_balances=={1:300,2:0,3:1800}
    # Replacing the temporary add-on closes extension-owned tabs. The live
    # article is browser-owned and must retain its address and same tab ID.
    def first_visit_before_editor():
        # Drive ordinary navigation from Firefox itself: no extension API,
        # Settings, popup or status request is allowed to start enforcement.
        w.b.navigate(locked)
        until(lambda:w.b.get_url().startswith(w.root+'website/gate.html#'),'first ordinary visit escaped its active lockdown')
        until(lambda:'blocked' in w.text('#title').lower(),'first visit never rendered its gate')
    w.b.navigate('about:blank');w.install(new);first_visit_before_editor();restored=w.settings();cfg=restored['workspace']['config']
    assert not cfg['protection']['enabled']
    rule=next((r for r in cfg['rules'] if r['name']=='Upgrade allowance'),None)
    assert rule is not None,cfg.get('legacy',{}).get('reasons')
    assert rule['timer']['id']==raw['timerId1'] and restored['workspace']['revision']==0
    assert next(t for t in w.physical() if t['id']==live_tab)['url']==allowance
    expect_all_blocked('/website/gate.html')
    stats=w.statistics()['native']
    assert {n:stats[str(n)]['balance'] for n in (1,2,3)}==old_balances
    assert stats['4']['name']==managed['setName4'] and stats['4']['balance'] is None
    no_admin_export(w.op('export'))
    w.shot('upgraded-profile');w.b.navigate('about:blank');w.b.restart(in_app=True);w.install(new);first_visit_before_editor();after=w.settings()
    assert after['workspace']['revision']==0
    stats=w.statistics()['native']
    assert {n:stats[str(n)]['balance'] for n in (1,2,3)}==old_balances
    expect_all_blocked('/website/gate.html')
    no_admin_export(w.op('export'))
    print('PASS Classic/new decisions and same-profile Firefox restart: allowance debit, active lockdown, administrator rule and timer identity',flush=True)
    w.b.navigate(w.root+'options.html');until(lambda:w.css('#setName1').is_displayed(),'advanced editor not available')
    name=w.css('#setName1');name.clear();name.send_keys('Renamed allowance');w.click('#saveOptions')
    until(lambda:w.op('classic-read')['base']==1,'advanced rename did not commit')
    after=w.settings();assert after['workspace']['config']['rules'][0]['name']=='Renamed allowance' and w.statistics()['native']['1']['balance']==300
    w.b.navigate(w.root+'override.html');assert w.op('override-targets')==['Classic exception']
    print('PASS advanced editor renamed the same rule without minting time; override lists the explicitly opted-in restriction',flush=True)
    w.b.navigate(w.root+'options.html');until(lambda:w.css('#setName1').is_displayed(),'advanced editor not loaded')
    w.click('#tabGeneral a')
    backup=w.b.execute_script('return JSON.stringify(window.wrappedJSObject.compileExportOptions(false));')
    no_admin_export(backup)
    backup={k:v for k,v in json.loads(backup).items() if not k.startswith('timerId')}
    backup['setName1']='Imported allowance'
    # Import is intentionally unavailable while an administrator locks any
    # slot. Withdraw the synthetic policy before exercising the original
    # pre-ID file import, without replacing the disposable user's profile.
    assert not w.css('#importFile').is_enabled()
    w.b.navigate('about:blank');w.install(unmanaged)
    w.b.navigate(w.root+'options.html')
    until(lambda:w.css('#setName1').is_displayed() and w.css('#importFile').is_enabled(),'file importer stayed locked after policy withdrawal')
    w.click('#tabGeneral a')
    with tempfile.TemporaryDirectory() as tmp:
        file=Path(tmp)/'classic-before-timer-ids.json';file.write_text(json.dumps(backup),encoding='utf-8')
        w.css('#importFile').send_keys(str(file));w.click('#importOptions')
        until(lambda:w.css('#alertImportSuccess').is_displayed(),'Classic options were not imported')
        w.click('.ui-dialog[aria-describedby="alertImportSuccess"] .ui-dialog-buttonpane button')
        w.click('#saveOptions')
        until(lambda:w.op('classic-read')['base']==2,'Classic backup did not save')
    imported=w.settings();limit=next(r for r in imported['workspace']['config']['rules'] if r['name']=='Imported allowance')
    assert limit['id']==rule['id'] and limit['timer']['id']==raw['timerId1']
    assert w.statistics()['native']['1']['balance']==300
    print('PASS pre-ID backup imported and saved through the Classic file picker: same timer, 5 of 40 minutes remaining',flush=True)

    before=w.op('load')['workspace']['config']
    w.commit(lambda c:c.update(rules=[r for r in c['rules'] if r['id']!=rule['id']]))
    w.tab(w.root+'stats.html')
    row="//tr[td[normalize-space(.)='Imported allowance (archived)']]"
    def cell(suffix):return w.b.find_element(By.XPATH,row+suffix)
    until(lambda:cell('/td[3]').text=='00:35:00','Statistics did not render the retained total')
    cell('//button').click()
    until(lambda:cell('/td[3]').text=='00:00:00','Restart did not clear the archived row')
    w.b.close();w.edit()
    w.op('commit',base=w.op('load')['workspace']['revision'],draft=before)
    stats=w.statistics()
    assert stats['native']['1']['balance']==300 and next(r for r in stats['rows'] if r['id']==rule['id'])['total']==0
    print('PASS Statistics resets the visible archived row; restoring the restriction keeps 5 of 40 minutes and zero lifetime usage.',flush=True)

    # The exhausted advanced timer keeps its debit and uses the single native
    # gate on new visits, including fractional-hour offset edits.
    w.b.navigate(w.root+'options.html')
    until(lambda:w.css('#setName1').is_displayed(),'advanced editor not loaded')
    expect_blocked('/website/gate.html')
    scope=w.op('classic-read')
    w.op('classic-save',base=scope['base'],options={**scope['options'],'clockOffset':'15'},allowLossy=True)
    expect_blocked('/website/gate.html')
    assert w.statistics()['native']['2']['balance']==0
    scope=w.op('classic-read')
    w.op('classic-save',base=scope['base'],options={**scope['options'],'clockOffset':'0','allowOverride2':False},allowLossy=True)
    expect_blocked('/website/gate.html')
    scope=w.op('classic-read')
    w.op('classic-save',base=scope['base'],options={**scope['options'],'clockOffset':'15'},allowLossy=True)
    expect_blocked('/website/gate.html')
    assert w.statistics()['native']['2']['balance']==0
    print('PASS exhausted allowance uses the native gate before and after advanced offset and override edits',flush=True)
    # Clock changes would affect the administrator’s schedule too. Exercise
    # the original offset edits before policy returns, then confirm that
    # reapplying policy neither drops the user’s lockdown nor exports policy.
    w.b.navigate('about:blank');w.install(new);w.settings()
    expect_all_blocked('/website/gate.html')
    no_admin_export(w.op('export'))


def classic_general_lock(w,port):
    w.settings()
    classic=w.tab(w.root+'options.html')

    def ready():
        until(lambda:w.css('#setName1').is_displayed() and w.css('#saveOptions').is_enabled(),
              'Classic editor did not initialize')

    def reach(minute):
        w.edit()
        w.reach(CLOCK.replace(minute=minute))
        w.b.switch_to_window(classic)

    def read():
        return w.op('classic-read')

    def rename(value):
        field=w.css('#setName1')
        assert field.is_enabled()
        field.clear();field.send_keys(value)

    def saved_after(base):
        def observed():
            current=read()
            return current if current['base']==base+1 else None
        return until(observed,'Classic save did not commit a new version')['options']

    ready()
    scope=read()
    # The saved legacy access hours are valid but not in the Classic editor's
    # canonical order. A set-only save must not rewrite those disabled hours.
    access_hours='1600-1630, 1530-1600'
    site=f'127.0.0.1:{port}/classic-general-lock'
    w.op('classic-save',base=scope['base'],allowLossy=True,
         options=dict(numSets='1',timerId1=scope['options']['timerId1'],setName1='General lock schedule',
                      sites1=site,times1='1010-1020,1030-1040',days1=[True]*7,
                      activeBlock1=True,prevGenOpts1=True,apt=access_hours,lockdownHours='1',lockdownMins='30'))
    reach(11)
    w.b.refresh();ready()
    locked=read()
    assert locked['generalLocked'] and not locked['lockedSets']
    assert locked['options']['simplified'] is True and locked['options']['apt']==access_hours
    tab=w.api('return (await api.tabs.create({url:args[0],active:false})).id;',f'http://{site}')
    w.wait_gate(tab,True)
    w.api('await api.tabs.remove(args[0]);',tab)

    assert w.css('#fullOpts1').is_displayed() and not w.css('#showAdvOpts1').is_displayed()
    w.click('#fullOpts1')
    assert w.css('#showAdvOpts1').is_displayed()
    w.click('#tabGeneral a')
    assert not w.css('#accessPreventTimes').is_enabled()
    w.click('#tabBlockSet1 a')
    w.click('#showAdvOpts1')
    assert w.css('#prevGenOpts1').is_selected() and not w.css('#prevOpts1').is_selected()
    rename('Renamed during General lock')
    w.click('#saveOptions')
    saved=saved_after(locked['base'])
    assert saved['setName1']=='Renamed during General lock'
    assert saved['simplified'] is True and saved['apt']==access_hours
    assert (saved['lockdownHours'],saved['lockdownMins'])==('1','30')

    # An editor opened before the next lock must not silently discard
    # General edits, even if a set-only save would be allowed at that time.
    reach(21)
    w.b.refresh();ready()
    assert not read()['generalLocked'] and w.css('#fullOpts1').is_displayed()
    w.click('#fullOpts1')
    rename('Renamed in the retained draft')
    w.click('#tabGeneral a')
    assert w.css('#timerBadge').is_displayed() and w.css('#timerBadge').is_selected()
    w.click('#timerBadge')
    reach(31)
    assert read()['generalLocked']
    until(lambda:not w.css('#timerBadge').is_enabled(),'General inputs stayed editable after the lock began')
    w.click('#saveOptions')
    rejection=until(lambda:w.b.switch_to_alert().text,'Classic save did not reject edits after the lock started')
    assert 'A blocking classic set protects these settings' in rejection
    w.b.switch_to_alert().accept()
    until(lambda:w.css('#saveOptions').is_enabled(),'Classic save did not return to the draft')
    current=read()
    assert current['base']==locked['base']+1 and current['options']['timerBadge'] is True
    assert current['options']['setName1']=='Renamed during General lock'
    assert not w.css('#timerBadge').is_selected() and w.css('#simpOptsGen').is_displayed()

    reach(41)
    until(lambda:w.css('#timerBadge').is_enabled(),'General inputs did not reopen with the draft')
    w.click('#saveOptions')
    saved=saved_after(current['base'])
    assert saved['setName1']=='Renamed in the retained draft'
    assert saved['timerBadge'] is False and saved['simplified'] is False and saved['apt']=='1530-1630'
    w.b.refresh();ready()
    assert w.css('#simpOpts1').is_displayed() and w.css('#showAdvOpts1').is_displayed()
    print('PASS Classic General lock permits local disclosure and set saves, rejects pending General edits, and preserves unlocked preference saves.',flush=True)

    def protect(surface):
        w.edit()
        w.commit(lambda c:c.update(protection=dict(enabled=True,surfaces=[surface],
                 windows=[dict(days=list(range(7)),start='10:50',end='11:00')])))
        w.b.switch_to_window(classic)
        w.b.refresh();ready()

    protect('general')
    locked=read()
    assert locked['generalLocked'] and not locked['lockedSets']
    w.click('#simpOpts1')
    rename('Set editable outside the General window')
    w.click('#saveOptions')
    saved=saved_after(locked['base'])
    assert saved['setName1']=='Set editable outside the General window' and saved['simplified'] is False
    # A downloaded list is in source order, even when the editor is set to
    # sort on Save. A General-only save must not rearrange a protected set.
    listed=read()
    raw=listed['options']
    raw['sitesURL1']='data:text/plain,z.example%20a.example'
    raw['sortSites1']=True
    w.op('classic-save',base=listed['base'],options=raw,refreshIds=[raw['timerId1']],allowLossy=True)
    for surface in ('sites','groups'):
        protect(surface)
        assert not w.css('#setName1').is_enabled()
        w.click('#tabGeneral a')
        assert w.css('#timerBadge').is_enabled()
        assert not w.css('#matchSubdomains').is_enabled() and not w.css('#numSets').is_enabled()
        current=read()
        assert current['options']['sites1']=='z.example a.example'
        if surface=='sites':
            w.click('#timerBadge')
            w.click('#saveOptions')
            saved=saved_after(current['base'])
            assert saved['timerBadge'] is True and saved['sites1']=='z.example a.example'
    w.click('#tabBlockSet1 a')
    reach(50)
    until(lambda:w.css('#setName1').is_enabled(),'scheduled set inputs did not reopen in the same tab')
    rename('Staged before the closing boundary')
    reach(59)
    w.edit();w.reach(CLOCK.replace(hour=11,minute=0));w.b.switch_to_window(classic)
    until(lambda:not w.css('#setName1').is_enabled(),'scheduled set inputs did not lock in the same tab')
    assert w.css('#setName1').get_property('value')=='Staged before the closing boundary'
    assert read()['options']['setName1']==current['options']['setName1']
    print('PASS scheduled General protection keeps disclosure local, and protected set controls reopen on schedule.',flush=True)


def main():
    cases=['fresh','upgrade','gates','shared-wait','navigation','resume-route','classic-general-lock','gate-history','playback-warning','repeat-break','recovery-gate','voluntary-break']
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--firefox',required=True);p.add_argument('--screenshots',type=Path);p.add_argument('--baseline',default='74010bc6af20c4a12e919968efe8c52e73bd6bfd');p.add_argument('--case',choices=[*cases,'both','all'],default='all');args=p.parse_args()
    with tempfile.TemporaryDirectory() as temp,ThreadingHTTPServer(('127.0.0.1',0),Media) as server,ExitStack() as cleanup:
        Thread(target=server.serve_forever,daemon=True).start();cleanup.callback(server.shutdown);new=Path(temp)/'website.xpi';old=Path(temp)/'classic.xpi';package(new)
        if args.case in ('all','both','upgrade'):
            port=server.server_port
            managed={'setName4':'Administrator managed schedule','sites4':f'127.0.0.1:{port}/administrator','blockRE4':rf'^http://127\.0\.0\.1:{port}/administrator(?:[/?#]|$)','times4':'0000-2400','days4':[True]*7,'activeBlock4':True,'timerId4':'44444444-4444-4444-8444-444444444444'}
            upgrade_build=Path(temp)/'website-upgrade.xpi'
            package(old,args.baseline,managed=managed);package(upgrade_build,managed=managed)
        for case in {'both':['fresh','upgrade'],'all':cases}.get(args.case,[args.case]):
            prefs={'media.autoplay.default':5,'media.autoplay.blocking_policy':1} if case in ('fresh','resume-route') else {}
            if case=='resume-route':prefs['media.play-stand-alone']=True
            browser=Marionette(bin=args.firefox,port=0,headless=True,app_args=['--remote-allow-system-access'],prefs=prefs,gecko_log='-')
            try:
                print('Firefox',browser.start_session()['browserVersion'],case,flush=True);browser.set_window_rect(width=1280,height=960);w=Walk(browser,args.screenshots)
                if case=='fresh':w.install(new);fresh(w,server.server_port)
                elif case=='gates':w.install(new);w.settings();gates(w,server.server_port)
                elif case=='shared-wait':shared_wait(w,server.server_port,new)
                elif case=='navigation':w.install(new);navigation(w,server.server_port)
                elif case=='resume-route':w.install(new);resume_route(w,server.server_port)
                elif case=='playback-warning':w.install(new);playback_warning(w,server.server_port)
                elif case=='repeat-break':w.install(new);repeat_break(w,server.server_port)
                elif case=='recovery-gate':w.install(new);recovery_gate(w,server.server_port)
                elif case=='voluntary-break':w.install(new);voluntary_break(w,server.server_port)
                elif case=='gate-history':w.install(new);gate_history(w,server.server_port)
                elif case=='classic-general-lock':w.install(new);classic_general_lock(w,server.server_port)
                else:upgrade(w,old,upgrade_build,new,server.server_port,managed)
            finally:
                browser.cleanup()

if __name__=='__main__':main()
