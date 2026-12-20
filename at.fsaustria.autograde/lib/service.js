/*
 * AutoGrade – Ablaufsteuerung (Main-Prozess).
 *
 * Pipeline "groups" (FSA-Doku): Clips werden nach Kamera in Color Groups einsortiert
 * (Pre-Clip CAM>DWG, Post-Clip DWG>709). Die Korrektur landet per CDL in den Nodes
 * EXP / BAL / CONTRAST / SAT des Standard-Node-Baums.
 * Pipeline "rcm": Resolve Color Management, Eingangsfarbraum pro Clip – gleiche Nodes.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const R = require('./resolve');
const store = require('./store');
const { detectCamera, allGroups, bitDepthOf, isStillImage, DISPLAY_GROUPS, REC709_GROUP } = require('./cameras');
const { computeCorrections, assessClip, highlightCube, highlightFileName, scopeAdjust, MODES, IDENTITY_CDL } = require('./correction');
const Analyze = require('./analyze');
const { ANALYSIS_VERSION } = require('./analyze');
const Looks = require('./looks');
const CST = require('./cst');
const DRX = require('./drx');

const PROXY_DIR = path.join(store.ROOT, 'proxy');
const STILL_DIR = path.join(store.ROOT, 'noise_stills');
const GRADE_DIR = path.join(store.ROOT, 'grades');
const TEMPLATE_DIR = path.join(store.ROOT, 'templates');
const BUNDLED_TEMPLATES = path.join(__dirname, '..', 'templates');
const RESTORE_FILE = path.join(store.ROOT, 'restore_post_clip.json');
const MARKER_TAG = 'autograde';
const AUTO_KEYS = ['exp', 'bal', 'contrast', 'sat'];
const COLORS = { ok: 'Green', dynamic: 'Orange', drift: 'Yellow', unknown: 'Purple', notemplate: 'Pink', nogroup: 'Tan', error: 'Chocolate' };
// Clip- und Markerfarbe je Prüf-Flag (Status „Prüfen“)
const FLAG_COLORS = { cst: ['Violet', 'Red'], cstFallback: ['Violet', 'Red'], eightBit: ['Beige', 'Sand'], noise: ['Teal', 'Cyan'] };
const isDisplayGroup = (g) => DISPLAY_GROUPS.includes(String(g || '').toLowerCase());

let live = new Map();
let cancelled = false;
let progress = () => {};
const setProgressSink = (fn) => { progress = fn; };
const cancel = () => { cancelled = true; };

// ---------- Hilfen ----------

async function load() {
  const c = await R.context();
  return { c, settings: store.loadSettings(), state: store.loadState(c.projectName, c.timelineName) };
}
const save = (c, state) => store.saveState(c.projectName, c.timelineName, state);
const label = (settings, key) => String(settings.nodes[key] || '').trim().toUpperCase();
const nodeIdx = (t, settings, key) => t.nodes.map[label(settings, key)];
const hasAutoNodes = (nm, settings) => AUTO_KEYS.every((k) => nm.map[label(settings, k)]);

/** Node-Baum-Vorlage: selbst erfasste DRX, sonst eine mit dem Plugin ausgelieferte (templates/*.drx). */
function templateFile(settings) {
  if (settings.templatePath && fs.existsSync(settings.templatePath)) return settings.templatePath;
  try {
    const f = fs.readdirSync(BUNDLED_TEMPLATES).filter((x) => /\.drx$/i.test(x)).sort()[0];
    return f ? path.join(BUNDLED_TEMPLATES, f) : null;
  } catch (_) { return null; }
}

/** Variante des Node-Baums mit vorbereiteter Temporal NR (Motion Effects) im Node NR – für verrauschte Clips. */
function nrTemplateFile(settings) {
  if (settings.nrTemplatePath && fs.existsSync(settings.nrTemplatePath)) return settings.nrTemplatePath;
  try {
    const dir = path.join(BUNDLED_TEMPLATES, 'nr');
    const f = fs.readdirSync(dir).filter((x) => /\.drx$/i.test(x)).sort()[0];
    return f ? path.join(dir, f) : null;
  } catch (_) { return null; }
}

/** Prüf-Flags eines Clips: Messung (CST, Rauschen, Lichtsprung, Drift) + Zuordnung (8 Bit, Rec.709-Fallback). */
function flagsOf(st, settings, valid = true) {
  const flags = [];
  if (st.cstFallback) {
    flags.push({ code: 'cstFallback', level: 'problem',
      text: `CST für ${st.cstFallback.from} war unplausibel (${st.cstFallback.reason.replace(/^CST unplausibel: /, '')}) → Rec.709-Gruppe` });
  }
  if (st.eightBit) flags.push({ code: 'eightBit', level: 'problem', text: `8 Bit – Rec.709 statt ${st.eightBit.logGroup || 'Log'} angenommen` });
  if (valid && st.m && st.m.ok) {
    for (const f of assessClip(st.m, settings)) {
      if (f.code === 'noise' && isStillImage(st.fileName)) continue; // Standbilder nie entrauschen
      if (f.code === 'cst' && st.cstFallback) f.text = `Auch in Rec.709 auffällig: ${f.text.replace(/^CST unplausibel: /, '')} – Clip von Hand prüfen`;
      flags.push(f);
    }
  }
  if (st.nrApplied) flags.push({ code: 'nrApplied', level: 'info', text: 'NR-Vorlage gesetzt (Temporal NR)' });
  if (st.corr && st.corr.highlights) {
    const h = st.corr.highlights;
    flags.push({ code: 'highlights', level: 'info', text: h.via === 'regler' ? `Highlights ${h.slider}` : `Highlights −${Math.round(h.amount * 100)} % (LUT)` });
  }
  return flags;
}

/**
 * Sicherheitsnetz: AutoGrade arbeitet in einer eigenen lokalen Grade-Version des Clips.
 * Der Grade, der vorher da war, bleibt als eigene Version erhalten (Rechtsklick auf den Clip → Local Versions).
 * @returns {Promise<boolean>} true, wenn die Version gewechselt/angelegt wurde (Node-Graph neu lesen!)
 */
async function ensureVersion(t, settings) {
  if (!settings.useVersions || !settings.versionName) return false;
  const name = settings.versionName;
  const cur = await R.tryCall(t.item, 'GetCurrentVersion');
  if (cur && cur.versionName === name && Number(cur.versionType || 0) === 0) return false;
  const list = R.toArray(await R.tryCall(t.item, 'GetVersionNameList', 0));
  if (list.includes(name)) {
    if (!(await R.tryCall(t.item, 'LoadVersionByName', name, 0))) return false;
  } else {
    if (!(await R.tryCall(t.item, 'AddVersion', name, 0))) return false;
    // je nach Resolve-Version wird die neue Version nicht automatisch aktiv
    const now = await R.tryCall(t.item, 'GetCurrentVersion');
    if (!now || now.versionName !== name) await R.tryCall(t.item, 'LoadVersionByName', name, 0);
  }
  t.nodes = await R.nodeMap(t.item);
  const tree = hasAutoNodes(t.nodes, settings);
  if (!tree && !t.info.compact) t.info.hasTemplate = false;
  if (tree) { t.info.hasTemplate = true; t.info.compact = false; }
  return true;
}

/** Unberührter Clip: genau ein Node ohne Werkzeuge und ohne LUT. */
async function isPristine(nm) {
  if (nm.count !== 1) return false;
  const tools = R.toArray(await R.tryCall(nm.graph, 'GetToolsInNode', 1));
  const lut = await R.tryCall(nm.graph, 'GetLUT', 1);
  return !tools.length && !lut;
}

async function isColorManaged(project) {
  return /managed/i.test(String((await R.tryCall(project, 'GetSetting', 'colorScienceMode')) || ''));
}

async function groupMap(project) {
  const map = new Map();
  for (const g of R.toArray(await R.tryCall(project, 'GetColorGroupsList'))) {
    const name = await R.tryCall(g, 'GetName');
    if (name) map.set(String(name).trim().toLowerCase(), g);
  }
  return map;
}

function statusOf(st, info, flags = []) {
  if (st.locked) return 'locked';
  if (!info.profileId) return 'unknown';
  if (info.groupMissing) return 'nogroup';
  if (!info.hasTemplate) return 'notemplate';
  if (!st.m || st.fingerprint !== info.fingerprint) return 'pending';
  if (!st.m.ok) return 'error';
  if (st.m.dynamic) return 'dynamic';
  if (st.m.drifting) return 'drift';
  if (flags.some((f) => f.level === 'problem')) return 'check';
  return 'ok';
}

/** Highlight-Rolloff als 1D-LUT im EXP-Node. Fremde LUTs im Node bleiben unangetastet. */
async function setHighlightLut(graph, index, hl, settings, idLut) {
  if (!graph || !index) return 'kein Node';
  const cur = String((await R.tryCall(graph, 'GetLUT', index)) || '');
  if (cur && !/AutoGrade_/.test(cur)) return 'fremde LUT';
  if (hl) {
    const file = path.join(settings.lutDir, 'Highlights', highlightFileName(hl));
    return (await R.tryCall(graph, 'SetLUT', index, file)) ? 'gesetzt' : 'fehlgeschlagen';
  }
  if (/AutoGrade_HL_/.test(cur)) await R.tryCall(graph, 'SetLUT', index, idLut);
  return 'aus';
}

function writeHighlightLuts(settings, list) {
  const dir = path.join(settings.lutDir, 'Highlights');
  let fresh = 0;
  for (const hl of list) {
    if (!hl) continue;
    const f = path.join(dir, highlightFileName(hl));
    if (fs.existsSync(f)) continue;
    store.ensureDir(dir);
    fs.writeFileSync(f, highlightCube(hl.knee, hl.amount));
    fresh++;
  }
  return fresh;
}

const frameToTc = (frame, fps) => {
  const r = Math.max(1, Math.round(fps));
  const f = Math.max(0, Math.round(frame));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(f / (r * 3600)))}:${p(Math.floor(f / (r * 60)) % 60)}:${p(Math.floor(f / r) % 60)}:${p(f % r)}`;
};

/**
 * Rauschmessung: pro Clip ein Standbild in voller Auflösung aus der Gallery exportieren (das Proxy ist dafür
 * zu klein und zu stark komprimiert). Läuft auf der Color-Page, Post-Clip ist dabei noch an (Display).
 */
async function grabNoiseStills(c, ready, settings) {
  const out = {};
  if (!settings.noiseCheck) return out;
  const gallery = await R.tryCall(c.project, 'GetGallery');
  const album = gallery && (await R.tryCall(gallery, 'GetCurrentStillAlbum'));
  if (!album || !R.has(c.timeline, 'GrabStill')) return out;
  const fps = parseFloat(await R.call(c.timeline, 'GetSetting', 'timelineFrameRate')) || 25;
  try { fs.rmSync(STILL_DIR, { recursive: true, force: true }); } catch (_) { /* egal */ }
  store.ensureDir(STILL_DIR);
  const before = await R.tryCall(c.timeline, 'GetCurrentTimecode');
  const list = ready.filter((t) => !isStillImage(t.fileName || t.name)).slice(0, settings.noiseMaxClips || 200);
  let k = 0;
  try {
    for (const t of list) {
      if (cancelled) break;
      progress({ phase: 'noise', done: ++k, total: list.length, text: `Standbilder für Rauschmessung ${k}/${list.length}` });
      const [a, b] = [...t.visible].sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0];
      if (!(await R.tryCall(c.timeline, 'SetCurrentTimecode', frameToTc(Math.floor((a + b) / 2), fps)))) continue;
      const still = await R.tryCall(c.timeline, 'GrabStill');
      if (!still) continue;
      const known = new Set(fs.readdirSync(STILL_DIR));
      await R.tryCall(album, 'ExportStills', [still], STILL_DIR, `ag_noise_${k}`, 'png');
      await R.tryCall(album, 'DeleteStills', [still]);
      const fresh = fs.readdirSync(STILL_DIR).filter((f) => !known.has(f));
      const png = fresh.find((f) => /\.png$/i.test(f));
      for (const f of fresh) if (f !== png) { try { fs.unlinkSync(path.join(STILL_DIR, f)); } catch (_) { /* egal */ } }
      if (png) out[t.id] = `ag://app/__still/${encodeURIComponent(png)}`;
    }
  } finally {
    if (before) await R.tryCall(c.timeline, 'SetCurrentTimecode', before);
  }
  return out;
}

function ensureLut(settings, presetId, intensity) {
  const file = path.join(settings.lutDir, Looks.lutFileName(presetId, intensity));
  if (presetId !== 'identity' || !fs.existsSync(file)) {
    try {
      store.ensureDir(settings.lutDir);
      fs.writeFileSync(file, Looks.buildCube(presetId === 'identity' ? null : presetId, intensity));
    } catch (e) {
      throw new Error(`LUT-Ordner nicht beschreibbar (${settings.lutDir}). setup.sh ausführen. ${e.message}`);
    }
  }
  return file;
}

async function setInputColorSpace(project, mpi, det) {
  if (!det.profile || det.profile.raw || !det.inputColorSpace) return { changed: false };
  const separate = String((await R.tryCall(project, 'GetSetting', 'separateColorSpaceAndGamma')) || '0') === '1';
  const wantCS = separate ? det.inputColorSpace.split('/')[0] : det.inputColorSpace;
  const cur = (await R.tryCall(mpi, 'GetClipProperty', 'Input Color Space')) || '';
  let changed = false, ok = true;
  if (cur !== wantCS) {
    await R.tryCall(mpi, 'SetClipProperty', 'Input Color Space', wantCS);
    ok = ((await R.tryCall(mpi, 'GetClipProperty', 'Input Color Space')) || '') === wantCS;
    changed = ok;
  }
  if (separate && det.inputGamma) {
    if (((await R.tryCall(mpi, 'GetClipProperty', 'Input Gamma')) || '') !== det.inputGamma) {
      await R.tryCall(mpi, 'SetClipProperty', 'Input Gamma', det.inputGamma);
      ok = ok && ((await R.tryCall(mpi, 'GetClipProperty', 'Input Gamma')) === det.inputGamma);
      changed = true;
    }
  }
  return { changed, ok, want: wantCS };
}

/** Post-Clip-Nodes (DWG>709) der Gruppen schalten – für die szenenbezogene Analyse. */
async function setPostClip(project, entries, enabled) {
  const groups = await groupMap(project);
  let ok = true;
  for (const e of entries) {
    const g = groups.get(e.group.toLowerCase());
    const graph = g && (await R.tryCall(g, 'GetPostClipNodeGraph'));
    if (!graph) { ok = false; continue; }
    for (const i of e.nodes) if (!(await R.tryCall(graph, 'SetNodeEnabled', i, enabled))) ok = false;
  }
  return ok;
}

/** Falls ein früherer Lauf abgebrochen ist: Post-Clip-Nodes wieder einschalten. */
async function restorePending(project) {
  const pending = store.readJson(RESTORE_FILE, null);
  if (!pending) return false;
  await setPostClip(project, pending, true);
  try { fs.unlinkSync(RESTORE_FILE); } catch (_) { /* egal */ }
  return true;
}

// ---------- Regler über den Grade (DRX) ----------

const sliderModeOn = (settings) => settings.sliderMode !== 'off' && DRX.hasZstd;
const wheelsActive = (e) => !!e && (Math.abs(e.offset || 0) > 1e-9 || Math.abs(e.gamma || 0) > 1e-9 || Math.abs((e.gain ?? 1) - 1) > 1e-9);
/** Hat AutoGrade im EXP etwas über den Grade gesetzt (Wheels ≠ neutral oder Highlights)? */
const sliderActive = (st) => !!(st && st.slider && (st.slider.highlights || wheelsActive(st.slider.exp)));

/** Mitte des längsten sichtbaren Bereichs (Timeline-Frame). */
const midFrame = (t) => { const [a, b] = [...t.visible].sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0]; return Math.floor((a + b) / 2); };

/**
 * Grade eines Clips als .drx exportieren (Gallery-Still, danach wieder gelöscht).
 * moveTo: Timeline-Frame für den Playhead; null = aktueller Clip unter dem Playhead.
 */
async function exportClipGrade(c, item, moveTo, fps, tag) {
  const gallery = await R.tryCall(c.project, 'GetGallery');
  const album = gallery && (await R.tryCall(gallery, 'GetCurrentStillAlbum'));
  if (!album) throw new Error('Kein Gallery-Album verfügbar.');
  if (moveTo != null && !(await R.tryCall(c.timeline, 'SetCurrentTimecode', frameToTc(moveTo, fps)))) throw new Error('Playhead ließ sich nicht setzen.');
  const cur = await R.tryCall(c.timeline, 'GetCurrentVideoItem');
  const want = await R.tryCall(item, 'GetUniqueId');
  if (cur && want && (await R.tryCall(cur, 'GetUniqueId')) !== want) throw new Error('Unter dem Playhead liegt ein anderer Clip.');
  const still = await R.tryCall(c.timeline, 'GrabStill');
  if (!still) throw new Error('Still konnte nicht erstellt werden.');
  store.ensureDir(GRADE_DIR);
  const known = new Set(fs.readdirSync(GRADE_DIR));
  try {
    await R.tryCall(album, 'ExportStills', [still], GRADE_DIR, `ag_${tag}`, 'drx');
  } finally {
    await R.tryCall(album, 'DeleteStills', [still]);
  }
  const fresh = fs.readdirSync(GRADE_DIR).filter((f) => !known.has(f));
  const drx = fresh.find((f) => /\.drx$/i.test(f));
  for (const f of fresh) if (f !== drx) { try { fs.unlinkSync(path.join(GRADE_DIR, f)); } catch (_) { /* egal */ } }
  if (!drx) throw new Error('Grade-Export (.drx) fehlgeschlagen.');
  return path.join(GRADE_DIR, drx);
}

/** Tools, deren Daten nicht im Grade stecken (Rundreise würde sie verlieren). */
async function unsafeTools(graph, count) {
  const bad = [];
  for (let i = 1; i <= count; i++) {
    for (const tool of R.toArray(await R.tryCall(graph, 'GetToolsInNode', i))) {
      if (/magic\s*mask|object\s*mask|depth\s*map|relight/i.test(String(tool))) bad.push(String(tool));
    }
  }
  return bad;
}

/**
 * Regler in den eigenen Nodes setzen: Grade exportieren → nur diese Nodes ändern → zurückschreiben.
 * @returns {{ ok: boolean, reason?: string, changed?: boolean }}
 */
async function patchClipGrade(c, t, edits, fps) {
  if (!DRX.hasZstd) return { ok: false, reason: 'Electron ohne zstd' };
  const graph = t.nodes && t.nodes.graph;
  if (!graph || !R.has(graph, 'ApplyGradeFromDRX')) return { ok: false, reason: 'ApplyGradeFromDRX fehlt' };
  const bad = await unsafeTools(graph, t.nodes.count);
  if (bad.length) return { ok: false, reason: `${[...new Set(bad)].join(', ')} im Grade` };
  let file;
  try {
    file = await exportClipGrade(c, t.item, midFrame(t), fps, String(t.id).replace(/\W+/g, '').slice(0, 24));
    const xml = fs.readFileSync(file, 'utf8');
    const raw = DRX.readClipBody(xml);
    if (!DRX.roundTrips(raw)) return { ok: false, reason: 'Grade nicht verlustfrei lesbar' };
    if (DRX.hasKeyframes(raw)) return { ok: false, reason: 'Keyframes im Grade' };
    const r = DRX.patchNodes(raw, edits);
    if (r.missing.length) return { ok: false, reason: `Node fehlt: ${r.missing.join(', ')}` };
    if (r.raw.equals(raw)) return { ok: true, changed: false, raw };
    const out = file.replace(/\.drx$/i, '_ag.drx');
    fs.writeFileSync(out, DRX.writeClipBody(xml, r.raw));
    const applied = await R.tryCall(graph, 'ApplyGradeFromDRX', out, 0);
    try { fs.unlinkSync(out); } catch (_) { /* egal */ }
    if (!applied) return { ok: false, reason: 'Resolve hat den Grade nicht übernommen' };
    t.nodes = await R.nodeMap(t.item);
    return { ok: true, changed: true, raw: r.raw };
  } catch (e) {
    return { ok: false, reason: e.message };
  } finally {
    if (file) { try { fs.unlinkSync(file); } catch (_) { /* egal */ } }
  }
}

// ---------- Scopes: das fertige Bild messen ----------
let decodeImage = null; // (Datei) → { data: RGBA, w, h } – im Plugin über Electron nativeImage (main.js)
const setImageDecoder = (fn) => { decodeImage = fn; };

/**
 * Misst den Clip so, wie die Scopes ihn zeigen: Still des gegradeten Bildes (inkl. Post-Clip DWG>709).
 * Nodes nach SAT (LOOK, kreative Nodes) sind dafür kurz aus – gemessen wird die Primärkorrektur.
 * nodes: Node-Liste aus dem Grade (DRX.listNodes) – nur Nodes, die an waren, werden wieder eingeschaltet.
 */
async function measureGraded(c, t, settings, fps, nodes) {
  if (!decodeImage) return null;
  const gallery = await R.tryCall(c.project, 'GetGallery');
  const album = gallery && (await R.tryCall(gallery, 'GetCurrentStillAlbum'));
  if (!album) return null;
  if (!(await R.tryCall(c.timeline, 'SetCurrentTimecode', frameToTc(midFrame(t), fps)))) return null;
  const satI = nodeIdx(t, settings, 'sat') || 0;
  const off = (nodes || []).filter((n) => satI && n.index > satI && n.enabled).map((n) => n.index);
  for (const i of off) await R.tryCall(t.nodes.graph, 'SetNodeEnabled', i, false);
  const dir = path.join(GRADE_DIR, 'scope');
  store.ensureDir(dir);
  const known = new Set(fs.readdirSync(dir));
  let png = null;
  try {
    const still = await R.tryCall(c.timeline, 'GrabStill');
    if (!still) return null;
    try { await R.tryCall(album, 'ExportStills', [still], dir, `ag_scope_${String(t.id).replace(/\W+/g, '').slice(0, 16)}`, 'png'); }
    finally { await R.tryCall(album, 'DeleteStills', [still]); }
    const fresh = fs.readdirSync(dir).filter((f) => !known.has(f));
    png = fresh.find((f) => /\.png$/i.test(f));
    for (const f of fresh) if (f !== png) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) { /* egal */ } }
    if (!png) return null;
    const img = await decodeImage(path.join(dir, png));
    if (!img || !img.data) return null;
    const m = Analyze.analyzeFrame(img.data, img.w, img.h, []);
    return { p02: m.p02, subj: m.subj, subjHi: m.subjHi, p99: m.p99, clipFrac: m.clipFrac };
  } finally {
    for (const i of off) await R.tryCall(t.nodes.graph, 'SetNodeEnabled', i, true);
    if (png) { try { fs.unlinkSync(path.join(dir, png)); } catch (_) { /* egal */ } }
  }
}

/** Motion-Effects-Corrector aus der NR-Vorlage (enthält Mo.Est. Type, Motion Range usw. wie von Felix eingestellt). */
function nrTemplateCorrector(settings) {
  const f = nrTemplateFile(settings);
  if (!f || !DRX.hasZstd) return null;
  try { return DRX.extractCorrector(DRX.readClipBody(fs.readFileSync(f, 'utf8')), label(settings, 'nr') || 'NR', DRX.CT.MOTION); } catch (_) { return null; }
}

// ---------- Scan ----------

async function scan() {
  const { c, settings, state } = await load();
  const warnings = [];
  if (await restorePending(c.project)) warnings.push('Ein früherer Lauf wurde unterbrochen – Post-Clip-Nodes der Gruppen wurden wieder eingeschaltet.');
  const items = await R.collectItems(c.timeline);
  const managed = await isColorManaged(c.project);
  const useGroups = settings.pipeline === 'groups';
  const fps = parseFloat(await R.call(c.timeline, 'GetSetting', 'timelineFrameRate')) || 25;
  const groups = useGroups ? await groupMap(c.project) : new Map();
  if (useGroups && managed) warnings.push('Pipeline „Color Groups“, aber das Projekt ist farbgemanagt (RCM) – doppelte Farbraumwandlung! In den Einstellungen Pipeline „RCM“ wählen oder RCM abschalten.');
  if (!useGroups && !managed) warnings.push('Pipeline „RCM“, aber das Projekt ist nicht farbgemanagt – Eingangsfarbräume werden nicht gesetzt.');
  let binMap = null;
  const csDone = new Map();
  const missing = new Set();

  live = new Map();
  const out = [];
  let i = 0;
  for (const it of items) {
    progress({ phase: 'scan', done: ++i, total: items.length, text: `Lese Clips ${i}/${items.length}` });
    const st = state.items[it.id] || (state.items[it.id] = {});
    const props = (await R.tryCall(it.mpi, 'GetClipProperty')) || {};
    const meta = (await R.tryCall(it.mpi, 'GetMetadata')) || {};
    const mpiId = (await R.tryCall(it.mpi, 'GetUniqueId')) || props['File Path'] || it.name;
    const fileName = props['File Name'] || props['Clip Name'] || it.name;
    const filePath = props['File Path'] || '';
    const codec = props['Video Codec'] || props['Codec'] || '';
    const camera = ['Camera Type', 'Camera Manufacturer', 'Camera #', 'Camera ID', 'Camera Format', 'Camera Serial #']
      .map((k) => meta[k]).filter(Boolean).join(' ');

    let det;
    const bitDepth = bitDepthOf(props, meta);
    if (st.manualCamera) {
      const p = settings.profiles.find((x) => x.id === st.manualCamera);
      det = p ? { profile: p, group: p.group, inputColorSpace: p.inputColorSpace, inputGamma: p.inputGamma, source: 'manuell' } : { profile: null };
    } else {
      det = detectCamera({ fileName, filePath, codec, camera, bin: '', bitDepth }, settings.profiles);
      if (!det.profile || det.unknownCamera) {
        if (!binMap) binMap = await R.buildBinMap(c.project);
        det = detectCamera({ fileName, filePath, codec, camera, bin: binMap.get(mpiId) || '', bitDepth }, settings.profiles);
      }
    }
    st.eightBit = det.eightBit && !st.manualCamera ? { logGroup: det.logGroup || null } : null;
    if (!st.eightBit) delete st.eightBit;

    // Farbraum-Zuordnung: Color Group oder Eingangsfarbraum
    let groupName = null, groupMissing = false;
    if (useGroups && det.profile) {
      const cur = await R.tryCall(it.item, 'GetColorGroup');
      const curName = cur ? String((await R.tryCall(cur, 'GetName')) || '') : '';
      groupName = curName || null;
      const want = (!st.manualCamera && st.forceGroup) || det.group;
      if (want && curName.toLowerCase() !== want.toLowerCase() && settings.assignGroups && !st.locked && (!curName || st.groupSetBy === 'autograde' || st.manualCamera)) {
        const g = groups.get(want.toLowerCase());
        if (g && (await R.tryCall(it.item, 'AssignToColorGroup', g))) {
          groupName = want; st.groupSetBy = 'autograde';
          if (st.m) st.fingerprint = null;
        } else if (!g) missing.add(want);
      }
      groupMissing = !groupName;
      if (groupMissing && want) missing.add(want);
    } else if (!useGroups && managed && settings.applyInputColorSpace && det.profile && !csDone.has(mpiId)) {
      const r = await setInputColorSpace(c.project, it.mpi, det);
      csDone.set(mpiId, r);
      if (r.ok === false) warnings.push(`${fileName}: Eingangsfarbraum „${r.want}“ wurde nicht übernommen (Profil prüfen).`);
      if (r.changed && st.m) st.fingerprint = null;
    }

    const nm = await R.nodeMap(it.item);
    const srcStart = (await R.tryCall(it.item, 'GetSourceStartFrame')) ?? (await R.tryCall(it.item, 'GetLeftOffset')) ?? 0;
    const hasTree = hasAutoNodes(nm, settings);
    if (hasTree) st.compactOwned = false;
    const compact = !hasTree && settings.compactFallback && !templateFile(settings) && (st.compactOwned || (await isPristine(nm)));
    const info = {
      profileId: det.profile ? det.profile.id : null,
      group: groupName, groupMissing, compact,
      hasTemplate: hasTree || compact,
      fingerprint: `${filePath || fileName}|${srcStart}|${it.end - it.start}|${det.profile ? det.profile.id : '-'}|${groupName || '-'}|v${ANALYSIS_VERSION}`,
    };
    Object.assign(st, {
      name: it.name, track: it.track, start: it.start, end: it.end, fileName, group: groupName,
      camera: info.profileId, cameraLabel: det.profile ? det.profile.label : 'Unbekannt',
      cameraSource: det.profile ? det.source : null,
    });
    st.compact = compact;
    const flags = flagsOf(st, settings, st.fingerprint === info.fingerprint);
    const status = statusOf(st, info, flags);
    live.set(it.id, { ...it, fileName, nodes: nm, info, status });
    out.push(publicItem(it.id, st, status, it, flags));
  }
  if (missing.size) warnings.push(`Color Groups fehlen im Projekt: ${[...missing].join(', ')} – „Auto-Setup“ legt sie an und befüllt Pre-/Post-Clip.`);
  for (const id of Object.keys(state.items)) if (!live.has(id)) delete state.items[id];
  save(c, state);
  progress({ phase: 'idle' });
  let absentGroups = [];
  if (useGroups) absentGroups = allGroups(settings.profiles).filter((g) => !groups.has(g.toLowerCase()));
  return {
    project: c.projectName, timeline: c.timelineName, fps, managed, pipeline: settings.pipeline, warnings,
    missingGroups: [...missing], absentGroups,
    nrTemplatePath: nrTemplateFile(settings),
    templatePath: templateFile(settings),
    unsupportedGroups: [...missing].filter((g) => !CST.supports(g)),
    items: out,
  };
}

function publicItem(id, st, status, it, flags = []) {
  return {
    id, status, flags,
    name: st.name, fileName: st.fileName, track: st.track, start: st.start, end: st.end,
    visible: it ? it.visible : null, group: st.group || null, compact: !!st.compact,
    camera: st.camera, cameraLabel: st.cameraLabel, cameraSource: st.cameraSource, manualCamera: st.manualCamera || null,
    locked: !!st.locked, thumb: st.thumb || null,
    m: st.m ? {
      ok: st.m.ok, reason: st.m.reason, lum: st.m.lum, expRange: st.m.expRange, wbDrift: st.m.wbDrift,
      skin: st.m.skin ? { angle: st.m.skin.angle } : null, dynamic: st.m.dynamic, drifting: st.m.drifting,
      noise: st.m.noise || null,
    } : null,
    corr: st.corr || null,
    scope: st.scope || null,
  };
}

// ---------- Analyse vorbereiten ----------

async function prepareAnalysis(ids) {
  cancelled = false;
  const { c, settings, state } = await load();
  const targets = ids.map((id) => live.get(id)).filter(Boolean)
    .filter((x) => x.info.profileId && !x.info.groupMissing && !state.items[x.id]?.locked);
  if (!targets.length) return { clips: [] };

  const back = await R.switchPage('color');
  const skipped = [];
  let post = [];
  try {
    for (const t of targets) {
      await ensureVersion(t, settings);
      if (t.info.hasTemplate) continue;
      const tpl = templateFile(settings);
      if (!tpl) { skipped.push(t.id); continue; }
      await R.applyDRX(t.item, c.timeline, tpl);
      t.nodes = await R.nodeMap(t.item);
      t.info.hasTemplate = hasAutoNodes(t.nodes, settings);
      if (!t.info.hasTemplate) skipped.push(t.id);
      else { const st = state.items[t.id]; st.treeBy = 'autograde'; delete st.nrApplied; }
    }
    const ready = targets.filter((t) => !skipped.includes(t.id) && t.visible && t.visible.length);
    if (!ready.length) { save(c, state); return { clips: [], skipped }; }

    // AUTO-Nodes neutralisieren, LOOK auf Identität
    const idLut = ensureLut(settings, 'identity', 0);
    await R.tryCall(c.project, 'RefreshLUTList');
    let k = 0;
    for (const t of ready) {
      progress({ phase: 'prep', done: ++k, total: ready.length, text: `Bereite Clips vor ${k}/${ready.length}` });
      if (t.info.compact) {
        await R.setCDL(t.item, 1, IDENTITY_CDL); state.items[t.id].compactOwned = true;
        await setHighlightLut(t.nodes.graph, 1, null, settings, idLut);
        continue;
      }
      for (const key of AUTO_KEYS) {
        await R.setCDL(t.item, nodeIdx(t, settings, key), IDENTITY_CDL);
        await R.tryCall(t.nodes.graph, 'SetNodeEnabled', nodeIdx(t, settings, key), true);
      }
      await setHighlightLut(t.nodes.graph, nodeIdx(t, settings, 'exp'), null, settings, idLut);
      const li = nodeIdx(t, settings, 'look');
      if (li) await R.tryCall(t.nodes.graph, 'SetLUT', li, idLut);
    }

    // EXP-Wheels und Highlights-Regler, die AutoGrade gesetzt hat, für die Messung neutral
    const fpsP = parseFloat(await R.call(c.timeline, 'GetSetting', 'timelineFrameRate')) || 25;
    for (const t of ready) {
      const st = state.items[t.id];
      if (!sliderActive(st) || t.info.compact) continue;
      const r = await patchClipGrade(c, t, [DRX.expWheelEdit(label(settings, 'exp'), null, 0, settings.sliderCalib)], fpsP);
      if (r.ok) st.slider = { ...st.slider, highlights: 0, exp: { offset: 0, gain: 1, gamma: 0 }, base: null };
    }

    // Rauschen: Standbilder in voller Auflösung (vor dem Abschalten des Post-Clips → Display wie beim Graden)
    const stills = await grabNoiseStills(c, ready, settings);

    // Szenenbezogene Messung: Post-Clip (DWG>709) der beteiligten Gruppen für das Proxy abschalten.
    // Das Proxy enthält dann DaVinci Wide Gamut / Intermediate – exakt, ohne Annahmen über Tonemapping.
    let mode = 'display';
    if (settings.pipeline === 'groups' && settings.sceneReferredAnalysis) {
      const groups = await groupMap(c.project);
      const names = [...new Set(ready.map((t) => t.info.group))];
      let ok = true;
      for (const name of names) {
        const g = groups.get(String(name).toLowerCase());
        const graph = g && (await R.tryCall(g, 'GetPostClipNodeGraph'));
        if (!graph) { ok = false; break; }
        const n = (await R.tryCall(graph, 'GetNumNodes')) || 0;
        const nodes = [];
        for (let i = 1; i <= n; i++) if ((await R.tryCall(graph, 'GetNodeEnabled', i)) !== false) nodes.push(i);
        post.push({ group: name, nodes });
      }
      if (ok) {
        store.writeJson(RESTORE_FILE, post);
        ok = await setPostClip(c.project, post, false);
        if (ok) mode = 'scene'; else { await setPostClip(c.project, post, true); post = []; try { fs.unlinkSync(RESTORE_FILE); } catch (_) { /* egal */ } }
      } else post = [];
    }

    await back();
    const backDeliver = await R.switchPage('deliver');
    let file;
    const markIn = Math.min(...ready.flatMap((t) => t.visible.map((v) => v[0])));
    const markOut = Math.max(...ready.flatMap((t) => t.visible.map((v) => v[1]))) - 1;
    try {
      const tw = parseInt(await R.call(c.timeline, 'GetSetting', 'timelineResolutionWidth'), 10) || 1920;
      const th = parseInt(await R.call(c.timeline, 'GetSetting', 'timelineResolutionHeight'), 10) || 1080;
      const width = settings.proxyWidth;
      const height = Math.max(2, Math.round((width * th) / tw / 2) * 2);
      for (const f of fs.existsSync(PROXY_DIR) ? fs.readdirSync(PROXY_DIR) : []) {
        try { fs.unlinkSync(path.join(PROXY_DIR, f)); } catch (_) { /* egal */ }
      }
      file = await R.renderProxy(c.project, c.timeline, {
        markIn, markOut, width, height, dir: PROXY_DIR, name: `autograde_${Date.now()}`,
        isCancelled: () => cancelled,
        onProgress: (p) => progress({ phase: 'render', done: p, total: 100, text: `Rendere Analyse-Proxy ${p}%` }),
      });
    } finally {
      await backDeliver();
    }
    const fps = parseFloat(await R.call(c.timeline, 'GetSetting', 'timelineFrameRate')) || 25;
    progress({ phase: 'idle' });
    save(c, state);
    return {
      proxyUrl: `ag://app/__proxy/${encodeURIComponent(path.basename(file))}`,
      fps, markIn, skipped, mode, stills,
      settings: {
        sampleFps: settings.sampleFps, maxSamplesPerClip: settings.maxSamplesPerClip,
        dynamicStops: settings.dynamicStops, wbDriftThreshold: settings.wbDriftThreshold,
      },
      clips: ready.map((t) => ({ id: t.id, name: t.name, intervals: t.visible })),
    };
  } finally {
    if (post.length) {
      await setPostClip(c.project, post, true);
      try { fs.unlinkSync(RESTORE_FILE); } catch (_) { /* egal */ }
    }
    await back();
  }
}

async function saveMeasurements(batch) {
  const { c, state } = await load();
  for (const b of batch) {
    const t = live.get(b.id);
    const st = state.items[b.id] || (state.items[b.id] = {});
    st.m = b.m;
    if (b.thumb) st.thumb = b.thumb;
    st.fingerprint = t ? t.info.fingerprint : null;
    st.analyzedAt = new Date().toISOString();
  }
  save(c, state);
  return true;
}

// ---------- Korrekturen anwenden ----------

async function applyCorrections(opts = {}) {
  if (!live.size) await scan();
  const { c, settings, state } = await load();
  const clips = [];
  const reanalyze = [];
  for (const [id, t] of live) {
    const st = state.items[id];
    if (!st || !st.m || !st.m.ok || st.fingerprint !== t.info.fingerprint || !t.info.profileId) continue;
    // Sicherheitsebene CST: unplausibles Bild → erst einmal Rec.709-Gruppe (Felix), dann neu messen
    const cst = assessClip(st.m, settings).find((f) => f.code === 'cst');
    if (cst && settings.cstFallback && settings.pipeline === 'groups' && !st.locked && !st.manualCamera && !st.forceGroup &&
        t.info.group && !isDisplayGroup(t.info.group) && st.groupSetBy === 'autograde') {
      st.forceGroup = REC709_GROUP;
      st.cstFallback = { from: t.info.group, reason: cst.text, at: new Date().toISOString() };
      st.fingerprint = null;
      reanalyze.push(id);
      continue;
    }
    // Kamera-Schlüssel inkl. Gruppe: ein 8-Bit/Fallback-Clip zählt nicht zur Log-Gruppe seiner Kamera
    clips.push({ id, camera: `${t.info.profileId}|${t.info.group || ''}`, m: st.m, locked: !!st.locked });
  }
  const corr = computeCorrections(clips, settings);
  const idLut = ensureLut(settings, 'identity', 0);
  try {
    if (writeHighlightLuts(settings, [...corr.values()].map((r) => (r.highlights && r.highlights.amount > 0 ? r.highlights : null)))) await R.tryCall(c.project, 'RefreshLUTList');
  } catch (e) {
    throw new Error(`LUT-Ordner nicht beschreibbar (${settings.lutDir}). setup.sh ausführen. ${e.message}`);
  }
  const nrTpl = nrTemplateFile(settings);
  const useSliders = sliderModeOn(settings);
  const nrCorr = useSliders ? nrTemplateCorrector(settings) : null;
  const fpsA = parseFloat(await R.call(c.timeline, 'GetSetting', 'timelineFrameRate')) || 25;
  let learnedCalib = null; // in diesem Lauf gelernte Offset-Wirkung

  const back = await R.switchPage('color');
  const tStart = (await R.tryCall(c.timeline, 'GetStartFrame')) || 0;
  try {
    if (settings.setMarkers) {
      const markers = (await R.tryCall(c.timeline, 'GetMarkers')) || {};
      for (const [frame, mk] of Object.entries(markers)) {
        if (mk && mk.customData === MARKER_TAG) await R.tryCall(c.timeline, 'DeleteMarkerAtFrame', Number(frame));
      }
    }
    let k = 0;
    const todo = clips.filter((x) => !x.locked && (!opts.ids || opts.ids.includes(x.id)));
    for (const cl of todo) {
      progress({ phase: 'apply', done: ++k, total: todo.length, text: `Wende Korrekturen an ${k}/${todo.length}` });
      const t = live.get(cl.id), r = corr.get(cl.id);
      if (r) await ensureVersion(t, settings);
      if (!t.info.hasTemplate || !r) continue;
      const st = state.items[cl.id];
      const notes = [...r.notes];
      const noiseFlag = isStillImage(st.fileName) ? null : assessClip(st.m, settings).find((f) => f.code === 'noise');
      const noisy = !!noiseFlag;
      // Regler direkt im Grade: EXP als Wheels (Offset, Gain, Gamma – alle 4 Werte gleich – und Highlights),
      // Temporal NR im Node NR. Geht das nicht, greifen CDL/LUT bzw. NR-Vorlage.
      let sliderHl = false, sliderNr = false, expByWheels = false;
      if (useSliders && !t.info.compact) {
        const edits = [];
        const hlVal = r.highlights ? r.highlights.slider : 0;
        const prev = st.slider || {};
        const ref = prev.base || prev.exp; // Scope-Korrektur verändert exp – verglichen wird mit der eigenen Rechnung
        const sameExp = prev.exp && ref && ['offset', 'gain', 'gamma'].every((k2) => Math.abs(ref[k2] - r.expWheels[k2]) < 1e-6) && (prev.highlights || 0) === hlVal;
        if (!sameExp) edits.push(DRX.expWheelEdit(label(settings, 'exp'), r.expWheels, hlVal, settings.sliderCalib));
        const nrLabel = label(settings, 'nr');
        if (noisy && !st.nrApplied && nrLabel && t.nodes.map[nrLabel]) edits.push(DRX.nrEdit(nrLabel, noiseFlag.rec, nrCorr));
        // CDL der anderen Nodes zuerst setzen, damit der exportierte Grade sie schon enthält (EXP läuft über die Wheels)
        for (const key of AUTO_KEYS) if (key !== 'exp') await R.setCDL(t.item, nodeIdx(t, settings, key), r.cdl[key]);
        const res = edits.length ? await patchClipGrade(c, t, edits, fpsA) : { ok: true };
        if (res.ok) {
          st.slider = { ...prev, highlights: hlVal, exp: { ...(sameExp ? prev.exp : r.expWheels) }, base: { ...r.expWheels } };
          sliderHl = true; expByWheels = true;
          // Scopes prüfen: fertiges Bild messen, Belichtung (EXP) und Schwarz (EXP-Offset bzw. CONTRAST) nachführen
          if (!sameExp && settings.scopeCheck !== false && decodeImage) {
            const mode = MODES[settings.mode] || MODES.konservativ;
            let nodesNow = res.raw ? DRX.listNodes(res.raw) : null, sc = null;
            const scopeCtx = { dark: r.dark, space: r.expSpace, pivot: r.pivot };
            let stS = { wheels: { ...r.expWheels }, contrast: { slope: r.num.slope, offset: r.num.offset, power: r.num.power }, ...scopeCtx };
            for (let round = 0; round < 5; round++) {
              sc = await measureGraded(c, t, settings, fpsA, nodesNow);
              if (!sc || round === 4) break;
              stS.sc = sc;
              const adj = scopeAdjust(stS, r.scopeWant, mode);
              if (!adj.changed) { notes.push(round === 0 ? 'Scopes geprüft: ok' : 'Scopes geprüft: im Ziel'); break; }
              const wheelsChanged = ['offset', 'gain', 'gamma'].some((k2) => Math.abs(adj.wheels[k2] - stS.wheels[k2]) > 1e-6);
              if (wheelsChanged) {
                const pr = await patchClipGrade(c, t, [DRX.expWheelEdit(label(settings, 'exp'), adj.wheels, hlVal, settings.sliderCalib)], fpsA);
                if (!pr.ok) { notes.push(`Scope-Korrektur nicht gesetzt (${pr.reason})`); break; }
                nodesNow = pr.raw ? DRX.listNodes(pr.raw) : nodesNow;
              }
              const conChanged = ['slope', 'offset', 'power'].some((k2) => Math.abs(adj.contrast[k2] - stS.contrast[k2]) > 1e-6);
              if (conChanged) {
                const f6 = (v) => (Math.abs(v) < 5e-7 ? 0 : v).toFixed(6), tri6 = (v) => `${f6(v)} ${f6(v)} ${f6(v)}`;
                r.cdl.contrast = { Slope: tri6(adj.contrast.slope), Offset: tri6(adj.contrast.offset), Power: tri6(adj.contrast.power), Saturation: '1' };
                await R.setCDL(t.item, nodeIdx(t, settings, 'contrast'), r.cdl.contrast);
              }
              if (adj.learned && !adj.gainRate && Math.abs(Math.log(adj.r)) > 0.1) {
                // Offset wirkt anders als angenommen → ab sofort umrechnen (auch für die nächsten Clips) und merken
                const k0 = (settings.sliderCalib && settings.sliderCalib.offsetPerStored) || DRX.OFFSET_SIGNAL_PER_STORED;
                settings.sliderCalib = { ...(settings.sliderCalib || {}), offsetPerStored: +(k0 * adj.r).toFixed(5), learnedAt: new Date().toISOString() };
                learnedCalib = settings.sliderCalib;
                // gleicher gespeicherter Wert wie bisher: Modell-Offset × r (Wirkung bleibt), danach r = 1
                adj.wheels = { ...adj.wheels, offset: adj.wheels.offset * adj.r };
                stS.wheels = { ...stS.wheels, offset: stS.wheels.offset * adj.r };
                adj.r = 1;
              }
              notes.push(adj.note);
              stS = { prev: { sc, wheels: stS.wheels }, wheels: adj.wheels, contrast: adj.contrast, ...scopeCtx, r: adj.r };
            }
            st.slider.exp = stS.wheels;
            if (sc) st.scope = { black: +sc.p02.toFixed(3), mid: +sc.subj.toFixed(3), white: +(sc.subjHi ?? sc.p99).toFixed(3), top: +sc.p99.toFixed(3), want: r.scopeWant };
          }
          if (!sameExp && (r.dark || st.scope)) {
            const ui = DRX.expWheelUi(st.slider.exp, settings.sliderCalib);
            notes.push(`EXP-Wheels: Offset ${ui.offset.toFixed(2)}, Gain ${ui.gain.toFixed(2)}, Gamma ${ui.gamma.toFixed(3)} (Y=R=G=B)`);
          }

          if (edits.some((e) => e.type === DRX.CT.MOTION)) {
            st.nrApplied = true;
            notes.push(`Temporal NR gesetzt: ${noiseFlag.rec.frames} Frames, Luma ${noiseFlag.rec.luma}, Chroma ${noiseFlag.rec.chroma}${nrCorr ? ' (Mo.Est. aus NR-Vorlage)' : ' – Mo.Est. Type von Hand auf Better'}`);
          }
          sliderNr = !!st.nrApplied;
          if (hlVal) notes.push(`Highlights-Regler ${hlVal}`);
        } else if (prev.exp && wheelsActive(prev.exp)) {
          // EXP hat schon Wheels von AutoGrade – keine CDL obendrauf (würde doppelt wirken), so lassen
          expByWheels = true;
          notes.push(`EXP nicht aktualisiert (${res.reason}) – letzte AutoGrade-Werte bleiben`);
        } else {
          notes.push(`Regler nicht gesetzt (${res.reason}) – Ersatz: CDL/LUT/Marker`);
        }
      }
      // Rauschen: NR-Variante des Node-Baums (Temporal NR vorbereitet), nur wo AutoGrade den Baum gesetzt hat
      if (noisy && !sliderNr && nrTpl && !t.info.compact && st.treeBy === 'autograde' && !st.nrApplied) {
        if (await R.applyDRX(t.item, c.timeline, nrTpl)) {
          t.nodes = await R.nodeMap(t.item);
          if (hasAutoNodes(t.nodes, settings)) st.nrApplied = true;
          else { await R.applyDRX(t.item, c.timeline, templateFile(settings)); t.nodes = await R.nodeMap(t.item); notes.push('NR-Vorlage ohne EXP/BAL/CONTRAST/SAT – nicht verwendet'); }
        }
      }
      let ok = true;
      if (t.info.compact) ok = !!(await R.setCDL(t.item, 1, r.cdl.compact));
      else for (const key of AUTO_KEYS) { if (key === 'exp' && expByWheels) continue; ok = !!(await R.setCDL(t.item, nodeIdx(t, settings, key), r.cdl[key])) && ok; }
      // Highlights: Regler (oben) oder Ersatz-LUT; eine eigene LUT wird entfernt, sobald der Regler greift
      const lutHl = !sliderHl && r.highlights && r.highlights.amount > 0 ? r.highlights : null;
      const hlRes = await setHighlightLut(t.nodes.graph, t.info.compact ? 1 : nodeIdx(t, settings, 'exp'), lutHl, settings, idLut);
      if (lutHl && hlRes !== 'gesetzt') notes.push(`Highlights-LUT nicht gesetzt (${hlRes})`);
      st.corr = {
        exposureStops: r.exposureStops, shadowStops: r.shadowStops, highlightStops: r.highlightStops,
        contrast: r.contrast, pivot: r.pivot, power: r.power, wbGains: r.wbGains, saturation: r.saturation,
        highlights: r.highlights && ((sliderHl && r.highlights.slider) || (lutHl && hlRes === 'gesetzt')) ? { ...r.highlights, via: sliderHl ? 'regler' : 'lut', slider: sliderHl ? st.slider.highlights : null } : null,
        notes: ok ? notes : [...notes, 'CDL konnte nicht gesetzt werden'], ok,
      };
      const flags = flagsOf(st, settings);
      const status = statusOf(st, t.info, flags);
      t.status = status;
      const problems = flags.filter((f) => f.level === 'problem' && FLAG_COLORS[f.code]);
      if (settings.setClipColors) {
        const color = status === 'check' && problems.length ? FLAG_COLORS[problems[0].code][0] : COLORS[status];
        if (color) await R.tryCall(t.item, 'SetClipColor', color);
      }
      if (settings.setMarkers && (st.m.dynamic || st.m.drifting) && st.m.jumpFrame != null) {
        const dyn = st.m.dynamic;
        await R.tryCall(c.timeline, 'AddMarker', st.m.jumpFrame - tStart, dyn ? 'Orange' : 'Yellow',
          dyn ? 'AutoGrade: Lichtsprung' : 'AutoGrade: WB-Drift',
          dyn ? `Belichtung schwankt um ${st.m.expRange.toFixed(1)} Blenden – EXP hier ggf. keyframen.`
            : 'Weißabgleich wandert (Auto-WB?) – BAL ggf. keyframen.', 1, MARKER_TAG);
      }
      if (settings.setMarkers && problems.length && t.visible && t.visible.length) {
        const [a, b] = [...t.visible].sort((x, y) => (y[1] - y[0]) - (x[1] - x[0]))[0];
        let f = Math.floor((a + b) / 2);
        if (f === st.m.jumpFrame) f += 1;
        await R.tryCall(c.timeline, 'AddMarker', f - tStart, FLAG_COLORS[problems[0].code][1], 'AutoGrade: prüfen',
          problems.map((x) => x.text).join(' · '), 1, MARKER_TAG);
      }
    }
    if (settings.setClipColors) {
      for (const [id, t] of live) {
        const st = state.items[id] || {};
        if (st.locked) continue;
        const s = statusOf(st, t.info);
        if (['unknown', 'notemplate', 'nogroup', 'error'].includes(s)) await R.tryCall(t.item, 'SetClipColor', COLORS[s]);
        else if (reanalyze.includes(id)) await R.tryCall(t.item, 'SetClipColor', FLAG_COLORS.cstFallback[0]);
      }
    }
  } finally {
    await back();
  }
  if (learnedCalib) store.saveSettings({ sliderCalib: learnedCalib });
  save(c, state);
  progress({ phase: 'idle' });
  const data = await scan();
  return { ...data, reanalyze: reanalyze.filter((id) => live.has(id)) };
}

/** A/B: die vier AUTO-Nodes aller (nicht gesperrten) Clips ein-/ausschalten. */
async function setAutoEnabled(enabled) {
  if (!live.size) await scan();
  const { settings, state } = await load();
  const back = await R.switchPage('color');
  let n = 0;
  try {
    for (const [id, t] of live) {
      if (state.items[id]?.locked || !t.info.hasTemplate) continue;
      if (t.info.compact) await R.tryCall(t.nodes.graph, 'SetNodeEnabled', 1, !!enabled);
      else for (const key of AUTO_KEYS) await R.tryCall(t.nodes.graph, 'SetNodeEnabled', nodeIdx(t, settings, key), !!enabled);
      n++;
    }
  } finally {
    await back();
  }
  return { clips: n, enabled: !!enabled };
}

// ---------- Look ----------

async function applyLook(presetId, intensity) {
  if (!live.size) await scan();
  const { c, settings, state } = await load();
  const file = presetId === 'none' ? ensureLut(settings, 'identity', 0) : ensureLut(settings, presetId, intensity);
  await R.tryCall(c.project, 'RefreshLUTList');
  const back = await R.switchPage('color');
  let n = 0, missing = 0, failed = 0, k = 0;
  try {
    for (const [id, t] of live) {
      progress({ phase: 'look', done: ++k, total: live.size, text: `Look ${k}/${live.size}` });
      if (state.items[id]?.locked) continue;
      const nm = await R.nodeMap(t.item);
      const li = nm.map[label(settings, 'look')];
      if (!li) { missing++; continue; }
      if (await R.tryCall(nm.graph, 'SetLUT', li, file)) n++; else failed++;
    }
  } finally {
    await back();
  }
  store.saveSettings({ look: { preset: presetId, intensity } });
  progress({ phase: 'idle' });
  return { applied: n, missing, failed, file };
}

// ---------- Template & Gruppen ----------

/**
 * Exportiert ein Gallery-Still und liefert die zugehörige Grade-Datei (.drx).
 * Resolve schreibt die .drx als Begleitdatei zum exportierten Bild (dpx/tif/…).
 */
async function exportStillDrx(album, still, dir, prefix) {
  store.ensureDir(dir);
  for (const format of ['drx', 'dpx', 'tif', 'png']) {
    const before = new Set(fs.readdirSync(dir));
    await R.tryCall(album, 'ExportStills', [still], dir, prefix, format);
    const fresh = fs.readdirSync(dir).filter((f) => !before.has(f));
    const drx = fresh.find((f) => /\.drx$/i.test(f));
    for (const f of fresh) if (f !== drx) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) { /* egal */ } }
    if (drx) return path.join(dir, drx);
  }
  return null;
}

/** Prüft (soweit lesbar), ob eine DRX die vier Node-Labels enthält. true / false / null = nicht erkennbar. */
function drxHasLabels(file, settings) {
  try {
    const buf = fs.readFileSync(file);
    const texts = [buf.toString('latin1'), buf.toString('utf16le')];
    const labels = AUTO_KEYS.map((k) => label(settings, k));
    const hit = (t, l) => new RegExp(`(^|[^A-Za-z0-9])${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`, 'i').test(t);
    if (texts.some((t) => labels.every((l) => hit(t, l)))) return true;
    return texts.some((t) => /label/i.test(t)) ? false : null;
  } catch (_) { return null; }
}

let galleryRefs = new Map();
/** Alle Stills der Gallery (PowerGrade-Alben zuerst) – dort liegt üblicherweise der Node-Baum. */
async function listGalleryStills() {
  const { c } = await load();
  const gallery = await R.call(c.project, 'GetGallery');
  galleryRefs = new Map();
  const out = [];
  const sets = [['PowerGrade', await R.tryCall(gallery, 'GetGalleryPowerGradeAlbums')], ['Stills', await R.tryCall(gallery, 'GetGalleryStillAlbums')]];
  for (const [kind, albums] of sets) {
    let a = 0;
    for (const album of R.toArray(albums)) {
      const albumName = (await R.tryCall(gallery, 'GetAlbumName', album)) || `${kind} ${++a}`;
      let i = 0;
      for (const still of R.toArray(await R.tryCall(album, 'GetStills'))) {
        const id = `${kind}/${albumName}/${++i}`;
        galleryRefs.set(id, { album, still });
        out.push({ id, kind, album: albumName, index: i, label: (await R.tryCall(album, 'GetLabel', still)) || '' });
      }
    }
  }
  return out;
}

const TEMPLATE_NAMES = { main: 'AutoGrade_NodeTree.drx', nr: 'AutoGrade_NodeTree_NR.drx' };
function adoptTemplate(drx, settings, source, kind = 'main') {
  store.ensureDir(TEMPLATE_DIR);
  const dest = path.join(TEMPLATE_DIR, TEMPLATE_NAMES[kind]);
  if (path.resolve(drx) !== dest) fs.copyFileSync(drx, dest);
  const keep = new Set(Object.values(TEMPLATE_NAMES));
  for (const f of fs.readdirSync(TEMPLATE_DIR)) if (!keep.has(f)) { try { fs.unlinkSync(path.join(TEMPLATE_DIR, f)); } catch (_) { /* egal */ } }
  store.saveSettings(kind === 'nr' ? { nrTemplatePath: dest } : { templatePath: dest });
  return { templatePath: dest, source, kind, verified: drxHasLabels(dest, settings) };
}

/** Node-Baum aus einem Gallery-Still übernehmen. */
async function useGalleryStill(id) {
  const { settings } = await load();
  if (!galleryRefs.has(id)) await listGalleryStills();
  const ref = galleryRefs.get(id);
  if (!ref) throw new Error('Still nicht gefunden – Liste neu laden.');
  const tmp = path.join(store.ROOT, 'tmp_stills');
  const drx = await exportStillDrx(ref.album, ref.still, tmp, `ag_${Date.now()}`);
  if (!drx) throw new Error('Das Still ließ sich nicht exportieren.');
  const r = adoptTemplate(drx, settings, `Gallery: ${id}`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* egal */ }
  await scan();
  return r;
}

/** Node-Baum aus einer Datei: .drx direkt oder die .drx neben einem exportierten .dpx. */
async function useTemplateFile(file) {
  const { settings } = await load();
  let drx = file;
  if (!/\.drx$/i.test(file)) {
    const dir = path.dirname(file), base = path.basename(file, path.extname(file)).toLowerCase();
    const sib = fs.readdirSync(dir).find((f) => /\.drx$/i.test(f) && path.basename(f, path.extname(f)).toLowerCase() === base);
    if (!sib) throw new Error(`Neben „${path.basename(file)}“ liegt keine gleichnamige .drx. Still in Resolve mit Rechtsklick → Export sichern (schreibt .dpx + .drx).`);
    drx = path.join(dir, sib);
  }
  if (!fs.existsSync(drx)) throw new Error('Datei nicht gefunden.');
  const r = adoptTemplate(drx, settings, path.basename(drx));
  await scan();
  return r;
}

/** Sucht den Node-Baum selbst in der Gallery: erst nach Label, dann per Export + Prüfung der Node-Labels. */
async function findTemplateInGallery() {
  const { settings } = await load();
  const stills = await listGalleryStills();
  if (!stills.length) return { found: false, checked: 0 };
  const named = stills.filter((x) => /node|tree|baum|template|vorlage|fsa|standard/i.test(`${x.label} ${x.album}`));
  const order = [...named, ...stills.filter((x) => !named.includes(x))].slice(0, 60);
  const tmp = path.join(store.ROOT, 'tmp_stills');
  let checked = 0, unknown = null;
  try {
    for (const st of order) {
      progress({ phase: 'gallery', done: ++checked, total: order.length, text: `Prüfe Gallery-Stills ${checked}/${order.length}` });
      const ref = galleryRefs.get(st.id);
      const drx = await exportStillDrx(ref.album, ref.still, tmp, `ag_${checked}`);
      if (!drx) continue;
      const ok = drxHasLabels(drx, settings);
      if (ok === true) { const r = adoptTemplate(drx, settings, `Gallery: ${st.id}${st.label ? ` „${st.label}“` : ''}`); await scan(); return { found: true, checked, ...r }; }
      if (ok === null && !unknown && named.includes(st)) unknown = { st, drx: fs.readFileSync(drx) };
    }
    // Labels in der Datei nicht lesbar: ein eindeutig benanntes Still trotzdem übernehmen
    if (unknown && named.length === 1) {
      const f = path.join(tmp, 'named.drx'); fs.writeFileSync(f, unknown.drx);
      const r = adoptTemplate(f, settings, `Gallery: ${unknown.st.id} „${unknown.st.label}“`); await scan();
      return { found: true, checked, ...r };
    }
    return { found: false, checked };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* egal */ }
    progress({ phase: 'idle' });
  }
}


/** kind 'main' = Standard-Node-Baum · 'nr' = gleicher Baum mit eingestellter Temporal NR im Node NR. */
async function createTemplate(kind = 'main') {
  const { c, settings } = await load();
  const back = await R.switchPage('color');
  try {
    const item = await R.call(c.timeline, 'GetCurrentVideoItem');
    if (!item) throw new Error('Kein Clip unter dem Playhead.');
    const nm = await R.nodeMap(item);
    const miss = AUTO_KEYS.map((k) => label(settings, k)).filter((l) => !nm.map[l]);
    if (miss.length) throw new Error(`Am aktuellen Clip fehlen Nodes mit Label: ${miss.join(', ')}`);
    const gallery = await R.call(c.project, 'GetGallery');
    const album = await R.call(gallery, 'GetCurrentStillAlbum');
    const still = await R.call(c.timeline, 'GrabStill');
    if (!still) throw new Error('Still konnte nicht erstellt werden.');
    const tmp = path.join(store.ROOT, 'tmp_stills');
    const exported = await exportStillDrx(album, still, tmp, `ag_${Date.now()}`);
    await R.tryCall(album, 'DeleteStills', [still]);
    if (!exported) throw new Error('Still-Export fehlgeschlagen (keine .drx geschrieben).');
    const drx = adoptTemplate(exported, settings, 'Clip unter Playhead', kind === 'nr' ? 'nr' : 'main').templatePath;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* egal */ }
    const tools = {};
    for (const k of AUTO_KEYS) tools[label(settings, k)] = await R.tryCall(nm.graph, 'GetToolsInNode', nm.map[label(settings, k)]);
    return { templatePath: drx, kind, nodes: nm.map, hasLook: !!nm.map[label(settings, 'look')], tools };
  } finally {
    await back();
  }
}

async function applyTemplate(ids, force) {
  const { c, settings, state } = await load();
  const tpl = templateFile(settings);
  if (!tpl) throw new Error('Kein Template gespeichert.');
  const back = await R.switchPage('color');
  let n = 0;
  try {
    for (const id of ids) {
      const t = live.get(id);
      if (!t || state.items[id]?.locked) continue;
      if (t.info.hasTemplate && !force) continue;
      if (await R.applyDRX(t.item, c.timeline, tpl)) n++;
    }
  } finally {
    await back();
  }
  await scan();
  return { applied: n };
}

/**
 * Setzt eine Transformation auf Node 1 eines Gruppen-Graphen: zuerst als DCTL (exakt), sonst als 3D-LUT.
 * Fasst Nodes nicht an, die schon etwas Fremdes enthalten (z. B. einen echten CST-Effekt).
 */
/** CST-Dateien neu schreiben, wenn sich der Inhalt geändert hat (nach Updates rechnet Resolve sonst mit der alten Datei). */
function writeIfChanged(file, text) {
  try { if (fs.readFileSync(file, 'utf8') === text) return false; } catch (_) { /* neu */ }
  fs.writeFileSync(file, text);
  return true;
}

async function fillGroupGraph(graph, dir, dctlName, dctlText, cubeName, cubeText, replace) {
  if (!graph) return 'kein Graph';
  const n = (await R.tryCall(graph, 'GetNumNodes')) || 0;
  if (n < 1) return 'kein Node vorhanden';
  const curLut = String((await R.tryCall(graph, 'GetLUT', 1)) || '');
  const tools = R.toArray(await R.tryCall(graph, 'GetToolsInNode', 1)).filter((t) => !/lut/i.test(String(t)));
  const base = (f) => path.basename(String(f)).replace(/\.(dctl|cube)$/i, '');
  // eigene Datei für einen anderen Zweck (z. B. andere Ausgabe) → austauschen; fremde Nodes bleiben
  const ours = /AutoGrade_/.test(curLut);
  const stale = ours && replace && replace.test(curLut) && base(curLut) !== base(dctlName);
  if (ours && !stale) return /\.dctl$/i.test(curLut) ? 'DCTL' : '3D-LUT';
  if (!stale && (n > 1 || curLut || tools.length)) return 'vorhanden (nicht verändert)';
  const tryFile = async (name, text) => {
    const file = path.join(dir, name);
    writeIfChanged(file, text());
    return file;
  };
  const check = async () => { const l = String((await R.tryCall(graph, 'GetLUT', 1)) || ''); return /AutoGrade_/.test(l) && base(l) === base(dctlName); };
  const dctl = await tryFile(dctlName, dctlText);
  if ((await R.tryCall(graph, 'SetLUT', 1, dctl)) && (await check())) return 'DCTL';
  const cube = await tryFile(cubeName, cubeText);
  if ((await R.tryCall(graph, 'SetLUT', 1, cube)) && (await check())) return '3D-LUT';
  return 'fehlgeschlagen';
}

/**
 * Ausgabe-Farbraum umschalten (Rec.709 2.4 / 2.2, DCI-P3): Post-Clip aller Gruppen, die AutoGrade befüllt hat,
 * bekommt die neue Transformation; fremde/handgebaute CSTs bleiben. Bei RCM: Projekt-Ausgabefarbraum.
 */
/** Knie der Sättigungskompression im Post-Clip, oder null wenn aus (Standard). */
const satKneeOf = (settings) => (settings.highlightSatCompression ? (Number.isFinite(settings.highlightSatKnee) ? settings.highlightSatKnee : 0.8) : null);

async function applyOutput(output, opts = {}) {
  if (!CST.OUTPUTS[output]) throw new Error(`Unbekannte Ausgabe: ${output}`);
  const patch = { outputTransform: output };
  if (typeof opts.satCompression === 'boolean') patch.highlightSatCompression = opts.satCompression;
  if (Number.isFinite(opts.satKnee)) patch.highlightSatKnee = Math.min(0.95, Math.max(0.5, opts.satKnee));
  store.saveSettings(patch);
  const { c, settings } = await load();
  const o = CST.outputOf(output);
  const report = [];
  if (settings.pipeline !== 'groups') {
    await R.tryCall(c.project, 'SetSetting', 'colorSpaceOutput', o.rcm);
    const have = await R.tryCall(c.project, 'GetSetting', 'colorSpaceOutput');
    return { output, rcm: { want: o.rcm, have, ok: String(have) === o.rcm }, groups: report };
  }
  const dir = path.join(settings.lutDir, 'CST');
  const sk = satKneeOf(settings);
  try { store.ensureDir(dir); } catch (e) { throw new Error(`LUT-Ordner nicht beschreibbar (${dir}). setup.sh ausführen. ${e.message}`); }
  const f = path.join(dir, CST.files.out('dctl', output, sk));
  writeIfChanged(f, CST.build.outDctl(output, sk));
  await R.tryCall(c.project, 'RefreshLUTList');
  const back = await R.switchPage('color');
  try {
    for (const [name, g] of await groupMap(c.project)) {
      const post = await fillGroupGraph(await R.tryCall(g, 'GetPostClipNodeGraph'), dir, CST.files.out('dctl', output, sk), () => CST.build.outDctl(output, sk),
        CST.files.out('cube', output, sk), () => CST.build.outCube(output, sk), /AutoGrade_DWG_to_/);
      report.push({ name: (await R.tryCall(g, 'GetName')) || name, post });
    }
  } finally {
    await back();
  }
  // Messungen bleiben gültig (szenenbezogen); die Scope-Prüfung misst beim nächsten Anwenden die neue Ausgabe
  return { output, satKnee: sk, groups: report };
}

/**
 * Auto-Setup: Projekt einstellen, Color Groups anlegen und deren Pre-/Post-Clip befüllen.
 * Ersetzt die Schritte 1–3 der FSA-Doku.
 */
async function autoSetup() {
  const first = await scan();
  const { c, settings } = await load();
  const project = await fixProject();
  // Immer alle Gruppen anlegen – falls später Material anderer Kameras dazukommt
  const wanted = new Set(allGroups(settings.profiles));
  for (const g of first.missingGroups) wanted.add(g);
  for (const [, t] of live) if (t.info.group) wanted.add(t.info.group);
  const dir = path.join(settings.lutDir, 'CST');
  try { store.ensureDir(dir); } catch (e) {
    throw new Error(`LUT-Ordner nicht beschreibbar (${dir}). setup.sh ausführen. ${e.message}`);
  }
  // Dateien zuerst schreiben, dann Resolve die LUT-Liste neu einlesen lassen (DCTLs werden dabei kompiliert)
  for (const name of wanted) {
    if (!CST.supports(name)) continue;
    const f = path.join(dir, CST.files.cam(name, 'dctl'));
    writeIfChanged(f, CST.build.camDctl(name));
  }
  const out = settings.outputTransform;
  const sk = satKneeOf(settings);
  const outF = path.join(dir, CST.files.out('dctl', out, sk));
  writeIfChanged(outF, CST.build.outDctl(out, sk));
  await R.tryCall(c.project, 'RefreshLUTList');

  const back = await R.switchPage('color');
  const report = [];
  try {
    let have = await groupMap(c.project);
    for (const name of wanted) {
      let g = have.get(name.toLowerCase()), created = false;
      if (!g) {
        g = await R.tryCall(c.project, 'AddColorGroup', name);
        created = !!g;
        if (!g) { report.push({ name, created: false, pre: 'Gruppe konnte nicht angelegt werden', post: '–' }); continue; }
      }
      const pre = CST.supports(name)
        ? await fillGroupGraph(await R.tryCall(g, 'GetPreClipNodeGraph'), dir, CST.files.cam(name, 'dctl'), () => CST.build.camDctl(name),
          CST.files.cam(name, 'cube'), () => CST.build.camCube(name))
        : 'keine Formel hinterlegt – CST von Hand';
      const post = await fillGroupGraph(await R.tryCall(g, 'GetPostClipNodeGraph'), dir, CST.files.out('dctl', out, sk), () => CST.build.outDctl(out, sk),
        CST.files.out('cube', out, sk), () => CST.build.outCube(out, sk), /AutoGrade_DWG_to_/);
      report.push({ name, created, pre, post });
    }
  } finally {
    await back();
  }
  let template = { found: !!templateFile(store.loadSettings()), checked: 0 };
  if (!template.found) template = await findTemplateInGallery();
  const data = await scan();
  return { project, groups: report, template, data };
}

// ---------- Einzelaktionen ----------

async function resetClip(id) {
  const { c, settings, state } = await load();
  const t = live.get(id);
  if (!t) throw new Error('Clip nicht gefunden – neu einlesen.');
  const back = await R.switchPage('color');
  try {
    if (t.info.compact) await R.setCDL(t.item, 1, IDENTITY_CDL);
    else for (const key of AUTO_KEYS) {
      const i = nodeIdx(t, settings, key);
      if (i) await R.setCDL(t.item, i, IDENTITY_CDL);
    }
    await setHighlightLut(t.nodes.graph, t.info.compact ? 1 : nodeIdx(t, settings, 'exp'), null, settings, ensureLut(settings, 'identity', 0));
    const st0 = state.items[id] || {};
    if (sliderActive(st0) && !t.info.compact) {
      const fps = parseFloat(await R.call(c.timeline, 'GetSetting', 'timelineFrameRate')) || 25;
      const r = await patchClipGrade(c, t, [DRX.expWheelEdit(label(settings, 'exp'), null, 0, settings.sliderCalib)], fps);
      if (r.ok) st0.slider = { ...st0.slider, highlights: 0, exp: { offset: 0, gain: 1, gamma: 0 }, base: null };
    }
    await R.tryCall(t.item, 'ClearClipColor');
  } finally {
    await back();
  }
  const st = state.items[id] || {};
  delete st.m; delete st.corr; delete st.fingerprint; delete st.forceGroup; delete st.cstFallback;
  save(c, state);
  return scan();
}

/** Zurück zum Grade von vor AutoGrade: lädt die erste lokale Version, die nicht die AutoGrade-Version ist. */
async function restoreOriginal(ids) {
  if (!live.size) await scan();
  const { settings, state } = await load();
  const back = await R.switchPage('color');
  let n = 0;
  try {
    for (const [id, t] of live) {
      if (ids && !ids.includes(id)) continue;
      if (state.items[id]?.locked) continue;
      const list = R.toArray(await R.tryCall(t.item, 'GetVersionNameList', 0));
      const orig = list.find((v) => v !== settings.versionName);
      const cur = await R.tryCall(t.item, 'GetCurrentVersion');
      if (orig && cur && cur.versionName === settings.versionName && (await R.tryCall(t.item, 'LoadVersionByName', orig, 0))) n++;
    }
  } finally {
    await back();
  }
  const data = await scan();
  return { restored: n, data };
}

async function setLocked(id, locked) {
  const { c, state } = await load();
  (state.items[id] || (state.items[id] = {})).locked = !!locked;
  save(c, state);
  return scan();
}

async function setCamera(id, profileId) {
  const { c, state } = await load();
  const st = state.items[id] || (state.items[id] = {});
  if (profileId) st.manualCamera = profileId; else delete st.manualCamera;
  delete st.forceGroup; delete st.cstFallback; // Handentscheidung schlägt den Rec.709-Fallback
  st.fingerprint = null;
  save(c, state);
  return scan();
}

async function forgetAnalysis(ids) {
  const { c, state } = await load();
  for (const id of ids) if (state.items[id]) state.items[id].fingerprint = null;
  save(c, state);
  return scan();
}

// ---------- Diagnose ----------

const PROJECT_KEYS = [
  'colorScienceMode', 'rcmPresetMode', 'separateColorSpaceAndGamma', 'colorSpaceInput', 'colorSpaceTimeline',
  'colorSpaceOutput', 'inputDRT', 'outputDRT', 'timelineResolutionWidth', 'timelineResolutionHeight', 'timelineFrameRate',
];
const RECOMMENDED = {
  rcm: [
    ['colorScienceMode', 'davinciYRGBColorManagedv2'], ['rcmPresetMode', 'Custom'], ['separateColorSpaceAndGamma', '0'],
    ['colorSpaceTimeline', 'DaVinci WG/Intermediate'], ['colorSpaceOutput', null],
    ['inputDRT', 'DaVinci'], ['outputDRT', 'DaVinci'],
  ],
  // Ohne RCM bestimmt der Timeline-Farbraum, wie "Gamma: Linear" (BAL) und "HSV" (SAT) im Node rechnen.
  groups: [['colorScienceMode', 'davinciYRGB'], ['colorSpaceTimeline', 'DaVinci WG/Intermediate']],
};

/** Empfohlene Projektwerte; der Ausgabefarbraum folgt dem Ausgabe-Schalter. */
const recommended = (settings) => RECOMMENDED[settings.pipeline === 'groups' ? 'groups' : 'rcm']
  .map(([k, v]) => [k, v ?? CST.outputOf(settings.outputTransform).rcm]);

async function checkProject() {
  const { c, settings } = await load();
  const values = {};
  for (const k of PROJECT_KEYS) values[k] = await R.tryCall(c.project, 'GetSetting', k);
  const checks = recommended(settings)
    .map(([k, v]) => ({ key: k, want: v, have: values[k], ok: String(values[k]) === v }));
  const groups = [];
  for (const [, g] of await groupMap(c.project)) {
    const pre = await R.tryCall(g, 'GetPreClipNodeGraph'), post = await R.tryCall(g, 'GetPostClipNodeGraph');
    groups.push({
      name: await R.tryCall(g, 'GetName'),
      pre: pre ? (await R.tryCall(pre, 'GetNumNodes')) || 0 : 0,
      post: post ? (await R.tryCall(post, 'GetNumNodes')) || 0 : 0,
      clips: R.toArray(await R.tryCall(g, 'GetClipsInTimeline')).length,
    });
  }
  return { pipeline: settings.pipeline, values, checks, groups };
}

async function fixProject() {
  const { c, settings } = await load();
  const results = [];
  for (const [k, v] of recommended(settings)) {
    const before = await R.tryCall(c.project, 'GetSetting', k);
    if (String(before) === v) { results.push({ key: k, ok: true, have: before }); continue; }
    await R.tryCall(c.project, 'SetSetting', k, v);
    const after = await R.tryCall(c.project, 'GetSetting', k);
    results.push({ key: k, ok: String(after) === v, have: after, want: v });
  }
  return results;
}

async function dumpCurrentClip() {
  const { c } = await load();
  const item = await R.call(c.timeline, 'GetCurrentVideoItem');
  if (!item) throw new Error('Kein Clip unter dem Playhead.');
  const mpi = await R.tryCall(item, 'GetMediaPoolItem');
  const nm = await R.nodeMap(item);
  const nodes = [];
  for (let i = 1; i <= nm.count; i++) {
    nodes.push({
      index: i, label: await R.tryCall(nm.graph, 'GetNodeLabel', i),
      tools: await R.tryCall(nm.graph, 'GetToolsInNode', i), lut: await R.tryCall(nm.graph, 'GetLUT', i),
    });
  }
  const g = await R.tryCall(item, 'GetColorGroup');
  return {
    name: await R.tryCall(item, 'GetName'),
    uniqueId: await R.tryCall(item, 'GetUniqueId'),
    colorGroup: g ? await R.tryCall(g, 'GetName') : null,
    nodes,
    clipProperty: mpi ? await R.tryCall(mpi, 'GetClipProperty') : null,
    metadata: mpi ? await R.tryCall(mpi, 'GetMetadata') : null,
  };
}

// ---------- Selbsttest: Regler-Zugriff am echten Resolve ----------

/**
 * Am Clip unter dem Playhead: Grade exportieren, Highlights −50 im Node EXP (sonst Node 1) setzen, anwenden,
 * Wirkung über TimelineItem.ExportLUT messen, zurücklesen, Original wiederherstellen. Ergebnis kalibriert
 * den Highlights-Regler gegen den eigenen Rolloff.
 */
async function testSliders() {
  const { c, settings } = await load();
  const rep = {
    node: process.versions.node, electron: process.versions.electron || null, zstd: DRX.hasZstd, steps: [],
  };
  const step = (name, ok, detail) => { rep.steps.push({ name, ok, detail: detail ?? null }); return ok; };
  if (!step('zstd in Electron-Node', DRX.hasZstd, `Node ${process.versions.node}`)) return rep;
  const back = await R.switchPage('color');
  const tmp = path.join(GRADE_DIR, 'selftest');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* egal */ }
  store.ensureDir(tmp);
  let origFile = null, item = null, graph = null;
  try {
    item = await R.call(c.timeline, 'GetCurrentVideoItem');
    if (!step('Clip unter dem Playhead', !!item)) return rep;
    graph = await R.call(item, 'GetNodeGraph');
    const nm = await R.nodeMap(item);
    const bad = await unsafeTools(graph, nm.count);
    if (!step('keine Magic Mask o. ä.', !bad.length, bad.join(', ') || null)) return rep;
    origFile = await exportClipGrade(c, item, null, 25, 'selftest');
    fs.renameSync(origFile, path.join(tmp, 'original.drx')); origFile = path.join(tmp, 'original.drx');
    const xml = fs.readFileSync(origFile, 'utf8');
    const raw = DRX.readClipBody(xml);
    rep.version = (/DbAppVer="([^"]+)"/.exec(xml) || [])[1] || null;
    rep.nodes = DRX.listNodes(raw).map((n) => ({ index: n.index, label: n.label, correctors: n.correctors.map((x) => x.type) }));
    if (!step('Grade lesen + byte-genau schreiben', DRX.roundTrips(raw))) return rep;
    if (!step('keine Keyframes', !DRX.hasKeyframes(raw))) return rep;
    const expLabel = label(settings, 'exp');
    const target = rep.nodes.find((n) => n.label.toUpperCase() === expLabel) ? { label: expLabel } : { index: 1 };
    rep.target = target.label || `Node ${target.index}`;
    const lutA = path.join(tmp, 'before.cube'), lutB = path.join(tmp, 'after.cube');
    const lutType = c.resolve.EXPORT_LUT_33PTCUBE ?? 1;
    const okA = await R.tryCall(item, 'ExportLUT', lutType, lutA);
    step('ExportLUT vorher', !!okA && fs.existsSync(lutA));
    const V = -50;
    const r = DRX.patchNodes(raw, [{ ...target, type: DRX.CT.PRIMARY, set: { [DRX.P.HIGHLIGHTS]: V } }]);
    const pf = path.join(tmp, 'patched.drx');
    fs.writeFileSync(pf, DRX.writeClipBody(xml, r.raw));
    if (!step('ApplyGradeFromDRX (Highlights −50)', !!(await R.tryCall(graph, 'ApplyGradeFromDRX', pf, 0)))) return rep;
    const readFile = await exportClipGrade(c, item, null, 25, 'selftest_read');
    const readRaw = DRX.readClipBody(fs.readFileSync(readFile, 'utf8'));
    fs.unlinkSync(readFile);
    const got = target.label ? DRX.nodeParams(readRaw, target.label, DRX.CT.PRIMARY) : DRX.nodeParamsByIndex(readRaw, target.index, DRX.CT.PRIMARY);
    const hv = got && got[DRX.P.HIGHLIGHTS] ? got[DRX.P.HIGHLIGHTS].f32 : null;
    step('Wert nach dem Anwenden zurückgelesen', hv === V, hv);
    rep.otherNodesUnchanged = DRX.listNodes(readRaw).length === DRX.listNodes(raw).length;
    const okB = await R.tryCall(item, 'ExportLUT', lutType, lutB);
    if (okA && okB && fs.existsSync(lutA) && fs.existsSync(lutB)) {
      const ga = DRX.cubeGray(DRX.parseCube(fs.readFileSync(lutA, 'utf8')));
      const gb = DRX.cubeGray(DRX.parseCube(fs.readFileSync(lutB, 'utf8')));
      const { highlightCurve } = require('./correction');
      rep.gray = ga.map(([x, a], i) => [+x.toFixed(3), +a.toFixed(4), +gb[i][1].toFixed(4)]);
      const lowDelta = Math.max(...ga.filter(([x]) => x < 0.3).map(([, a], i) => Math.abs(a - gb[i][1])));
      const cal = DRX.calibrateHighlights(ga, gb, V, highlightCurve);
      step('Highlights wirken (Lichter runter, Tiefen fast gleich)', !!cal && lowDelta < 0.02, cal ? { ...cal, lowDelta: +lowDelta.toFixed(4) } : { lowDelta });
      if (cal && lowDelta < 0.02) { store.saveSettings({ sliderCalib: { highlightsPerAmount: +cal.highlightsPerAmount.toFixed(1), at: new Date().toISOString(), resolve: rep.version } }); rep.calibrated = true; }
      // EXP-Wheels: Gain 1.20 (Y=R=G=B) muss ×1.20 wirken (nicht ×1.44); Offset-Rad kalibrieren
      const probe = async (wheels, name) => {
        const pr = DRX.patchNodes(raw, [{ ...DRX.expWheelEdit(target.label || 'X', wheels, 0, { offsetPerStored: 1 }), ...target }]);
        const f = path.join(tmp, `${name}.drx`), lut = path.join(tmp, `${name}.cube`);
        fs.writeFileSync(f, DRX.writeClipBody(xml, pr.raw));
        if (!(await R.tryCall(graph, 'ApplyGradeFromDRX', f, 0))) return null;
        if (!(await R.tryCall(item, 'ExportLUT', lutType, lut)) || !fs.existsSync(lut)) return null;
        const g = DRX.cubeGray(DRX.parseCube(fs.readFileSync(lut, 'utf8')));
        // Wirkung im Eingangsraum: f(x) = vorher⁻¹(nachher(x)), gemittelt über die Mitten
        const pts = g.filter(([x]) => x >= 0.3 && x <= 0.5).map(([x, y]) => [x, DRX.invertGray(ga, y)]).filter(([, fx]) => fx != null);
        return pts.length ? pts : null;
      };
      const gp = await probe({ offset: 0, gain: 1.2, gamma: 0 }, 'gain');
      // Gamma des EXP-Nodes erkennen: Linear → gleichmäßige Verschiebung um log2(1.2) Blenden (im DI konstant),
      // Log (DI) → Multiplikation ×1.2 (Verschiebung wächst mit der Helligkeit)
      let linear = false;
      if (gp && gp.length >= 2) {
        const lo = gp[0], hi = gp[gp.length - 1];
        const dLo = lo[1] - lo[0], dHi = hi[1] - hi[0];
        const growth = dLo > 1e-4 ? dHi / dLo : null; // Linear ≈ 1, Log ≈ hi/lo
        const evMid = ((dLo + dHi) / 2) / 0.07329248; // Blenden
        const space = growth != null && growth < 1.25 && Math.abs(evMid - Math.log2(1.2)) < 0.08 ? 'linear'
          : growth != null && Math.abs(growth - hi[0] / lo[0]) < 0.25 ? 'di' : null;
        step('EXP-Node: Gamma erkannt', !!space, space ? { gamma: space === 'linear' ? 'Linear (Blueprint)' : 'Log / DaVinci Intermediate', blenden: +evMid.toFixed(3), wachstum: +growth.toFixed(2) } : 'unklar');
        if (space) { store.saveSettings({ expNodeSpace: space }); rep.expNodeSpace = space; }
        linear = space === 'di' && Math.abs(gp.reduce((a2, [x, fx]) => a2 + fx / x, 0) / gp.length - 1.2) < 0.04;
        if (space === 'linear') step('Gain 1.20 (alle 4 gleich) wirkt wie +0.26 Blenden', Math.abs(evMid - 0.263) < 0.06, +evMid.toFixed(3));
      } else step('EXP-Node: Gamma erkannt', false, 'nicht messbar');
      const STORED = 0.3;
      const op = await probe({ offset: STORED, gain: 1, gamma: 0 }, 'offset');
      const delta = op ? op.reduce((a2, [x, fx]) => a2 + (fx - x), 0) / op.length : null;
      const kOff = delta != null ? delta / STORED : null;
      const plausible = kOff != null && kOff > 0.05 && kOff < 0.6;
      if (rep.expNodeSpace !== 'linear') step('Offset-Rad: Wirkung pro Einheit', plausible, kOff != null ? { gemessen: +kOff.toFixed(4), standard: +DRX.OFFSET_SIGNAL_PER_STORED.toFixed(4) } : 'nicht messbar');
      if (linear && plausible) {
        const cur = store.loadSettings().sliderCalib || {};
        store.saveSettings({ sliderCalib: { ...cur, offsetPerStored: +kOff.toFixed(5), at: new Date().toISOString(), resolve: rep.version } });
        rep.offsetCalibrated = true;
      }
    } else step('Wirkung messen (ExportLUT)', false, 'ExportLUT nicht verfügbar');
  } catch (e) {
    step('Fehler', false, e.message);
  } finally {
    if (origFile && graph && fs.existsSync(origFile)) {
      step('Original-Grade wiederhergestellt', !!(await R.tryCall(graph, 'ApplyGradeFromDRX', origFile, 0)));
    }
    await back();
  }
  rep.ok = rep.steps.every((x) => x.ok);
  return rep;
}

const getSettings = () => store.loadSettings();
const saveSettings = (patch) => store.saveSettings(patch);

module.exports = {
  PROXY_DIR, STILL_DIR, setProgressSink, setImageDecoder, cancel, frameToTc,
  scan, prepareAnalysis, saveMeasurements, applyCorrections, applyLook, setAutoEnabled,
  createTemplate, applyTemplate, autoSetup, restoreOriginal, listGalleryStills, useGalleryStill, useTemplateFile, findTemplateInGallery, resetClip, setLocked, setCamera, forgetAnalysis,
  checkProject, fixProject, dumpCurrentClip, getSettings, saveSettings, testSliders, applyOutput,
};
