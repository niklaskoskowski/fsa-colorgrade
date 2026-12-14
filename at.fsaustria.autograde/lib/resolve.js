/*
 * AutoGrade – Zugriff auf die DaVinci Resolve Scripting-API (Workflow Integration, JavaScript).
 * Alle Aufrufe werden mit await ausgeführt – das funktioniert für synchrone und asynchrone API-Varianten.
 */
'use strict';
const fs = require('fs');
const path = require('path');

let WI = null;
let resolveObj = null;

async function init(pluginDir, pluginId) {
  if (resolveObj) return resolveObj;
  if (!WI) WI = require(path.join(pluginDir, 'WorkflowIntegration.node'));
  const ok = await WI.Initialize(pluginId);
  if (!ok) throw new Error('WorkflowIntegration.Initialize fehlgeschlagen – läuft DaVinci Resolve Studio?');
  resolveObj = await WI.GetResolve();
  if (!resolveObj) throw new Error('Resolve-Objekt nicht verfügbar.');
  return resolveObj;
}

function cleanup() {
  try { if (WI && WI.CleanUp) WI.CleanUp(); } catch (_) { /* egal */ }
  resolveObj = null;
}

const has = (o, n) => !!o && typeof o[n] === 'function';

async function call(obj, name, ...args) {
  if (!has(obj, name)) throw new Error(`Resolve-API-Funktion fehlt: ${name} (Resolve aktualisieren?)`);
  return await obj[name](...args);
}

async function tryCall(obj, name, ...args) {
  try {
    if (!has(obj, name)) return undefined;
    return await obj[name](...args);
  } catch (_) {
    return undefined;
  }
}

const toArray = (x) => (Array.isArray(x) ? x : x && typeof x === 'object' ? Object.values(x) : []);

async function context() {
  if (!resolveObj) throw new Error('Nicht mit Resolve verbunden.');
  const pm = await call(resolveObj, 'GetProjectManager');
  const project = await call(pm, 'GetCurrentProject');
  if (!project) throw new Error('Kein Projekt geöffnet.');
  const timeline = await call(project, 'GetCurrentTimeline');
  if (!timeline) throw new Error('Keine Timeline geöffnet.');
  return {
    resolve: resolveObj,
    pm,
    project,
    timeline,
    projectName: await call(project, 'GetName'),
    timelineName: await call(timeline, 'GetName'),
  };
}

/** Wechselt die Seite und gibt eine Funktion zum Zurückwechseln zurück. */
async function switchPage(page) {
  const prev = await tryCall(resolveObj, 'GetCurrentPage');
  if (prev !== page) await tryCall(resolveObj, 'OpenPage', page);
  return async () => {
    if (prev && prev !== page) await tryCall(resolveObj, 'OpenPage', prev);
  };
}

/** Intervall-Subtraktion: [[s,e)] minus [[s,e)] */
function subtract(intervals, cuts) {
  let out = intervals.slice();
  for (const [cs, ce] of cuts) {
    const next = [];
    for (const [s, e] of out) {
      if (ce <= s || cs >= e) { next.push([s, e]); continue; }
      if (cs > s) next.push([s, cs]);
      if (ce < e) next.push([ce, e]);
    }
    out = next;
  }
  return out.filter(([s, e]) => e - s > 0);
}

/**
 * Liest alle Videoclips der Timeline inkl. der Bereiche, die im Bild tatsächlich sichtbar sind
 * (Clips auf höheren Spuren verdecken darunterliegende).
 */
async function collectItems(timeline) {
  const nTracks = (await call(timeline, 'GetTrackCount', 'video')) || 0;
  const tracks = [];
  for (let t = 1; t <= nTracks; t++) {
    const enabled = await tryCall(timeline, 'GetIsTrackEnabled', 'video', t);
    if (enabled === false) continue;
    const list = toArray(await call(timeline, 'GetItemListInTrack', 'video', t));
    const items = [];
    for (const item of list) {
      const clipEnabled = await tryCall(item, 'GetClipEnabled');
      if (clipEnabled === false) continue;
      const mpi = await tryCall(item, 'GetMediaPoolItem');
      const start = await call(item, 'GetStart');
      const end = await call(item, 'GetEnd');
      items.push({
        item, mpi, track: t, start, end,
        id: (await tryCall(item, 'GetUniqueId')) || `${t}:${start}`,
        name: await call(item, 'GetName'),
      });
    }
    tracks.push({ t, items });
  }
  const result = [];
  for (let i = 0; i < tracks.length; i++) {
    const above = tracks.slice(i + 1).flatMap((tr) => tr.items.filter((x) => x.mpi).map((x) => [x.start, x.end]));
    for (const it of tracks[i].items) {
      if (!it.mpi) continue;
      it.visible = subtract([[it.start, it.end]], above);
      result.push(it);
    }
  }
  result.sort((a, b) => a.start - b.start || b.track - a.track);
  return result;
}

/** Node-Labels → Index (1-basiert). */
async function nodeMap(item) {
  const graph = await tryCall(item, 'GetNodeGraph');
  if (!graph) return { graph: null, map: {}, count: 0 };
  const count = (await tryCall(graph, 'GetNumNodes')) || 0;
  const map = {};
  for (let i = 1; i <= count; i++) {
    const label = String((await tryCall(graph, 'GetNodeLabel', i)) || '').trim().toUpperCase();
    if (label && !(label in map)) map[label] = i;
  }
  return { graph, map, count };
}

async function setCDL(item, nodeIndex, cdl) {
  return await call(item, 'SetCDL', { NodeIndex: String(nodeIndex), ...cdl });
}

async function applyDRX(item, timeline, drxPath) {
  const graph = await tryCall(item, 'GetNodeGraph');
  if (graph && has(graph, 'ApplyGradeFromDRX')) {
    if (await tryCall(graph, 'ApplyGradeFromDRX', drxPath, 0)) return true;
  }
  return !!(await tryCall(timeline, 'ApplyGradeFromDRX', drxPath, 0, [item])) ||
    !!(await tryCall(timeline, 'ApplyGradeFromDRX', drxPath, 0, item));
}

/** Media-Pool: Clip-ID → Ordnerpfad (für Kameraerkennung über Bin-Namen). */
async function buildBinMap(project) {
  const mp = await call(project, 'GetMediaPool');
  const root = await call(mp, 'GetRootFolder');
  const map = new Map();
  async function walk(folder, prefix) {
    const name = (await tryCall(folder, 'GetName')) || '';
    const p = prefix ? `${prefix}/${name}` : name;
    for (const clip of toArray(await tryCall(folder, 'GetClipList'))) {
      const id = await tryCall(clip, 'GetUniqueId');
      if (id) map.set(id, p);
    }
    for (const sub of toArray(await tryCall(folder, 'GetSubFolderList'))) await walk(sub, p);
  }
  await walk(root, '');
  return map;
}

/**
 * Rendert ein kleines H.264-Proxy des Timeline-Bereichs für die Analyse.
 */
async function renderProxy(project, timeline, opts) {
  const { markIn, markOut, width, height, dir, name, onProgress, isCancelled } = opts;
  fs.mkdirSync(dir, { recursive: true });

  const codecs = (await tryCall(project, 'GetRenderCodecs', 'mp4')) || {};
  const entries = Object.entries(codecs);
  const h264 = entries.find(([k, v]) => /264/.test(k + v) && !/10|422/.test(k)) || entries.find(([k, v]) => /264/.test(k + v));
  if (!h264) throw new Error('Kein H.264-Codec für MP4 gefunden.');
  if (!(await call(project, 'SetCurrentRenderFormatAndCodec', 'mp4', h264[1]))) {
    throw new Error(`Render-Format mp4/${h264[1]} konnte nicht gesetzt werden.`);
  }
  await tryCall(project, 'SetCurrentRenderMode', 1);
  const ok = await call(project, 'SetRenderSettings', {
    SelectAllFrames: false,
    MarkIn: markIn,
    MarkOut: markOut,
    TargetDir: dir,
    CustomName: name,
    ExportVideo: true,
    ExportAudio: false,
    FormatWidth: width,
    FormatHeight: height,
  });
  if (!ok) throw new Error('Render-Einstellungen wurden abgelehnt.');
  const jobId = await call(project, 'AddRenderJob');
  if (!jobId) throw new Error('Render-Job konnte nicht angelegt werden.');

  try {
    const started = (await tryCall(project, 'StartRendering', [jobId], false)) || (await tryCall(project, 'StartRendering', jobId));
    if (!started) throw new Error('Rendern konnte nicht gestartet werden.');
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 400));
    while (await call(project, 'IsRenderingInProgress')) {
      if (isCancelled && isCancelled()) {
        await tryCall(project, 'StopRendering');
        throw new Error('Abgebrochen.');
      }
      const st = (await tryCall(project, 'GetRenderJobStatus', jobId)) || {};
      if (onProgress) onProgress(Number(st.CompletionPercentage) || 0);
      if (Date.now() - t0 > 45 * 60 * 1000) throw new Error('Render-Timeout.');
      await new Promise((r) => setTimeout(r, 500));
    }
    const st = (await tryCall(project, 'GetRenderJobStatus', jobId)) || {};
    if (st.JobStatus && !/complete/i.test(st.JobStatus)) {
      throw new Error(`Rendern fehlgeschlagen: ${st.JobStatus} ${st.Error || ''}`.trim());
    }
  } finally {
    await tryCall(project, 'DeleteRenderJob', jobId);
  }

  const file = fs.readdirSync(dir)
    .filter((f) => f.startsWith(name) && /\.(mp4|mov)$/i.test(f))
    .map((f) => path.join(dir, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  if (!file) throw new Error('Proxy-Datei nicht gefunden.');
  return file;
}

/** Nur für Tests: Mock-Resolve einsetzen. */
function _setResolveForTests(o) { resolveObj = o; }

module.exports = {
  _setResolveForTests, init, cleanup, call, tryCall, has, toArray, context, switchPage,
  collectItems, nodeMap, setCDL, applyDRX, buildBinMap, renderProxy, subtract,
};
