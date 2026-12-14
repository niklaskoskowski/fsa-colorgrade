"""UI-Test im echten Chromium mit Mock-Bridge: python3 tests/ui_test.py"""
import functools, http.server, json, threading, sys
from playwright.sync_api import sync_playwright

ROOT = __file__.rsplit('/tests/', 1)[0]
Handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
Handler.log_message = lambda *a: None
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 8765), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()

MOCK = r"""
(() => {
  const profiles = [{id:'sony_fx5',label:'Sony FX5'},{id:'canon_c50',label:'Canon EOS C50'},{id:'rec709',label:'Rec.709 (kein Log)'}];
  const settings = { mode:'konservativ', strength:0.8, wbMode:'match', exposureTarget:0.42, deadbandStops:0.15, wbNeutralBlend:0.35,
    skinWeight:0.5, satMatch:true, sampleFps:2, maxSamplesPerClip:16, dynamicStops:1, wbDriftThreshold:0.15, proxyWidth:640,
    applyInputColorSpace:true, pipeline:'groups', contrastMode:'fit', satMethod:'hsv', assignGroups:true, sceneReferredAnalysis:true, nodes:{exp:'EXP',bal:'BAL',contrast:'CONTRAST',sat:'SAT',look:'LOOK'}, setClipColors:true, setMarkers:true, look:{preset:'summer_track', intensity:75}, profiles };
  const items = [
    {id:'a', status:'pending', name:'C0001.MP4 – Boxengasse Totale mit sehr langem Namen zum Testen', fileName:'C0001.MP4', track:1, start:0, end:125, camera:'sony_fx5', cameraLabel:'Sony FX5'},
    {id:'b', status:'pending', name:'A001C002.MP4', fileName:'A001C002.MP4', track:1, start:125, end:250, camera:'canon_c50', cameraLabel:'Canon EOS C50'},
    {id:'c', status:'unknown', name:'DJI_0001.MP4', fileName:'DJI_0001.MP4', track:2, start:0, end:50, camera:null, cameraLabel:'Unbekannt'},
    {id:'d', status:'notemplate', name:'MVI_0001.MP4', fileName:'MVI_0001.MP4', track:1, start:250, end:300, camera:'canon_c50', cameraLabel:'Canon'},
  ];
  const measured = {};
  window.__saved = [];
  const data = () => ({ project:'Testprojekt', timeline:'Main', fps:25, managed:false, pipeline:'groups', missingGroups:['RWG'], warnings:['Color Groups fehlen im Projekt: RWG'], templatePath:'/x/AutoGrade_Template.drx', items });
  window.ag = {
    onProgress: () => {},
    invoke: async (ch, ...a) => {
      switch (ch) {
        case 'getSettings': return settings;
        case 'saveSettings': Object.assign(settings, a[0]); return settings;
        case 'connect': return true;
        case 'scan': return data();
        case 'checkProject': return { groups:[{name:'C-Log2',pre:1,post:1,clips:3}], checks: [{key:'colorScienceMode', want:'davinciYRGB', have:'davinciYRGB', ok:true}] };
        case 'prepareAnalysis': return { proxyUrl:'/tests/tmp/proxy.mp4', fps:25, markIn:0, skipped:['d'],
          settings:{ sampleFps:2, maxSamplesPerClip:16, dynamicStops:1, wbDriftThreshold:0.15 },
          clips:[{id:'a', name:'C0001', intervals:[[0,125]]},{id:'b', name:'A001C002', intervals:[[100,250]]}] };
        case 'saveMeasurements': for (const b of a[0]) { measured[b.id] = b; window.__saved.push(b); } return true;
        case 'applyCorrections':
          for (const it of items) { const m = measured[it.id]; if (!m) continue;
            it.m = m.m; it.thumb = m.thumb; it.status = m.m.dynamic ? 'dynamic' : m.m.drifting ? 'drift' : 'ok';
            it.group = 'C-Log2'; it.corr = { contrast: 1.17, power: 0.85, pivot: 0.34, exposureStops: 0.42, wbGains: [-0.05, 0.01, 0.06], saturation: 1.03, notes: ['Lichter zurückgeholt'] }; }
          return data();
        default: return null;
      }
    },
  };
})();
"""

ok = True
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--autoplay-policy=no-user-gesture-required'])
    for w, h in [(1120, 820), (780, 700)]:
        pg = b.new_page(viewport={'width': w, 'height': h})
        errors = []
        pg.on('pageerror', lambda e: errors.append(str(e)))
        pg.on('console', lambda m: m.type == 'error' and errors.append(m.text))
        pg.add_init_script(MOCK)
        pg.goto('http://127.0.0.1:8765/renderer/index.html')
        pg.wait_for_selector('.row-clip')
        pg.click('#btnAnalyzeNew')
        pg.wait_for_function('window.__saved.length === 2', timeout=60000)
        pg.wait_for_function("!document.querySelector('#progress') || document.querySelector('#progress').hidden", timeout=20000)
        saved = pg.evaluate('window.__saved.map(x => ({id:x.id, ok:x.m.ok, n:x.m.samples, lum:x.m.lum, dyn:x.m.dynamic, range:x.m.expRange, thumb: !!x.thumb}))')
        print(w, 'saved', json.dumps(saved))
        sw = pg.evaluate('[document.documentElement.scrollWidth, document.documentElement.clientWidth]')
        print(w, 'scrollWidth/clientWidth', sw)
        if sw[0] > sw[1]: ok = False; print('!! horizontaler Scroll')
        pg.screenshot(path=f'{ROOT}/tests/tmp/clips_{w}.png', full_page=True)
        pg.click('.tabs button[data-tab=look]')
        pg.wait_for_timeout(500)
        pg.screenshot(path=f'{ROOT}/tests/tmp/look_{w}.png')
        pg.click('.tabs button[data-tab=settings]')
        pg.screenshot(path=f'{ROOT}/tests/tmp/settings_{w}.png', full_page=True)
        sw = pg.evaluate('[document.documentElement.scrollWidth, document.documentElement.clientWidth]')
        if sw[0] > sw[1]: ok = False; print('!! horizontaler Scroll (settings)')
        real = [e for e in errors if 'mediapipe' not in e.lower() and 'tflite' not in e.lower() and '404' not in e]
        print(w, 'errors', real)
        if real: ok = False
        if not (saved[0]['ok'] and saved[1]['dyn'] and not saved[0]['dyn'] and saved[0]['thumb']): ok = False
        pg.close()
    b.close()
srv.shutdown()
print('UI OK' if ok else 'UI FEHLER')
sys.exit(0 if ok else 1)
