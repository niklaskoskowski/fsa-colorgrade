/*
 * AutoGrade – Kameraerkennung und Eingangsfarbräume.
 * Regeln werden der Reihe nach geprüft; die erste passende gewinnt.
 * Alle Felder sind reguläre Ausdrücke (case-insensitive) und in den Einstellungen editierbar.
 *
 * inputColorSpace / inputGamma: Strings exakt so, wie Resolve sie in den Clip-Attributen anzeigt.
 * Bei "Farbraum und Gamma getrennt" (separateColorSpaceAndGamma) wird inputGamma zusätzlich gesetzt.
 * raw: true  → Farbraum kommt aus dem RAW-Decoding, AutoGrade setzt nichts.
 */
'use strict';
const fs = require('fs');
const path = require('path');

// group = Name der Color Group nach FSA-Doku (Pre-Clip CAM>DWG, Post-Clip DWG>709)
// Standbilder (Felix: immer sRGB, nie entrauschen)
const IMAGE_EXT = /\.(jpe?g|png|tiff?|heic|heif|webp|bmp|gif|psd|tga|dpx|exr)$/i;
const isStillImage = (fileName) => IMAGE_EXT.test(String(fileName || ''));

const DEFAULT_PROFILES = [
  // Felix: Bilder (JPG, PNG, …) sind immer sRGB
  { id: 'image', label: 'Bild / Grafik (sRGB)', group: 'sRGB', match: { ext: '^(jpe?g|png|tiff?|heic|heif|webp|bmp|gif|psd|tga)$' },
    inputColorSpace: 'sRGB', inputGamma: 'sRGB', still: true },
  { id: 'red', label: 'RED (R3D – V-Raptor X, Komodo)', group: 'RWG', match: { ext: '^r3d$' }, raw: true },
  { id: 'sony_xocn', label: 'Sony FX5 (X-OCN RAW)', group: 'S-Log3', match: { codec: 'x-?ocn' }, raw: true },
  { id: 'canon_raw', label: 'Canon Cinema RAW Light', group: 'C-Log2', match: { ext: '^crm$' }, raw: true },
  { id: 'braw', label: 'Blackmagic RAW', group: 'BWG', match: { ext: '^braw$' }, raw: true },
  { id: 'arri', label: 'ARRI (LogC4)', group: 'AWG4', match: { camera: 'ALEXA 35|LogC4', ext: '^ar[ix]$' },
    inputColorSpace: 'ARRI Wide Gamut 4/ARRI LogC4', inputGamma: 'ARRI LogC4' },
  { id: 'arri3', label: 'ARRI (LogC3)', group: 'AWG3', match: { camera: 'ARRI|ALEXA|AMIRA' },
    inputColorSpace: 'ARRI Wide Gamut 3/ARRI LogC3', inputGamma: 'ARRI LogC3' },
  { id: 'sony_fx5', label: 'Sony FX5', group: 'S-Log3_cine', match: { camera: 'ILME-FX5|\\bFX5\\b', bin: '\\bFX5\\b' },
    inputColorSpace: 'S-Gamut3.Cine/S-Log3', inputGamma: 'Sony S-Log3' },
  { id: 'sony_a7s3', label: 'Sony A7S III', group: 'S-Log3_cine', match: { camera: 'ILCE-7SM3|A7S ?III|A7S ?3', bin: 'A7S' },
    inputColorSpace: 'S-Gamut3.Cine/S-Log3', inputGamma: 'Sony S-Log3' },
  { id: 'canon_c50', label: 'Canon EOS C50', group: 'C-Log2',
    match: { camera: '\\bC50\\b', bin: '\\bC50\\b', fileName: '^[A-Z]_?\\d{3,4}C\\d{3}[_A-Z0-9]' },
    inputColorSpace: 'Canon Cinema Gamut/Canon Log 2', inputGamma: 'Canon Log 2' },
  { id: 'canon_r8', label: 'Canon EOS R8', group: 'C-Log3', match: { camera: '\\bR8\\b', bin: '\\bR8\\b', fileName: '^MVI_\\d{4}' },
    inputColorSpace: 'Canon Cinema Gamut/Canon Log 3', inputGamma: 'Canon Log 3' },
  { id: 'panasonic', label: 'Panasonic (V-Log)', group: 'V-Log', match: { camera: 'Panasonic|LUMIX|DC-[SG]', bin: 'V-?Log|LUMIX' },
    inputColorSpace: 'Panasonic V-Gamut/V-Log', inputGamma: 'Panasonic V-Log' },
  { id: 'nikon', label: 'Nikon (N-Log)', group: 'N-Log', match: { camera: 'NIKON', bin: 'N-?Log|Nikon' },
    inputColorSpace: 'Rec.2020/Nikon N-Log', inputGamma: 'Nikon N-Log' },
  { id: 'fuji', label: 'Fujifilm (F-Log2)', group: 'F-Log2', match: { camera: 'FUJIFILM|X-H2|X-T5', bin: 'F-?Log|Fuji' },
    inputColorSpace: 'F-Gamut/F-Log2', inputGamma: 'Fujifilm F-Log2' },
  { id: 'dji', label: 'DJI (D-Log M)', group: 'D-LogM', match: { camera: 'DJI', fileName: '^DJI_', bin: '\\bDJI\\b|Drohne|Drone' },
    inputColorSpace: 'Rec.709/DJI D-Log M', inputGamma: 'DJI D-Log M' },
  { id: 'gopro', label: 'GoPro (GP-Log)', group: 'GoPro', match: { camera: 'GoPro|HERO', fileName: '^G[XHL]\\d{6}', bin: 'GoPro' },
    inputColorSpace: 'Rec.709/GoPro GP-Log', inputGamma: 'GoPro GP-Log' },
  { id: 'insta360', label: 'Insta360 (I-Log)', group: 'Insta360', match: { camera: 'Insta360', fileName: '^(VID|PRO)_\\d{8}_', bin: 'Insta' },
    inputColorSpace: 'Rec.709/Insta360 I-Log', inputGamma: 'Insta360 I-Log' },
  { id: 'apple', label: 'iPhone (Apple Log 2)', group: 'A-Log2', match: { camera: 'iPhone|Apple', bin: 'iPhone' },
    inputColorSpace: 'Apple Wide Gamut/Apple Log 2', inputGamma: 'Apple Log 2' },
  { id: 'sony_generic', label: 'Sony (S-Log3, Modell unbekannt)', group: 'S-Log3_cine', match: { fileName: '^C\\d{4}\\.(mp4|mxf)$' },
    inputColorSpace: 'S-Gamut3.Cine/S-Log3', inputGamma: 'Sony S-Log3' },
  { id: 'rec709', label: 'Rec.709 (kein Log)', group: 'Rec.709', match: {}, inputColorSpace: 'Rec.709', inputGamma: 'Gamma 2.4', manualOnly: true },
  { id: 'srgb', label: 'sRGB (Grafik, Screenrecording)', group: 'sRGB', match: {}, inputColorSpace: 'sRGB', inputGamma: 'sRGB', manualOnly: true },
];

/** Gruppen ohne Log-Kurve: dort ist 8 Bit normal. */
const DISPLAY_GROUPS = ['rec.709', 'srgb'];
const REC709_GROUP = 'Rec.709';

/** Alle Color Groups, die Auto-Setup immer anlegt – auch für Kameras, die (noch) nicht in der Timeline sind. */
function allGroups(profiles) {
  const out = [];
  for (const p of profiles || DEFAULT_PROFILES) {
    if (p.group && !out.some((g) => g.toLowerCase() === p.group.toLowerCase())) out.push(p.group);
  }
  for (const g of ['S-Log3', REC709_GROUP, 'sRGB']) if (!out.some((x) => x.toLowerCase() === g.toLowerCase())) out.push(g);
  return out;
}

/** Bittiefe aus Clip-Attributen/Metadaten („10“, „8 bit“, „10-bit 4:2:2“ …). null = unbekannt. */
function bitDepthOf(props, meta) {
  for (const src of [props || {}, meta || {}]) {
    for (const k of ['Bit Depth', 'Video Bit Depth', 'BitDepth']) {
      const m = /(\d{1,2})/.exec(String(src[k] || ''));
      if (m) return Number(m[1]);
    }
  }
  return null;
}

/** Liest das Sony-XML (C0001M01.XML) neben einer XAVC-Datei. */
function readSonyXml(filePath) {
  try {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath, path.extname(filePath));
    const candidates = [`${base}M01.XML`, `${base}M01.xml`];
    for (const c of candidates) {
      const p = path.join(dir, c);
      if (!fs.existsSync(p)) continue;
      const xml = fs.readFileSync(p, 'utf8');
      const model = /modelName="([^"]+)"/i.exec(xml);
      const gamma = /name="CaptureGammaEquation"\s+value="([^"]+)"/i.exec(xml);
      const prim = /name="CaptureColorPrimaries"\s+value="([^"]+)"/i.exec(xml);
      return {
        model: model ? model[1] : '',
        gamma: gamma ? gamma[1] : '',
        primaries: prim ? prim[1] : '',
      };
    }
  } catch (_) { /* ignorieren */ }
  return null;
}

function test(re, value) {
  if (!re) return false;
  try {
    return new RegExp(re, 'i').test(value || '');
  } catch (_) {
    return false;
  }
}

/**
 * @param {{fileName:string, filePath:string, codec:string, camera:string, bin:string}} info
 * @param {Array} profiles
 */
function detectCamera(info, profiles) {
  const det = detectRaw(info, profiles);
  // Felix: 8 Bit ist selten ein Log-Profil → Rec.709-Gruppe, Clip wird markiert
  if (info.bitDepth && info.bitDepth <= 8 && det.group && !DISPLAY_GROUPS.includes(det.group.toLowerCase()) && !(det.profile && det.profile.raw)) {
    return { ...det, logGroup: det.group, group: REC709_GROUP, inputColorSpace: 'Rec.709', inputGamma: 'Gamma 2.4', eightBit: true };
  }
  if (!det.profile && info.bitDepth && info.bitDepth <= 8) {
    const p = (profiles || []).find((x) => x.id === 'rec709');
    if (p) return { profile: p, group: p.group, inputColorSpace: p.inputColorSpace, inputGamma: p.inputGamma, source: '8 Bit', eightBit: true, unknownCamera: true };
  }
  return det;
}

function detectRaw(info, profiles) {
  const ext = path.extname(info.fileName || '').slice(1);
  const sonyXml = /\.(mp4|mxf)$/i.test(info.fileName || '') ? readSonyXml(info.filePath || '') : null;
  const camera = [info.camera, sonyXml && sonyXml.model].filter(Boolean).join(' ');

  for (const p of profiles) {
    if (p.manualOnly) continue;
    const m = p.match || {};
    const hit =
      test(m.ext, ext) ||
      test(m.codec, info.codec) ||
      test(m.camera, camera) ||
      test(m.fileName, info.fileName) ||
      test(m.bin, info.bin);
    if (!hit) continue;

    // Sony-XML kann den tatsächlichen Gamut verraten (S-Gamut3 vs. S-Gamut3.Cine)
    let ics = p.inputColorSpace;
    if (sonyXml && /s-log3/i.test(sonyXml.gamma) && ics && /S-Gamut3/.test(ics)) {
      const cine = /cine/i.test(sonyXml.primaries) || /cine/i.test(sonyXml.gamma);
      ics = cine ? 'S-Gamut3.Cine/S-Log3' : 'S-Gamut3/S-Log3';
    }
    let group = p.group;
    if (ics === 'S-Gamut3/S-Log3' && group === 'S-Log3_cine') group = 'S-Log3';
    if (ics === 'S-Gamut3.Cine/S-Log3' && group === 'S-Log3') group = 'S-Log3_cine';
    return { profile: p, group, inputColorSpace: ics, inputGamma: p.inputGamma, source: sonyXml ? 'xml' : 'regel', sonyXml };
  }
  return { profile: null, sonyXml };
}

module.exports = { IMAGE_EXT, isStillImage, DEFAULT_PROFILES, REC709_GROUP, DISPLAY_GROUPS, allGroups, bitDepthOf, detectCamera, readSonyXml };
