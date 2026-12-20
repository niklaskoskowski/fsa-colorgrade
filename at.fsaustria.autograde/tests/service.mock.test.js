/* Ablauftest gegen ein Mock-Resolve: node tests/service.mock.test.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-home-'));
process.env.HOME = HOME;
os.homedir = () => HOME;

const R = require('../lib/resolve');
const store = require('../lib/store');
const service = require('../lib/service');
const A = require('../lib/analyze');
const D = require('../lib/drx');

/** Echter Resolve-Grade (Capture) mit den Nodes des FSA-Baums: Node 1 der Capture, vervielfacht und beschriftet. */
function makeGradeXml(labels) {
  const xml = fs.readFileSync(path.join(__dirname, 'fixtures', 'drx', 'blur-key-motionfx.drx'), 'utf8');
  const raw = D.readClipBody(xml);
  const root = D.decode(raw), g = root.find((x) => x.field === 1 && x.wire === 2);
  const graph = D.decode(g.value);
  const at = graph.findIndex((x) => x.field === 7);
  const base = D.decode(graph[at].value).filter((x) => ![1, 2, 6].includes(x.field));
  const nodes = labels.map((l, i) => ({ field: 7, wire: 2, value: D.encode([
    { field: 1, wire: 0, value: BigInt(i + 2) }, { field: 2, wire: 0, value: BigInt(i + 1) },
    ...base.filter((x) => x.field < 6), { field: 6, wire: 2, value: Buffer.from(l) }, ...base.filter((x) => x.field > 6),
  ]) }));
  graph.splice(at, 1, ...nodes);
  g.value = D.encode(graph);
  return D.writeClipBody(xml, D.encode(root));
}

const TREE = ['NR', 'EXP', 'BAL', 'CONTRAST', 'SAT', 'TEMP', 'TRIM', 'LOOK', 'FINAL'];
function makeGraph(labels) {
  const luts = {}, enabled = {};
  const api = {
    labels, luts, enabled,
    GetNumNodes: async () => labels.length,
    GetNodeLabel: async (i) => labels[i - 1],
    SetLUT: async (i, p) => { if (!fs.existsSync(p)) return false; luts[i] = p; return true; },
    GetLUT: async (i) => luts[i] || '',
    SetNodeEnabled: async (i, e) => { enabled[i] = e; return true; },
    GetToolsInNode: async () => [],
    ApplyGradeFromDRX: async (f) => {
      const txt = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      if (/<pClipFullVer>/.test(txt) && api.owner) { api.owner.gradeXml = txt; api.applied.push(txt); return true; }
      labels.splice(0, labels.length, ...TREE); return true;
    },
    applied: [],
  };
  return api;
}
const postLog = [];
function makeGroup(name) {
  const post = makeGraph(['']), pre = makeGraph(['']);
  const orig = post.SetNodeEnabled;
  post.SetNodeEnabled = async (i, e) => { postLog.push(`${name}:${e}`); return orig(i, e); };
  return { name, post, GetName: async () => name, pre, GetPreClipNodeGraph: async () => pre, GetPostClipNodeGraph: async () => post, GetClipsInTimeline: async () => [] };
}
const groups = ['C-Log2', 'C-Log3', 'S-Log3_cine'].map(makeGroup);
groups[0].pre.luts[1] = 'Felix/eigener_CST.cube'; // schon von Hand eingerichtet → darf nicht überschrieben werden

function makeItem(id, start, end, file, meta, labels) {
  const graph = makeGraph(labels);
  let it;
  const props = { 'File Name': file, 'File Path': `/media/${file}`, 'Video Codec': 'H.265' };
  const mpi = { GetUniqueId: async () => `mpi-${id}`, GetClipProperty: async (k) => (k ? props[k] : props), SetClipProperty: async () => true, GetMetadata: async () => meta };
  it = {
    cdl: {}, graph, color: null, group: null, gradeXml: null, start, end,
    GetMediaPoolItem: async () => mpi, GetStart: async () => start, GetEnd: async () => end,
    GetUniqueId: async () => id, GetName: async () => file, GetClipEnabled: async () => true,
    GetNodeGraph: async () => graph, GetSourceStartFrame: async () => 0,
    versions: ['Version 1'], version: 'Version 1',
    GetVersionNameList: async () => it.versions, GetCurrentVersion: async () => ({ versionName: it.version, versionType: 0 }),
    AddVersion: async (n) => { it.versions.push(n); it.version = n; return true; },
    LoadVersionByName: async (n) => { if (!it.versions.includes(n)) return false; it.version = n; return true; },
    GetColorGroup: async () => it.group, AssignToColorGroup: async (g) => { it.group = g; return true; },
    SetCDL: async (o) => { it.cdl[o.NodeIndex] = o; return true; },
    SetClipColor: async (c) => { it.color = c; return true; }, ClearClipColor: async () => { it.color = null; return true; },
  };
  graph.owner = it;
  return it;
}
const items = [
  makeItem('i1', 86400, 86500, 'C0001.MP4', { 'Camera Type': 'ILME-FX5' }, [...TREE]),
  makeItem('i2', 86500, 86600, 'A_0001C059A260728_174153Z1_CANON.MXF', {}, [...TREE]),
  makeItem('i3', 86600, 86700, 'MVI_0001.MP4', {}, ['']),
  makeItem('i4', 86700, 86800, 'B004_B032_073067_001.R3D', {}, [...TREE]), // Gruppe RWG fehlt
  makeItem('i5', 86800, 86900, 'foo.mov', {}, [...TREE]),                   // unbekannt
];
const overlay = makeItem('o1', 86450, 86470, 'C0002.MP4', { 'Camera Type': 'ILCE-7SM3' }, [...TREE]);

// Gallery: Export schreibt Bild + Begleit-.drx; Format "drx" gibt es laut Doku nicht
const mkAlbum = (name, stills) => { const album = {
  name, stills,
  GetStills: async () => stills, GetLabel: async (st) => st.label,
  ExportStills: async (list, dir, prefix, format) => {
    if (format === 'drx') {
      if (!album.drxExport) return false; // ältere Resolve-Versionen: kein drx-Export
      list.forEach((st, i) => { if (st.item && st.item.gradeXml) fs.writeFileSync(path.join(dir, `${prefix}_1.${i + 1}.1.drx`), st.item.gradeXml); });
      return true;
    }
    list.forEach((st, i) => {
      fs.writeFileSync(path.join(dir, `${prefix}_1.${i + 1}.1.${format}`), 'img');
      fs.writeFileSync(path.join(dir, `${prefix}_1.${i + 1}.1.drx`), `<Gallery>${st.labels.map((l) => `<Label>${l}</Label>`).join('')}</Gallery>`);
    });
    return true;
  },
  DeleteStills: async () => true,
  }; return album; };
const powerGrades = mkAlbum('PowerGrade 1', []);
const current = mkAlbum('Stills 1', [{ label: 'Look Test', labels: ['Look'] }]);
const gallery = {
  GetGalleryPowerGradeAlbums: async () => [powerGrades], GetGalleryStillAlbums: async () => [current],
  GetCurrentStillAlbum: async () => current, GetAlbumName: async (a) => a.name,
};
const markers = {};
const ps = { colorScienceMode: 'davinciYRGB', colorSpaceTimeline: 'Rec.709 Gamma 2.4', timelineFrameRate: '25', timelineResolutionWidth: '3840', timelineResolutionHeight: '2160' };
let page = 'edit';
const timeline = {
  GetName: async () => 'Main', GetTrackCount: async () => 2, GetIsTrackEnabled: async () => true,
  GetItemListInTrack: async (_t, n) => (n === 1 ? items : [overlay]),
  GetSetting: async (k) => ps[k], GetStartFrame: async () => 86400, GetMarkers: async () => markers,
  AddMarker: async (f, color, name, note, d, cd) => { markers[f] = { color, name, customData: cd }; return true; },
  DeleteMarkerAtFrame: async (f) => { delete markers[f]; return true; },
  GetCurrentVideoItem: async () => itemAtPlayhead(),
  GrabStill: async () => ({ label: '', labels: TREE, item: itemAtPlayhead() }),
  tc: '01:00:00:00', tcLog: [],
  GetCurrentTimecode: async () => timeline.tc, SetCurrentTimecode: async (tc) => { timeline.tc = tc; timeline.tcLog.push(tc); return true; },
};
function itemAtPlayhead() {
  const [h, m, sec, f] = timeline.tc.split(':').map(Number);
  const fr = ((h * 60 + m) * 60 + sec) * 25 + f;
  const top = [overlay, ...items].find((x) => x.start <= fr && fr < x.end);
  return top ? top.item || top : items[0];
}
const project = {
  GetName: async () => 'Testprojekt', GetCurrentTimeline: async () => timeline,
  GetSetting: async (k) => ps[k], SetSetting: async (k, v) => { ps[k] = v; return true; },
  GetColorGroupsList: async () => groups, AddColorGroup: async (n) => { const g = makeGroup(n); groups.push(g); return g; },
  GetMediaPool: async () => ({ GetRootFolder: async () => ({ GetName: async () => 'Master', GetClipList: async () => [], GetSubFolderList: async () => [] }) }),
  RefreshLUTList: async () => true,
  GetGallery: async () => gallery,
};
R._setResolveForTests({ GetProjectManager: async () => ({ GetCurrentProject: async () => project }), GetCurrentPage: async () => page, OpenPage: async (p) => { page = p; return true; } });
let rs = null, postDuringRender = null;
R.renderProxy = async (_p, _t, o) => {
  rs = o; postDuringRender = groups.map((g) => g.post.enabled[1]);
  fs.mkdirSync(o.dir, { recursive: true });
  const f = path.join(o.dir, `${o.name}.mp4`); fs.writeFileSync(f, 'x'); return f;
};

(async () => {
  store.saveSettings({ lutDir: path.join(HOME, 'LUT', 'AutoGrade') });
  let s = await service.scan();
  const by = () => Object.fromEntries(s.items.map((x) => [x.id, x]));
  assert.strictEqual(items[0].group.name, 'S-Log3_cine');
  assert.strictEqual(items[1].group.name, 'C-Log2');
  assert.strictEqual(items[2].group.name, 'C-Log3');
  assert.strictEqual(by().i1.status, 'pending');
  assert.strictEqual(by().i3.status, 'pending');
  assert.strictEqual(by().i3.compact, true, 'unberührter Clip ohne Vorlage → Kompaktmodus');
  assert.strictEqual(by().i4.status, 'nogroup');
  assert.strictEqual(by().i5.status, 'unknown');
  assert.deepStrictEqual(s.missingGroups, ['RWG']);
  assert.deepStrictEqual(by().i1.visible, [[86400, 86450], [86470, 86500]]);
  console.log('✓ Scan: Kameras → Color Groups, fehlende Gruppe erkannt, Sichtbarkeit');

  const setup = await service.autoSetup();
  s = setup.data;
  const rep = Object.fromEntries(setup.groups.map((g) => [g.name, g]));
  assert(rep.RWG.created && rep.RWG.pre === 'DCTL' && rep.RWG.post === 'DCTL');
  for (const g of ['Rec.709', 'sRGB', 'GoPro', 'V-Log', 'AWG4', 'S-Log3']) assert(rep[g] && rep[g].created, `Gruppe ${g} immer anlegen`);
  assert(/keine Formel/.test(rep.GoPro.pre));
  assert.deepStrictEqual(setup.data.absentGroups, []);
  assert.strictEqual(rep['C-Log2'].pre, 'vorhanden (nicht verändert)');
  assert.strictEqual(groups[0].pre.luts[1], 'Felix/eigener_CST.cube');
  assert(/AutoGrade_CAM_C-Log3_to_DWG\.dctl$/.test(groups[1].pre.luts[1]));
  assert(/AutoGrade_DWG_to_Rec709_G24\.dctl$/.test(groups[1].post.luts[1]));
  assert(fs.readFileSync(groups.find((g) => g.name === 'RWG').pre.luts[1], 'utf8').includes('__DEVICE__ float3 transform'));
  assert.strictEqual(ps.colorSpaceTimeline, 'DaVinci WG/Intermediate');
  assert.strictEqual(items[3].group.name, 'RWG');
  assert.strictEqual(by().i4.status, 'pending');
  assert.strictEqual(setup.template.found, false, 'Gallery enthält noch keinen Node-Baum');
  console.log('✓ Auto-Setup: Projekt, Gruppen anlegen, Pre-/Post-Clip per DCTL, Handarbeit bleibt unangetastet');

  // Kompaktmodus: ohne Node-Baum landet alles als eine CDL in Node 1
  await service.prepareAnalysis(['i3']);
  assert.strictEqual(items[2].cdl['1'].Offset, '0 0 0');
  {
    const W = 64, H = 36, d = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { d[i * 4] = 0.3 * 1.04 * 255; d[i * 4 + 1] = 0.3 * 255; d[i * 4 + 2] = 0.3 * 0.96 * 255; d[i * 4 + 3] = 255; }
    const m = A.analyzeFrame(d, W, H, []);
    await service.saveMeasurements([{ id: 'i3', m: A.aggregateClip([0, 5, 10].map((f) => ({ frame: 86600 + f, m })), { dynamicStops: 1, wbDriftThreshold: 0.15 }) }]);
  }
  s = await service.applyCorrections();
  const cc = items[2].cdl['1'];
  assert(by().i3.status === 'ok' && new Set(cc.Offset.split(' ')).size === 3 && new Set(cc.Slope.split(' ')).size === 1, JSON.stringify(cc));
  console.log('✓ Kompaktmodus: Belichtung + Balance + Kontrast + Sättigung als eine CDL');

  // Felix' Weg: Node-Baum liegt als Still in der Gallery → Plugin findet und übernimmt ihn selbst
  powerGrades.stills.push({ label: '', labels: ['Irgendwas'] }, { label: '', labels: TREE });
  const found = await service.findTemplateInGallery();
  assert(found.found && found.verified === true && /PowerGrade 1\/2/.test(found.source), JSON.stringify(found));
  assert(fs.readFileSync(found.templatePath, 'utf8').includes('CONTRAST'));
  assert.strictEqual(fs.readdirSync(path.dirname(found.templatePath)).length, 1);
  const list = await service.listGalleryStills();
  assert(list.length === 3 && list[0].kind === 'PowerGrade');
  await service.useGalleryStill(list[1].id);
  // … oder als exportierte Datei: .dpx gewählt → gleichnamige .drx daneben wird genommen
  const exp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-exp-'));
  fs.writeFileSync(path.join(exp, 'NodeTree_1.1.1.dpx'), 'img');
  fs.writeFileSync(path.join(exp, 'NodeTree_1.1.1.drx'), '<Gallery><Label>EXP</Label><Label>BAL</Label><Label>CONTRAST</Label><Label>SAT</Label></Gallery>');
  assert.strictEqual((await service.useTemplateFile(path.join(exp, 'NodeTree_1.1.1.dpx'))).verified, true);
  await assert.rejects(service.useTemplateFile(path.join(exp, 'fehlt.dpx')).catch((e) => { throw e; }).then(() => {}, (e) => { assert(/keine gleichnamige|ENOENT|nicht gefunden/.test(e.message)); throw e; }));
  console.log('✓ Node-Baum aus der Gallery (automatisch gefunden) und aus exportierter .dpx/.drx');

  const tpl = await service.createTemplate();
  assert(fs.existsSync(tpl.templatePath) && tpl.hasLook);
  s = await service.scan();
  assert.strictEqual(by().i3.status, 'notemplate');
  console.log('✓ Template-Export (DRX) aus Standard-Node-Baum');

  const ids = s.items.filter((x) => ['pending', 'notemplate'].includes(x.status)).map((x) => x.id);
  const prep = await service.prepareAnalysis(ids);
  assert.strictEqual(prep.mode, 'scene');
  assert(postDuringRender.slice(0, 3).every((e) => e === false), 'Post-Clip während Render aus');
  const used = groups.filter((g) => ['C-Log2', 'C-Log3', 'S-Log3_cine', 'RWG'].includes(g.name));
  assert(used.length === 4 && used.every((g) => g.post.enabled[1] === true), 'Post-Clip danach wieder an');
  assert(prep.stills && Object.keys(prep.stills).length === ids.length && /^ag:\/\/app\/__still\/.+\.png$/.test(prep.stills.i1), JSON.stringify(prep.stills));
  assert.strictEqual(timeline.tc, '01:00:00:00', 'Playhead nach den Standbildern zurück');
  assert(timeline.tcLog.includes('00:57:37:00'), `Standbild in der Mitte des sichtbaren Bereichs: ${timeline.tcLog}`);
  assert(!fs.existsSync(path.join(HOME, 'Library', 'Application Support', 'AutoGrade', 'restore_post_clip.json')));
  assert.strictEqual(rs.markOut, 86799);
  assert.strictEqual(items[2].graph.labels[2], 'BAL', 'mit Vorlage bekommt auch der Kompakt-Clip den Node-Baum');
  assert.strictEqual(items[0].cdl['2'].Offset, '0 0 0');
  assert(/Identity/.test(items[0].graph.luts[8]));
  console.log('✓ Analyse-Vorbereitung: Template, Neutralisieren, szenenbezogenes Proxy (Post-Clip aus/an)');

  const mk = (lum, cast, dyn) => {
    const W = 64, H = 36, d = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { d[i * 4] = lum * cast[0] * 255; d[i * 4 + 1] = lum * 255; d[i * 4 + 2] = lum * cast[2] * 255; d[i * 4 + 3] = 255; }
    const m = A.analyzeFrame(d, W, H, []);
    const m2 = dyn ? A.analyzeFrame(d.map((v, i) => (i % 4 === 3 ? 255 : v * 0.25)), W, H, []) : m;
    return A.aggregateClip([m, m, m, m2, m2, m2].map((x, i) => ({ frame: 86400 + i * 10, m: x })), { dynamicStops: 1, wbDriftThreshold: 0.15 });
  };
  await service.saveMeasurements([
    { id: 'i1', m: mk(0.3, [1.03, 1, 0.97]), thumb: 'data:x' }, { id: 'i2', m: mk(0.45, [0.97, 1, 1.04]) },
    { id: 'i3', m: mk(0.5, [1, 1, 1], true) }, { id: 'i4', m: mk(0.4, [1, 1, 1]) }, { id: 'o1', m: mk(0.4, [1, 1, 1]) },
  ]);
  s = await service.applyCorrections();
  assert.strictEqual(by().i1.status, 'ok');
  assert.strictEqual(by().i3.status, 'dynamic');
  const c1 = items[0].cdl;
  // EXP im Linear-Node (Blueprint): Belichtung nur über Gain (Slope), kein Offset, alle Kanäle gleich
  assert(+c1['2'].Slope.split(' ')[0] > 1 && new Set(c1['2'].Slope.split(' ')).size === 1, 'EXP: Gain');
  assert(c1['2'].Offset.split(' ').every((v) => +v === 0), 'EXP: kein Offset');
  assert(c1['3'].Slope !== '1 1 1' && c1['3'].Offset === '0 0 0', 'BAL: nur Gain');
  assert(new Set(c1['4'].Slope.split(' ')).size === 1, 'CONTRAST: farbneutral');
  assert(new Set(c1['5'].Slope.split(' ')).size === 1 && c1['5'].Saturation === '1', 'SAT: HSV-Gain');
  assert(!c1['1'] && !c1['6'], 'NR/TEMP unangetastet');
  assert.strictEqual(items[0].color, 'Green');
  assert.strictEqual(items[2].color, 'Orange');
  assert.strictEqual(items[4].color, 'Purple');
  assert.strictEqual(Object.values(markers).length, 1);
  await service.applyCorrections();
  assert.strictEqual(Object.values(markers).length, 1);
  assert(items[0].version === 'AutoGrade' && items[0].versions.length === 2 && items[4].versions.length === 1, 'eigene Version nur bei bearbeiteten Clips');
  const ro = await service.restoreOriginal(['i1']);
  assert(ro.restored === 1 && items[0].version === 'Version 1');
  await service.applyCorrections();
  assert(items[0].version === 'AutoGrade' && items[0].versions.length === 2, 'vorhandene Version wird geladen, nicht doppelt angelegt');
  console.log('✓ Korrektur per CDL in EXP / BAL / CONTRAST / SAT, Clipfarben, Marker, eigene Grade-Version');

  store.saveSettings({ contrastMode: 'pivot', satMethod: 'cdl' });
  await service.applyCorrections();
  assert.strictEqual(items[0].cdl['4'].Power, '1.000000 1.000000 1.000000');
  assert(items[1].cdl['5'].Slope === '1 1 1');
  console.log('✓ Felix-strikt: nur Kontrast + Pivot; alternative Sättigung per CDL');

  s = await service.scan();
  assert(!s.items.some((x) => x.status === 'pending'));
  console.log('✓ Cache: analysierte Clips bleiben erledigt');

  const ab = await service.setAutoEnabled(false);
  assert(ab.clips >= 4 && items[0].graph.enabled[2] === false && items[0].graph.enabled[1] === undefined);
  await service.setAutoEnabled(true);
  assert.strictEqual(items[0].graph.enabled[5], true);
  console.log('✓ A/B: AUTO-Nodes aus/an');

  s = await service.setLocked('i1', true);
  const before = JSON.stringify(items[0].cdl);
  store.saveSettings({ strength: 0.3 });
  await service.applyCorrections();
  assert.strictEqual(JSON.stringify(items[0].cdl), before);
  console.log('✓ Gesperrte Clips bleiben unangetastet');

  const lr = await service.applyLook('summer_track', 75);
  assert(lr.applied >= 3 && /summer_track_75\.cube$/.test(items[1].graph.luts[8]));
  console.log('✓ Look-LUT im LOOK-Node');

  // Abgebrochener Lauf: Restore-Datei → Post-Clip wird beim nächsten Scan wieder eingeschaltet
  groups[0].post.enabled[1] = false;
  store.writeJson(path.join(store.ROOT, 'restore_post_clip.json'), [{ group: 'C-Log2', nodes: [1] }]);
  s = await service.scan();
  assert.strictEqual(groups[0].post.enabled[1], true);
  assert(s.warnings.some((w) => /unterbrochen/.test(w)));
  console.log('✓ Wiederherstellung nach Abbruch');

  const chk = await service.checkProject();
  assert(chk.groups.length >= 17 && chk.checks.every((c) => c.ok));
  assert((await service.fixProject()).every((r) => r.ok));
  s = await service.resetClip('i2');
  assert.strictEqual(items[1].cdl['3'].Slope, '1 1 1');
  console.log('✓ Diagnose, Reset');

  // ---------- Sicherheitsebene CST: unplausibles Bild → Rec.709-Gruppe, neu messen, markieren ----------
  const frame = (fn) => {
    const W = 64, H = 36, d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; const c = fn(x / W, y / H); d[i] = c[0] * 255; d[i + 1] = c[1] * 255; d[i + 2] = c[2] * 255; d[i + 3] = 255; }
    return A.analyzeFrame(d, W, H, []);
  };
  const agg = (m) => A.aggregateClip([0, 10, 20].map((f) => ({ frame: 86500 + f, m })), { dynamicStops: 1, wbDriftThreshold: 0.15 });
  const neon = frame((u, v) => (v < 0.4 ? [0, 1, 1] : u > 0.5 ? [1, 0.05, 0] : [0.3, 0.3, 0.3])); // wie Felix' Beispiel
  const normal = frame((u, v) => (v < 0.4 ? [0.6, 0.72, 0.85] : [0.32 + 0.1 * u, 0.33, 0.34]));
  s = await service.forgetAnalysis(['i2']);
  await service.saveMeasurements([{ id: 'i2', m: agg(neon) }]);
  let r = await service.applyCorrections();
  assert.deepStrictEqual(r.reanalyze, ['i2']);
  assert.strictEqual(items[1].group.name, 'Rec.709');
  assert.strictEqual(items[1].color, 'Violet');
  assert.strictEqual(r.items.find((x) => x.id === 'i2').status, 'pending');
  await service.saveMeasurements([{ id: 'i2', m: agg(normal) }]);
  r = await service.applyCorrections();
  let i2 = r.items.find((x) => x.id === 'i2');
  assert(!r.reanalyze.length && i2.status === 'check' && i2.flags.some((f) => f.code === 'cstFallback'), JSON.stringify(i2));
  assert(Object.values(markers).some((m) => m.name === 'AutoGrade: prüfen' && m.color === 'Red'));
  await service.saveMeasurements([{ id: 'i2', m: agg(neon) }]);
  r = await service.applyCorrections();
  i2 = r.items.find((x) => x.id === 'i2');
  assert(!r.reanalyze.length && items[1].group.name === 'Rec.709' && i2.flags.some((f) => f.code === 'cst' && /Auch in Rec\.709/.test(f.text)), 'kein Ping-Pong');
  s = await service.setCamera('i2', 'canon_c50');
  assert.strictEqual(items[1].group.name, 'C-Log2', 'Handauswahl schlägt Fallback');
  console.log('✓ CST-Sicherheitsebene: Rec.709-Fallback, Neumessung, Flag + Marker, kein Ping-Pong, Handauswahl gewinnt');

  // ---------- Highlights im EXP-Node ----------
  store.saveSettings({ strength: 0.8 });
  const blown = frame((u, v) => (v < 0.35 ? [1, 1, 1] : [0.4 + 0.1 * u, 0.4, 0.4]));
  await service.saveMeasurements([{ id: 'i2', m: agg(blown) }]);
  r = await service.applyCorrections();
  assert(/AutoGrade_HL_k\d+_a\d+\.cube$/.test(items[1].graph.luts[2]), `EXP-LUT ${items[1].graph.luts[2]}`);
  assert(fs.readFileSync(items[1].graph.luts[2], 'utf8').includes('LUT_1D_SIZE 1024'));
  assert(r.items.find((x) => x.id === 'i2').flags.some((f) => f.code === 'highlights'));
  await service.saveMeasurements([{ id: 'i2', m: agg(normal) }]);
  await service.applyCorrections();
  assert(/Identity/.test(items[1].graph.luts[2]), 'ohne Überstrahlen: Highlights-LUT wieder neutral');
  items[1].graph.luts[2] = '/Felix/eigene.cube';
  await service.saveMeasurements([{ id: 'i2', m: agg(blown) }]);
  r = await service.applyCorrections();
  assert.strictEqual(items[1].graph.luts[2], '/Felix/eigene.cube', 'fremde LUT bleibt');
  assert(r.items.find((x) => x.id === 'i2').corr.notes.some((n) => /fremde LUT/.test(n)));
  items[1].graph.luts[2] = '';
  console.log('✓ Highlight-Rolloff als 1D-LUT im EXP-Node, fremde LUT bleibt unangetastet');

  // ---------- Rauschen: Flag + NR-Vorlage ----------
  items[0].graph.labels[0] = 'NR';
  const nrTpl = await service.createTemplate('nr');
  assert(/NodeTree_NR\.drx$/.test(nrTpl.templatePath) && fs.existsSync(store.loadSettings().templatePath), 'beide Vorlagen bleiben');
  s = await service.setLocked('i1', false);
  s = await service.forgetAnalysis(['i1']);
  await service.prepareAnalysis(['i1']);
  const noisy = { ...agg(normal), noise: { ok: true, luma: 3.2, chroma: 2.4, blocks: 40 } };
  let drx = 0; const orig = items[0].graph.ApplyGradeFromDRX;
  items[0].graph.ApplyGradeFromDRX = async (f) => { drx++; assert(/NR\.drx$/.test(f)); return orig(f); };
  await service.saveMeasurements([{ id: 'i1', m: noisy }]);
  r = await service.applyCorrections();
  const i1 = r.items.find((x) => x.id === 'i1');
  const nf = i1.flags.find((f) => f.code === 'noise');
  assert(nf && nf.rec.moEst === 'Better' && nf.rec.frames === 3 && nf.rec.luma === 8, JSON.stringify(nf));
  assert(drx === 0 && !i1.flags.some((f) => f.code === 'nrApplied'), 'Baum kam nicht von AutoGrade → NR nur empfohlen');
  assert.strictEqual(items[0].color, 'Teal');
  // Clip, dessen Baum AutoGrade gesetzt hat (i3): NR-Variante wird angewendet, Korrektur danach gesetzt
  let nrUsed = null; const g3 = items[2].graph, o3 = g3.ApplyGradeFromDRX;
  g3.ApplyGradeFromDRX = async (f) => { nrUsed = f; return o3(f); };
  await service.saveMeasurements([{ id: 'i3', m: { ...noisy } }]);
  r = await service.applyCorrections();
  assert(/NR\.drx$/.test(nrUsed) && r.items.find((x) => x.id === 'i3').flags.some((f) => f.code === 'nrApplied'));
  assert(items[2].cdl['2'] && items[2].cdl['2'].Offset !== undefined, 'CDL nach der NR-Vorlage gesetzt');
  nrUsed = null;
  await service.applyCorrections();
  assert.strictEqual(nrUsed, null, 'NR-Vorlage nur einmal');
  console.log('✓ Rauschen: Flag mit NR-Empfehlung (Better, 3 Frames, niedriger Threshold), NR-Vorlage wo AutoGrade den Baum gesetzt hat');

  // ---------- Bilder → sRGB, 8 Bit → Rec.709 ----------
  const img = makeItem('i6', 86900, 86950, 'Sponsor_Logo.JPG', {}, [...TREE]);
  const cam8 = makeItem('i7', 86950, 87000, 'MVI_0042.MP4', {}, [...TREE]);
  (await cam8.GetMediaPoolItem()).GetClipProperty = async (k) => {
    const p = { 'File Name': 'MVI_0042.MP4', 'File Path': '/media/MVI_0042.MP4', 'Video Codec': 'H.264', 'Bit Depth': '8' };
    return k ? p[k] : p;
  };
  items.push(img, cam8);
  s = await service.scan();
  assert.strictEqual(img.group.name, 'sRGB');
  assert.strictEqual(cam8.group.name, 'Rec.709');
  assert(by().i7.flags.some((f) => f.code === 'eightBit' && /C-Log3/.test(f.text)));
  console.log('✓ Bilder immer sRGB, 8-Bit-„Log“ → Rec.709 mit Hinweis');

  // ---------- Regler über den Grade (.drx): Highlights im EXP, Temporal NR im NR ----------
  current.drxExport = true;
  items[1].gradeXml = makeGradeXml(TREE);
  items[1].graph.luts[2] = '';
  s = await service.forgetAnalysis(['i2']);
  await service.saveMeasurements([{ id: 'i2', m: { ...agg(blown), noise: { ok: true, luma: 2.4, chroma: 2.6, blocks: 30 } } }]);
  r = await service.applyCorrections();
  i2 = r.items.find((x) => x.id === 'i2');
  const g2 = D.readClipBody(items[1].gradeXml);
  const hl = D.nodeParams(g2, 'EXP', D.CT.PRIMARY)[D.P.HIGHLIGHTS];
  assert(hl && hl.f32 < 0 && i2.corr.highlights.via === 'regler' && i2.corr.highlights.slider === hl.f32, JSON.stringify(i2.corr));
  assert(!/AutoGrade_HL_/.test(items[1].graph.luts[2] || ''), 'mit Regler keine Ersatz-LUT');
  const nr = D.nodeParams(g2, 'NR', D.CT.MOTION);
  assert(nr[D.ME.FRAMES].varint === 6 && nr[D.ME.TEMPORAL_LUMA].f32 === 6 && nr[D.ME.TEMPORAL_CHROMA].f32 === 8, JSON.stringify(nr));
  assert(i2.flags.some((f) => f.code === 'nrApplied'));
  // alle anderen Nodes unverändert
  const origGrade = D.readClipBody(makeGradeXml(TREE));
  for (const l of ['BAL', 'CONTRAST', 'SAT', 'TEMP', 'FINAL']) {
    for (const ty of [1, 9, 15]) assert.deepStrictEqual(D.extractCorrector(g2, l, ty), D.extractCorrector(origGrade, l, ty), `${l}/${ty}`);
  }
  const nApplied = items[1].graph.applied.length;
  await service.applyCorrections();
  assert.strictEqual(items[1].graph.applied.length, nApplied, 'gleiche Werte → kein erneutes Anwenden');
  // Analyse: Highlights-Regler für die Messung auf 0, NR bleibt
  await service.forgetAnalysis(['i2']);
  await service.prepareAnalysis(['i2']);
  const gNeutral = D.readClipBody(items[1].gradeXml);
  assert(!D.nodeParams(gNeutral, 'EXP', D.CT.PRIMARY)[D.P.HIGHLIGHTS], 'Highlights für die Messung neutral');
  assert.strictEqual(D.nodeParams(gNeutral, 'NR', D.CT.MOTION)[D.ME.FRAMES].varint, 6);
  // Ganz dunkle Szene: EXP als Wheels – Offset R=G=B, Gain/Gamma Y=R=G=B, kein Lift, keine CDL im EXP
  const darkFrame = frame((u, v) => (v < 0.08 && u > 0.8 ? [0.62, 0.62, 0.62] : [0.01 + 0.25 * u * (1 - 0.6 * v), 0.01 + 0.25 * u * (1 - 0.6 * v), 0.01 + 0.25 * u * (1 - 0.6 * v)]));
  items[1].cdl['2'] = { NodeIndex: '2', Slope: 'unberührt' };
  await service.saveMeasurements([{ id: 'i2', m: agg(darkFrame) }]);
  r = await service.applyCorrections();
  const gd = D.readClipBody(items[1].gradeXml);
  const pe = D.nodeParams(gd, 'EXP', D.CT.PRIMARY);
  const vals = (ids) => ids.map((id) => (pe[id] ? pe[id].f32 : null));
  const gain4 = vals(D.WHEEL.GAIN), gamma4 = vals(D.WHEEL.GAMMA), off3 = vals(D.WHEEL.OFFSET);
  assert(gain4[0] > 1 && new Set(gain4).size === 1, `Gain Y=R=G=B: ${gain4}`);
  assert(gamma4.every((v) => v === null), `kein Gamma (EXP linear): ${gamma4}`);
  assert(off3.every((v) => v === null), `kein Offset (EXP linear): ${off3}`);
  assert(D.WHEEL.LIFT.every((id) => !pe[id]), 'kein Lift');
  assert.strictEqual(items[1].cdl['2'].Slope, 'unberührt', 'keine CDL im EXP, wenn die Wheels gesetzt sind');
  assert(r.items.find((x) => x.id === 'i2').corr.notes.some((n) => /EXP-Wheels: Offset/.test(n)));
  const nA = items[1].graph.applied.length;
  await service.applyCorrections();
  assert.strictEqual(items[1].graph.applied.length, nA, 'gleiche Wheels → kein erneutes Anwenden');
  await service.forgetAnalysis(['i2']);
  await service.prepareAnalysis(['i2']);
  const pn = D.nodeParams(D.readClipBody(items[1].gradeXml), 'EXP', D.CT.PRIMARY);
  assert([...D.WHEEL.GAIN, ...D.WHEEL.GAMMA, ...D.WHEEL.OFFSET, D.P.HIGHLIGHTS].every((id) => !pn[id]), 'für die Messung neutral');
  console.log('✓ Dunkle Szene: EXP-Wheels nur Gain (alle 4 gleich), kein Offset/Lift/Gamma, keine CDL im EXP, Messung neutral');

  // Keyframes im Grade → nicht anfassen, Ersatz-LUT
  items[1].gradeXml = fs.readFileSync(path.join(__dirname, 'fixtures', 'drx', 'keyframed-grade.drx'), 'utf8');
  const kfBefore = items[1].gradeXml;
  await service.saveMeasurements([{ id: 'i2', m: agg(blown) }]);
  r = await service.applyCorrections();
  assert.strictEqual(items[1].gradeXml, kfBefore);
  assert(r.items.find((x) => x.id === 'i2').corr.notes.some((n) => /Keyframes/.test(n)));
  assert(/AutoGrade_HL_/.test(items[1].graph.luts[2]), 'Ersatz: Highlights-LUT');
  assert(items[1].cdl['2'].Offset !== undefined && items[1].cdl['2'].Slope !== 'unberührt', 'EXP-Wheels waren neutral → Belichtung per CDL');
  console.log('✓ Regler über den Grade: Highlights + Temporal NR gesetzt, Rest byte-genau, Messung neutral, Keyframes → Ersatz-LUT');

  // ---------- Standbilder: nie entrauschen ----------
  img.gradeXml = makeGradeXml(TREE);
  const tcBefore = timeline.tcLog.length;
  await service.prepareAnalysis(['i6']);
  assert(!timeline.tcLog.slice(tcBefore).includes('00:57:57:00'), `kein Rausch-Standbild für JPG: ${timeline.tcLog.slice(tcBefore)}`);
  await service.prepareAnalysis(['i1']);
  assert(timeline.tcLog.includes('00:57:37:00'), 'Gegenprobe: Video bekommt das Standbild');
  await service.saveMeasurements([{ id: 'i6', m: { ...agg(normal), noise: { ok: true, luma: 4, chroma: 4, blocks: 30 } } }]);
  r = await service.applyCorrections();
  const i6 = r.items.find((x) => x.id === 'i6');
  assert(!i6.flags.some((f) => f.code === 'noise' || f.code === 'nrApplied'), JSON.stringify(i6.flags));
  assert(!D.nodeParams(D.readClipBody(img.gradeXml), 'NR', D.CT.MOTION) || D.nodeParams(D.readClipBody(img.gradeXml), 'NR', D.CT.MOTION)[D.ME.FRAMES].varint === 4, 'NR-Node des Bildes unverändert');
  console.log('✓ Standbilder (JPG): kein Rauschen, kein NR');

  // ---------- Scopes prüfen: dunkle Event-Szene, Resolve reagiert anders als das Modell ----------
  {
    const CM = require('../lib/colormath');
    const { expMap } = require('../lib/correction');
    const di = (d) => CM.diEncode(CM.displayToScene(Math.min(Math.max(d, 0.004), 0.995)));
    const disp = (x) => CM.sceneToDisplay(Math.max(CM.diDecode(x), 0));
    const SW = 160, SH = 90;
    // Saal mit Beamer-Leinwand oben, Lichterkette (kleine geclippte Punkte), Publikum unten im Dunkeln
    const scene = (u, v) => {
      if (((u * 37 + v * 53) * 97) % 1 < 0.006) return 1; // Lichterkette
      if (v < 0.35 && u > 0.3 && u < 0.7) return 0.5; // Leinwand
      return 0.015 + 0.11 * (1 - v) * (0.4 + u * 0.6);
    };
    const sceneFrame = () => {
      const d = new Uint8ClampedArray(SW * SH * 4);
      for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) { const i = (y * SW + x) * 4, val = scene(x / SW, y / SH); d[i] = d[i + 1] = d[i + 2] = Math.round(val * 255); d[i + 3] = 255; }
      return d;
    };
    const K_TRUE = (1 / 6) * 0.4; // „echtes“ Resolve: Offset wirkt nur 40 % so stark wie angenommen
    let SIM_SPACE = 'linear'; // EXP-Node im simulierten Resolve: wie im Blueprint (Linear) – unten auch Log
    const ev = makeItem('i8', 87000, 87100, 'C0099.MP4', { 'Camera Type': 'ILME-FX5' }, [...TREE]);
    ev.gradeXml = makeGradeXml(TREE);
    items.push(ev);
    let grabs = 0;
    service.setImageDecoder((file) => {
      if (!/ag_scope_i8/.test(file)) return null;
      grabs++;
      const pe = D.nodeParams(D.readClipBody(ev.gradeXml), 'EXP', D.CT.PRIMARY) || {};
      const val = (id, dflt) => (pe[id] ? pe[id].f32 : dflt);
      const w = { space: SIM_SPACE, gain: val(D.WHEEL.GAIN[3], 1), gamma: val(D.WHEEL.GAMMA[3], 0), offset: val(D.WHEEL.OFFSET[0], 0) * K_TRUE };
      const src = sceneFrame(), out = new Uint8ClampedArray(src.length);
      for (let i = 0; i < src.length; i += 4) { const o = Math.round(Math.min(1, disp(expMap(di(src[i] / 255), w))) * 255); out[i] = out[i + 1] = out[i + 2] = o; out[i + 3] = 255; }
      return { data: out, w: SW, h: SH };
    });
    s = await service.scan();
    const m0 = A.aggregateClip([0, 10, 20].map((f) => ({ frame: 87000 + f, m: A.analyzeFrame(sceneFrame(), SW, SH, []) })), { dynamicStops: 1, wbDriftThreshold: 0.15 });
    await service.saveMeasurements([{ id: 'i8', m: m0 }]);
    r = await service.applyCorrections();
    const it8 = r.items.find((x) => x.id === 'i8');
    assert(it8.corr && /Nachtszene/.test(it8.corr.notes.join(' ')), `als Nachtszene erkannt: ${it8.corr && it8.corr.notes}`);
    const pe = D.nodeParams(D.readClipBody(ev.gradeXml), 'EXP', D.CT.PRIMARY);
    assert(!pe[D.P.HIGHLIGHTS] || pe[D.P.HIGHLIGHTS].f32 < 0, 'Highlights nur nach unten (Leinwand)');
    assert(it8.scope && grabs >= 1, `Scopes gemessen: ${JSON.stringify(it8.scope)} (${grabs} Stills)`);
    const errStops = Math.abs(Math.log2(CM.displayToScene(it8.scope.mid) / CM.displayToScene(it8.scope.want.mid)));
    assert(errStops < 0.35, `Mitten im Ziel: ${it8.corr.notes.join(" | ")} ${JSON.stringify(it8.scope)} (${errStops.toFixed(2)} EV daneben)`);
    assert(it8.scope.black < 0.06, `Schwarz nicht milchig: ${it8.scope.black}`);
    assert(it8.corr.notes.some((n) => /^Scopes/.test(n)), 'Scope-Prüfung protokolliert');
    const gainSet = D.nodeParams(D.readClipBody(ev.gradeXml), 'EXP', D.CT.PRIMARY)[D.WHEEL.GAIN[3]];
    assert(gainSet && gainSet.f32 > 2, `Gain trägt die Mitten: ${gainSet && gainSet.f32}`);
    console.log(`✓ Scopes geprüft (EXP linear): Event-Szene trifft das Nacht-Ziel (${errStops.toFixed(2)} EV, Schwarz ${it8.scope.black}, Gain ${gainSet.f32.toFixed(2)}, ${grabs} Messungen)`);
    // EXP-Node doch im Log (DI): die Scope-Prüfung misst die echte Wirkung des Gains und trifft trotzdem
    SIM_SPACE = 'di';
    s = await service.resetClip('i8'); // AUTO-Werte neutral, damit wirklich neu geschrieben und geprüft wird
    ev.gradeXml = makeGradeXml(TREE);
    grabs = 0;
    await service.saveMeasurements([{ id: 'i8', m: m0 }]);
    r = await service.applyCorrections();
    const it8b = r.items.find((x) => x.id === 'i8');
    const err2 = Math.abs(Math.log2(CM.displayToScene(it8b.scope.mid) / CM.displayToScene(it8b.scope.want.mid)));
    assert(grabs >= 2 && err2 < 0.35, `Log-Node (${grabs} Messungen): ${JSON.stringify(it8b.scope)} ${it8b.corr.notes.join(' | ')}`);
    console.log(`✓ Scopes geprüft (EXP doch im Log): trifft trotzdem (${err2.toFixed(2)} EV, ${grabs} Messungen)`);
    service.setImageDecoder(null);
  }
  // ---------- Sättigungskompression im Post-Clip: Schalter, standardmäßig aus ----------
  assert.strictEqual(store.loadSettings().highlightSatCompression, false, 'Standard: aus');
  const ours = groups.filter((g) => /AutoGrade_DWG_to_/.test(g.post.luts[1] || ''));
  const foreign = makeGroup('Eigener-CST'); foreign.post.luts[1] = '/Felix/CST_DWG_709.dctl'; groups.push(foreign);
  let ao = await service.applyOutput('rec709_24', { satCompression: true, satKnee: 0.8 });
  assert(ours.length > 3 && ours.every((g) => /AutoGrade_DWG_to_Rec709_G24_SC80\.dctl$/.test(g.post.luts[1])), 'eigene Post-Clips umgestellt: ' + JSON.stringify(ao.groups.slice(0, 3)) + ' ' + ours[0].post.luts[1]);
  assert.strictEqual(foreign.post.luts[1], '/Felix/CST_DWG_709.dctl', 'fremder CST bleibt');
  assert(fs.readFileSync(ours[0].post.luts[1], 'utf8').includes('Sättigungskompression'));
  assert.strictEqual(store.loadSettings().highlightSatCompression, true);
  ao = await service.applyOutput('rec709_24', { satCompression: false });
  assert(ours.every((g) => /AutoGrade_DWG_to_Rec709_G24\.dctl$/.test(g.post.luts[1])), 'wieder aus');
  // Ausgabe umschalten tauscht vorhandene AutoGrade-Post-Clips (vorher: blieben stehen)
  await service.applyOutput('rec709_22');
  assert(ours.every((g) => /AutoGrade_DWG_to_Rec709_G22\.dctl$/.test(g.post.luts[1])), 'auf 2.2 umgestellt');
  await service.applyOutput('p3dci');
  assert(ours.every((g) => /AutoGrade_DWG_to_P3DCI_G26\.dctl$/.test(g.post.luts[1])), 'auf DCI-P3 umgestellt');
  assert.strictEqual(foreign.post.luts[1], '/Felix/CST_DWG_709.dctl', 'fremder CST bleibt auch beim Ausgabewechsel');
  await service.applyOutput('rec709_24');
  console.log('✓ Sättigungskompression: Schalter (aus = Standard); Ausgabe 2.4/2.2/DCI-P3 tauscht nur AutoGrade-Post-Clips, eigener CST bleibt');
  console.log('\nAlle Ablauftests bestanden.');
})().catch((e) => { console.error(e); process.exit(1); });
