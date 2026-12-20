/*
 * AutoGrade – Einstellungen und Analyse-Cache (pro Projekt + Timeline).
 * Ablage: ~/Library/Application Support/AutoGrade/
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DEFAULT_PROFILES } = require('./cameras');

const ROOT = path.join(os.homedir(), 'Library', 'Application Support', 'AutoGrade');
const SETTINGS_FILE = path.join(ROOT, 'settings.json');

const DEFAULT_SETTINGS = {
  version: 4, // 3: neue Kameraprofile · 4: Blueprint (EXP linear, Pivot 0.336, Kontrast ohne Power)
  pipeline: 'groups', // 'groups' = Color Groups nach FSA-Doku · 'rcm' = Resolve Color Management
  outputTransform: 'rec709_24', // Post-Clip/RCM-Ausgabe: 'rec709_24' | 'rec709_22' | 'p3dci'
  // Sättigungskompression in den Lichtern im Post-Clip (wie CST-Gamut-Mapping / Lum vs Sat am Clipping-Rand)
  highlightSatCompression: false,
  highlightSatKnee: 0.8,
  nodes: { exp: 'EXP', bal: 'BAL', contrast: 'CONTRAST', sat: 'SAT', look: 'LOOK', nr: 'NR' },
  contrastMode: 'pivot', // 'pivot' = Kontrast + Pivot (Blueprint) · 'fit' = zusätzlich Gamma (Power)
  contrastPivot: 0.336, // fester Pivot = 18 % Grau in DaVinci Intermediate
  expNodeSpace: 'linear', // Gamma des EXP-Nodes: 'linear' (Blueprint: Belichtung = Gain) · 'di' (Log, alter Weg)
  nightTarget: 0.24, // Nachtszenen: Motiv im unteren Drittel lassen (Display 0–1)
  satMethod: 'hsv', // 'hsv' = SAT-Node in HSV, nur Kanal 2 · 'cdl' = CDL-Sättigung
  assignGroups: true,
  useVersions: true, // vor dem ersten Eingriff eine eigene Grade-Version anlegen – der bisherige Grade bleibt erhalten
  versionName: 'AutoGrade',
  compactFallback: true, // Clips ohne Node-Baum: Korrektur als eine CDL in Node 1 (nur bei unberührten Clips)
  sceneReferredAnalysis: true,
  templatePath: null,
  mode: 'konservativ',
  strength: 0.8,
  exposureTarget: 0.42,
  blackTarget: 0.035,
  highlightTarget: 0.93,
  deadbandStops: 0.15,
  wbMode: 'match',
  wbNeutralBlend: 0.35,
  skinWeight: 0.5,
  satMatch: true,
  satTarget: 0.13, // Ziel-Chroma (75. Perzentil bunter Bildteile, Display)
  highlightRolloff: true, // EXP: Highlights-Regler (bzw. Ersatz-LUT), wenn Lichter überstrahlen
  scopeCheck: true, // nach dem Schreiben: Still des fertigen Bildes messen (wie die Scopes) und EXP nachführen
  darkSceneWheels: true, // ganz dunkle Szenen: EXP Offset → Gain → Highlights → Gain → Gamma (kein Lift), CONTRAST neutral
  highlightsMax: 70, // Highlights-Regler bei voll überstrahlten Lichtern und Stärke 100 % (Felix: heißes Außenbild ≈ −50)
  // Sicherheitsebene CST: unplausible Bilder markieren und erst einmal in die Rec.709-Gruppe legen
  cstFallback: true,
  cstNeonFrac: 0.15,
  cstColorClipFrac: 0.08,
  cstCastLog2: 1.0,
  // Rauschen: Standbild in voller Auflösung pro Clip, Sigma in 8-Bit-Codewerten
  noiseCheck: true,
  noiseLuma: 1.5,
  noiseChroma: 2.0,
  noiseMaxClips: 200,
  nrTemplatePath: null, // Node-Baum mit vorbereiteter Temporal NR (Better, 3 Frames, niedriger Threshold)
  // Regler, die die API nicht kennt (Highlights, Temporal NR), über den Grade (.drx) setzen. 'auto' | 'off'
  sliderMode: 'auto',
  sliderCalib: null, // { highlightsPerAmount } aus dem Selbsttest
  updateRepo: 'niklaskoskowski/fsa-colorgrade',
  updateBranch: 'main',
  sampleFps: 2,
  maxSamplesPerClip: 16,
  dynamicStops: 1.0,
  wbDriftThreshold: 0.15,
  applyInputColorSpace: true,
  setClipColors: true,
  setMarkers: true,
  proxyWidth: 640,
  look: { preset: 'summer_track', intensity: 75 },
  lutDir: '/Library/Application Support/Blackmagic Design/DaVinci Resolve/LUT/AutoGrade',
  profiles: DEFAULT_PROFILES,
};

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJson(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function loadSettings() {
  const s = readJson(SETTINGS_FILE, {});
  if ((s.version || 0) < 3) delete s.profiles; // Standard-Kameraprofile ersetzt
  if ((s.version || 0) < 4) { delete s.contrastMode; } // Blueprint: Kontrast nur mit Pivot
  s.version = DEFAULT_SETTINGS.version;
  const merged = { ...DEFAULT_SETTINGS, ...s, nodes: { ...DEFAULT_SETTINGS.nodes, ...(s.nodes || {}) }, look: { ...DEFAULT_SETTINGS.look, ...(s.look || {}) } };
  if (!Array.isArray(merged.profiles) || !merged.profiles.length) merged.profiles = DEFAULT_PROFILES;
  return merged;
}

function saveSettings(patch) {
  const cur = loadSettings();
  const next = { ...cur, ...patch, nodes: { ...cur.nodes, ...((patch && patch.nodes) || {}) } };
  writeJson(SETTINGS_FILE, next);
  return next;
}

const safe = (s) => String(s || 'unbenannt').replace(/[^\w.\- ]+/g, '_').slice(0, 80);

function stateFile(projectName, timelineName) {
  return path.join(ROOT, 'state', safe(projectName), `${safe(timelineName)}.json`);
}

function loadState(projectName, timelineName) {
  const st = readJson(stateFile(projectName, timelineName), null);
  return st && st.items ? st : { items: {} };
}

function saveState(projectName, timelineName, state) {
  writeJson(stateFile(projectName, timelineName), state);
}

module.exports = {
  ROOT, DEFAULT_SETTINGS, loadSettings, saveSettings, loadState, saveState, ensureDir, writeJson, readJson,
};
