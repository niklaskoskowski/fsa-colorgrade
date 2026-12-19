/*
 * AutoGrade – Regler setzen, die die Resolve-API nicht anbietet (Highlights, Motion Effects/NR, Kontrast/Pivot …).
 *
 * Weg: Grade des Clips als Gallery-Still (.drx) exportieren → im Grade-Body nur die eigenen Nodes
 * (per Label) ändern → mit Graph.ApplyGradeFromDRX zurückschreiben. Alle anderen Nodes, Fenster,
 * Qualifier, OFX usw. werden byte-genau übernommen. Clips mit Keyframes werden nicht angefasst
 * (ApplyGradeFromDRX mit gradeMode 0 würde sie verwerfen).
 *
 * Format (.drx): XML-Hülle; der Clip-Grade steht in <pClipFullVer> … <Body>HEX</Body>.
 * Body = 0x81 + zstd(protobuf) (0x80 = unkomprimiert). Im Protobuf:
 *   F1 Graph · F1.F7 Node { F1 id, F2 index, F6 label, F9 { F1[] Corrector, F2 Präsenzliste } }
 *   Corrector { F1 Typ (1 Primary, 15 Motion Effects …), F3 1, F6 { F2 { F1 1, F3[] Parameter } } }
 *   Parameter { F1 id, F2 { F1 f32 | F2 varint | F5 bytes } }  – nur Werte ≠ Standard stehen drin.
 *   Mehrere F6 in einem Corrector = Keyframes.
 *
 * Format und Parameter-IDs nach dem reverse-engineerten DRX-Codec von davinci-resolve-mcp
 * (https://github.com/samuelgursky/davinci-resolve-mcp, MIT, © 2025-2026 DaVinci Resolve MCP Contributors
 * and Bradford Operations LLC) – siehe THIRD_PARTY_NOTICES.md. Code hier eigenständig geschrieben.
 */
'use strict';
const zlib = require('zlib');

// ---------- Parameter-IDs (Primary = Corrector-Typ 1, Motion Effects = Typ 15) ----------
const CT = { PRIMARY: 1, MOTION: 15 };
const P = {
  HIGHLIGHTS: 0x86000110, // Primaries-Regler „Highlights“, Wert 1:1 wie im Panel (0 = neutral)
  SHADOWS: 0x86000111, // „Shadows“, 1:1
  CONTRAST: 0x860000c1, // Kontrast, 1.0 = neutral
  PIVOT: 0x860000c0, // Pivot, Standard 0.435
  SATURATION: 0x06000005, // gespeichert = Panel / 50 (Panel 50 = 1.0)
  MIDTONE_DETAIL: 0x86000113, // 1:1
};
// Primary-Wheels (Resolve 21 render-verifiziert, davinci-resolve-mcp): R, G, B, Y(Master)
const WHEEL = {
  LIFT: [0x06000018, 0x06000019, 0x0600001a, 0x0600001b], // Panel = gespeichert × 2
  GAIN: [0x0600001d, 0x0600001e, 0x0600001f, 0x06000020], // Panel = gespeichert (Multiplikation)
  GAMMA: [0x06000022, 0x06000023, 0x06000024, 0x06000025], // Panel = gespeichert × 4; y = x^(1/(1+g))
  OFFSET: [0x0600007d, 0x0600007e, 0x0600007f], // Panel = 25 + 25 × gespeichert (kein Master)
};
// Wirkung des Offset-Rads im Signal pro gespeicherter Einheit (Render-Messung Resolve 21: ≈ 1/6; Selbsttest kalibriert)
const OFFSET_SIGNAL_PER_STORED = 1 / 6;
const ME = {
  SPATIAL_LUMA: 0x0c400002, SPATIAL_CHROMA: 0x0c400003,
  FRAMES: 0x0c400007, // varint = Frames × 2
  TEMPORAL_LUMA: 0x0c40000b, TEMPORAL_CHROMA: 0x0c40000c, TEMPORAL_BLEND: 0x0c40000d,
};
// Primary-Parameter, die AutoGrade selbst schreibt (für „zurücksetzen“)
const DEFAULTS = { [P.HIGHLIGHTS]: 0, [P.SHADOWS]: 0, [P.CONTRAST]: 1, [P.PIVOT]: 0.435 };

const hasZstd = typeof zlib.zstdDecompressSync === 'function';

// ---------- Protobuf (verlustfrei: Reihenfolge und unbekannte Felder bleiben) ----------
function readVarint(b, i) {
  let v = 0n, s = 0n, c;
  do {
    if (i >= b.length) throw new Error('protobuf: varint abgeschnitten');
    c = b[i++]; v |= BigInt(c & 0x7f) << s; s += 7n;
  } while (c & 0x80);
  return [v, i];
}
function varintBytes(v) {
  let x = BigInt(v);
  if (x < 0n) x += 1n << 64n;
  const out = [];
  do { let byte = Number(x & 0x7fn); x >>= 7n; if (x) byte |= 0x80; out.push(byte); } while (x);
  return Buffer.from(out);
}
function decode(b) {
  const out = [];
  let i = 0;
  while (i < b.length) {
    let key; [key, i] = readVarint(b, i);
    const field = Number(key >> 3n), wire = Number(key & 7n);
    if (wire === 0) { let v; [v, i] = readVarint(b, i); out.push({ field, wire, value: v }); }
    else if (wire === 1) { out.push({ field, wire, value: b.subarray(i, i + 8) }); i += 8; }
    else if (wire === 5) { out.push({ field, wire, value: b.subarray(i, i + 4) }); i += 4; }
    else if (wire === 2) {
      let n; [n, i] = readVarint(b, i); n = Number(n);
      if (i + n > b.length) throw new Error('protobuf: Länge über Pufferende');
      out.push({ field, wire, value: b.subarray(i, i + n) }); i += n;
    } else throw new Error(`protobuf: Wire-Typ ${wire} unbekannt`);
  }
  if (i !== b.length) throw new Error('protobuf: Pufferende verfehlt');
  return out;
}
function encode(fields) {
  const parts = [];
  for (const f of fields) {
    parts.push(varintBytes((BigInt(f.field) << 3n) | BigInt(f.wire)));
    if (f.wire === 0) parts.push(varintBytes(f.value));
    else if (f.wire === 2) { parts.push(varintBytes(f.value.length)); parts.push(f.value); }
    else parts.push(f.value);
  }
  return Buffer.concat(parts);
}
const num = (fields, n) => { const f = fields.find((x) => x.field === n && x.wire === 0); return f ? Number(f.value) : undefined; };
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };

// ---------- Body ----------
/** Gültiger zstd-Frame ohne Kompression (Raw-Blöcke) – falls die Electron-Node kein zstd hat. */
function zstdRawFrame(raw) {
  const head = Buffer.alloc(13);
  head.writeUInt32LE(0xfd2fb528, 0);
  head[4] = 0xe0; // Single Segment, 8-Byte Frame Content Size, keine Prüfsumme
  head.writeBigUInt64LE(BigInt(raw.length), 5);
  const parts = [head];
  const MAX = 128 * 1024;
  let off = 0;
  do {
    const n = Math.min(MAX, raw.length - off);
    const last = off + n >= raw.length ? 1 : 0;
    const h = (n << 3) | (0 << 1) | last; // Blocktyp 0 = Raw
    parts.push(Buffer.from([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff]), raw.subarray(off, off + n));
    off += n;
  } while (off < raw.length);
  return Buffer.concat(parts);
}
function decodeBody(hex) {
  const b = Buffer.from(String(hex).replace(/[^0-9a-fA-F]/g, ''), 'hex');
  if (b[0] === 0x80) return b.subarray(1);
  if (b[0] !== 0x81) throw new Error(`Grade-Body: unbekanntes Format 0x${b[0].toString(16)}`);
  if (!hasZstd) throw new Error('Diese Electron-Version kann zstd nicht entpacken (Node < 22.15) – Regler-Modus nicht verfügbar.');
  return zlib.zstdDecompressSync(b.subarray(1));
}
function encodeBody(raw) {
  const frame = typeof zlib.zstdCompressSync === 'function' ? zlib.zstdCompressSync(raw) : zstdRawFrame(raw);
  return Buffer.concat([Buffer.from([0x81]), frame]).toString('hex').toUpperCase();
}

// ---------- XML-Hülle ----------
function clipBodyRange(xml) {
  const at = xml.search(/<pClipFullVer>/);
  if (at < 0) throw new Error('.drx ohne Clip-Grade (pClipFullVer)');
  const end = xml.indexOf('</pClipFullVer>', at);
  const seg = xml.slice(at, end < 0 ? undefined : end);
  const m = /<Body>([0-9a-fA-F]+)<\/Body>/.exec(seg);
  if (!m) throw new Error('.drx ohne Grade-Body');
  return { start: at + m.index, end: at + m.index + m[0].length, hex: m[1], seg };
}
const readClipBody = (xml) => decodeBody(clipBodyRange(xml).hex);
function writeClipBody(xml, raw) {
  const r = clipBodyRange(xml);
  let out = `${xml.slice(0, r.start)}<Body>${encodeBody(raw)}</Body>${xml.slice(r.end)}`;
  const at = out.search(/<pClipFullVer>/);
  const end = out.indexOf('</pClipFullVer>', at);
  out = out.slice(0, at) + out.slice(at, end).replace('<HasCorrection>false</HasCorrection>', '<HasCorrection>true</HasCorrection>') + out.slice(end);
  return out;
}
const xmlTag = (xml, tag) => { const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml); return m ? m[1] : null; };

// ---------- Graph ----------
/** Bearbeitet die Felder von raw → F1 (Graph). */
function editGraph(raw, fn) {
  const root = decode(raw);
  const g = root.find((x) => x.field === 1 && x.wire === 2);
  if (!g) throw new Error('Grade ohne Node-Graph');
  const graph = decode(g.value);
  fn(graph);
  g.value = encode(graph);
  return encode(root);
}
function nodeInfo(fields) {
  const lab = fields.find((x) => x.field === 6 && x.wire === 2);
  const f9 = fields.find((x) => x.field === 9 && x.wire === 2);
  const correctors = f9 ? decode(f9.value).filter((x) => x.field === 1 && x.wire === 2).map((x) => decode(x.value)) : [];
  return {
    id: num(fields, 1), index: num(fields, 2),
    label: lab ? lab.value.toString('utf8').trim() : '',
    enabled: num(fields, 7) !== 0,
    correctors: correctors.map((c) => ({ type: num(c, 1), keyframes: c.filter((x) => x.field === 6 && x.wire === 2).length })),
  };
}
function listNodes(raw) {
  const root = decode(raw);
  const g = root.find((x) => x.field === 1 && x.wire === 2);
  if (!g) return [];
  return decode(g.value).filter((x) => x.field === 7 && x.wire === 2).map((x) => nodeInfo(decode(x.value)));
}
const hasKeyframes = (raw) => listNodes(raw).some((n) => n.correctors.some((c) => c.keyframes > 1));
/** Lässt sich der Body verlustfrei lesen und wieder schreiben? (Sonst nichts anfassen.) */
function roundTrips(raw) {
  try {
    if (!encode(decode(raw)).equals(raw)) return false;
    let ok = true;
    editGraph(raw, (graph) => { if (!encode(graph).length) ok = false; });
    const root = decode(raw), g = root.find((x) => x.field === 1 && x.wire === 2);
    if (g && !encode(decode(g.value)).equals(g.value)) ok = false;
    for (const n of g ? decode(g.value).filter((x) => x.field === 7 && x.wire === 2) : []) {
      if (!encode(decode(n.value)).equals(n.value)) ok = false;
    }
    return ok;
  } catch (_) { return false; }
}

/** Parameterliste eines Correctors lesen: id → { f32 } | { varint } | { bytes }. */
function readParams(corrFields) {
  const out = {};
  const f6 = corrFields.find((x) => x.field === 6 && x.wire === 2);
  if (!f6) return out;
  const f2 = decode(f6.value).find((x) => x.field === 2 && x.wire === 2);
  if (!f2) return out;
  for (const e of decode(f2.value).filter((x) => x.field === 3 && x.wire === 2)) {
    const ef = decode(e.value), id = num(ef, 1), v = ef.find((x) => x.field === 2 && x.wire === 2);
    if (id == null || !v) continue;
    const vf = decode(v.value);
    const fl = vf.find((x) => x.field === 1 && x.wire === 5), vi = vf.find((x) => x.field === 2 && x.wire === 0);
    out[id] = fl ? { f32: fl.value.readFloatLE(0) } : vi ? { varint: Number(vi.value) } : { raw: v.value };
  }
  return out;
}

/** Setzt Parameter in einem Corrector-Feldsatz. value: Zahl (f32), {varint}, oder null = entfernen (Standard). */
function setParamsInCorrector(corr, values) {
  let f6 = corr.find((x) => x.field === 6 && x.wire === 2);
  if (!f6) { f6 = { field: 6, wire: 2, value: encode([{ field: 2, wire: 2, value: encode([{ field: 1, wire: 0, value: 1n }]) }]) }; corr.push(f6); }
  const f6f = decode(f6.value);
  let f2 = f6f.find((x) => x.field === 2 && x.wire === 2);
  if (!f2) { f2 = { field: 2, wire: 2, value: encode([{ field: 1, wire: 0, value: 1n }]) }; f6f.push(f2); }
  const list = decode(f2.value);
  for (const [k, val] of Object.entries(values)) {
    const id = Number(k);
    const at = list.findIndex((x) => x.field === 3 && x.wire === 2 && num(decode(x.value), 1) === id);
    if (val === null || val === undefined) { if (at >= 0) list.splice(at, 1); continue; }
    const inner = typeof val === 'object' && 'varint' in val
      ? encode([{ field: 2, wire: 0, value: BigInt(val.varint) }])
      : encode([{ field: 1, wire: 5, value: f32(Number(val)) }]);
    const entry = { field: 3, wire: 2, value: encode([{ field: 1, wire: 0, value: BigInt(id >>> 0) }, { field: 2, wire: 2, value: inner }]) };
    if (at >= 0) list[at] = entry;
    else {
      // nach ID sortiert einfügen – so schreibt Resolve selbst
      let pos = list.length;
      for (let i = 0; i < list.length; i++) {
        if (list[i].field === 3 && num(decode(list[i].value), 1) > (id >>> 0)) { pos = i; break; }
      }
      list.splice(pos, 0, entry);
    }
  }
  f2.value = encode(list);
  f6.value = encode(f6f);
}

/**
 * Ändert Nodes per Label. edits: [{ label, type, set: { paramId: value|null }, replaceCorrector?: Buffer }]
 * Fehlt ein Corrector-Typ im Node, wird er angelegt (wie Resolve: nach den vorhandenen, vor der Präsenzliste).
 * @returns {{ raw: Buffer, done: string[], missing: string[] }}
 */
function patchNodes(raw, edits) {
  const done = [], missing = [];
  const out = editGraph(raw, (graph) => {
    for (const e of edits) {
      const want = String(e.label ?? '').trim().toUpperCase();
      const node = graph.find((x) => x.field === 7 && x.wire === 2 && (e.index != null
        ? nodeInfo(decode(x.value)).index === e.index
        : nodeInfo(decode(x.value)).label.toUpperCase() === want));
      const name = e.index != null ? `#${e.index}` : e.label;
      if (!node) { missing.push(name); continue; }
      const nf = decode(node.value);
      let f9 = nf.find((x) => x.field === 9 && x.wire === 2);
      if (!f9) {
        f9 = { field: 9, wire: 2, value: encode([{ field: 2, wire: 2, value: Buffer.from([3, 4, 5, 6, 18]) }]) };
        const pos = nf.findIndex((x) => x.field > 9);
        nf.splice(pos < 0 ? nf.length : pos, 0, f9);
      }
      const f9f = decode(f9.value);
      let ci = f9f.findIndex((x) => x.field === 1 && x.wire === 2 && num(decode(x.value), 1) === e.type);
      if (e.replaceCorrector) {
        const entry = { field: 1, wire: 2, value: e.replaceCorrector };
        if (ci >= 0) f9f[ci] = entry;
        else { const last = f9f.reduce((a, x, i) => (x.field === 1 ? i : a), -1); f9f.splice(last + 1, 0, entry); ci = last + 1; }
      }
      if (ci < 0) {
        if (Object.values(e.set || {}).every((v) => v === null || v === undefined)) { done.push(name); continue; } // nichts zu entfernen
        const fresh = { field: 1, wire: 2, value: encode([{ field: 1, wire: 0, value: BigInt(e.type) }, { field: 3, wire: 0, value: 1n }]) };
        const last = f9f.reduce((a, x, i) => (x.field === 1 ? i : a), -1);
        f9f.splice(last + 1, 0, fresh); ci = last + 1;
      }
      const corr = decode(f9f[ci].value);
      if (corr.filter((x) => x.field === 6).length > 1) throw new Error(`Node ${name}: Keyframes – nicht geändert`);
      if (e.set && Object.keys(e.set).length) setParamsInCorrector(corr, e.set);
      f9f[ci].value = encode(corr);
      f9.value = encode(f9f);
      node.value = encode(nf);
      done.push(name);
    }
  });
  return { raw: out, done, missing };
}

/** Corrector eines Typs aus einem Node (per Label) – z. B. Motion Effects aus der NR-Vorlage. */
function extractCorrector(raw, label, type) {
  const want = String(label).trim().toUpperCase();
  const root = decode(raw), g = root.find((x) => x.field === 1 && x.wire === 2);
  if (!g) return null;
  for (const n of decode(g.value).filter((x) => x.field === 7 && x.wire === 2)) {
    const nf = decode(n.value);
    if (nodeInfo(nf).label.toUpperCase() !== want) continue;
    const f9 = nf.find((x) => x.field === 9 && x.wire === 2);
    const c = f9 && decode(f9.value).find((x) => x.field === 1 && x.wire === 2 && num(decode(x.value), 1) === type);
    return c ? Buffer.from(c.value) : null;
  }
  return null;
}

function nodeParams(raw, label, type) {
  const c = extractCorrector(raw, label, type);
  return c ? readParams(decode(c)) : null;
}

/** Parameter eines Correctors über den Node-Index (1-basiert wie in Resolve). */
function nodeParamsByIndex(raw, index, type) {
  const root = decode(raw), g = root.find((x) => x.field === 1 && x.wire === 2);
  if (!g) return null;
  for (const n of decode(g.value).filter((x) => x.field === 7 && x.wire === 2)) {
    const nf = decode(n.value);
    if (nodeInfo(nf).index !== index) continue;
    const f9 = nf.find((x) => x.field === 9 && x.wire === 2);
    const c = f9 && decode(f9.value).find((x) => x.field === 1 && x.wire === 2 && num(decode(x.value), 1) === type);
    return c ? readParams(decode(c.value)) : {};
  }
  return null;
}

/** 3D-LUT (.cube) lesen → { size, data: Float64Array (r schnellster Index) }. */
function parseCube(text) {
  const size = Number((/LUT_3D_SIZE\s+(\d+)/.exec(text) || [])[1]);
  const vals = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!/^\s*[-\d.]/.test(line)) continue;
    const p = line.trim().split(/\s+/).map(Number);
    if (p.length === 3 && p.every(Number.isFinite)) vals.push(...p);
  }
  if (!size || vals.length !== size ** 3 * 3) throw new Error('LUT nicht lesbar');
  return { size, data: Float64Array.from(vals) };
}
/** Graurampe einer 3D-LUT: Eingang i/(N−1) → Ausgang (Mittel aus R, G, B). */
function cubeGray(cube) {
  const N = cube.size, out = [];
  for (let i = 0; i < N; i++) {
    const k = (i + i * N + i * N * N) * 3;
    out.push([i / (N - 1), (cube.data[k] + cube.data[k + 1] + cube.data[k + 2]) / 3]);
  }
  return out;
}

/**
 * Kalibrierung aus dem Selbsttest: wie stark wirkt „Highlights = v“ im Vergleich zum eigenen Rolloff?
 * before/after: Graurampen. Liefert highlightsPerAmount (Reglerwert für amount 1).
 */
function calibrateHighlights(before, after, v, highlightCurveFn) {
  // stärkste Absenkung im oberen Bereich
  let best = null;
  for (let i = 0; i < before.length; i++) {
    const [x, b] = before[i], d = b - after[i][1];
    if (x >= 0.5 && (!best || d > best.d)) best = { x, d, b };
  }
  if (!best || best.d <= 1e-4) return null;
  // amount, bei dem der eigene Rolloff an derselben Stelle gleich stark absenkt
  let lo = 0, hi = 4;
  for (let k = 0; k < 40; k++) {
    const mid = (lo + hi) / 2;
    const drop = best.b - highlightCurveFn(0.5, mid)(best.b);
    if (drop < best.d) lo = mid; else hi = mid;
  }
  const amount = (lo + hi) / 2;
  return { highlightsPerAmount: Math.abs(v) / amount, at: best.x, drop: +best.d.toFixed(4) };
}

// ---------- Übersetzung AutoGrade → Regler ----------
/**
 * EXP-Node als Wheels: Offset R=G=B, Gain und Gamma in Y=R=G=B (wie das Master-Rad, unabhängig von Lum Mix),
 * Lift neutral, dazu der Highlights-Regler. wheels: { offset (DI-Signal), gain, gamma (gespeichert) }.
 */
function expWheelEdit(label, wheels, highlights, calib) {
  const kOff = calib && Number.isFinite(calib.offsetPerStored) ? calib.offsetPerStored : OFFSET_SIGNAL_PER_STORED;
  const w = wheels || { offset: 0, gain: 1, gamma: 0 };
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  const set = {};
  for (const id of WHEEL.LIFT) set[id] = null;
  for (const id of WHEEL.GAIN) set[id] = near(w.gain, 1) ? null : w.gain;
  for (const id of WHEEL.GAMMA) set[id] = near(w.gamma, 0) ? null : w.gamma;
  for (const id of WHEEL.OFFSET) set[id] = near(w.offset, 0) ? null : w.offset / kOff;
  set[P.HIGHLIGHTS] = highlights ? highlights : null;
  return { label, type: CT.PRIMARY, set };
}
/** Panel-Werte (wie Resolve sie anzeigt) aus den Wheels – für Notizen und Tests. */
function expWheelUi(wheels, calib) {
  const kOff = calib && Number.isFinite(calib.offsetPerStored) ? calib.offsetPerStored : OFFSET_SIGNAL_PER_STORED;
  return { offset: 25 + 25 * (wheels.offset / kOff), gain: wheels.gain, gamma: wheels.gamma * 4 };
}
/** Graurampe invertieren (monoton): Eingang, der den Ausgang y liefert. */
function invertGray(ramp, y) {
  for (let i = 1; i < ramp.length; i++) {
    const [x0, y0] = ramp[i - 1], [x1, y1] = ramp[i];
    if ((y >= y0 && y <= y1) || (y <= y0 && y >= y1)) return y1 === y0 ? x0 : x0 + ((y - y0) * (x1 - x0)) / (y1 - y0);
  }
  return null;
}
/** Highlight-Rolloff (amount 0…1) → Primaries-Regler „Highlights“ (negativ = Lichter zurückholen). */
function highlightsSlider(amount, calib) {
  const k = calib && Number.isFinite(calib.highlightsPerAmount) ? calib.highlightsPerAmount : 60;
  return amount > 0 ? -Math.round(Math.min(100, amount * k)) : 0;
}

/** Temporal NR für den Node NR. template: Motion-Effects-Corrector aus der NR-Vorlage (Mo.Est. Type, Motion Range …). */
function nrEdit(label, rec, template) {
  const set = {
    [ME.FRAMES]: { varint: Math.round(rec.frames * 2) },
    [ME.TEMPORAL_LUMA]: rec.luma,
    [ME.TEMPORAL_CHROMA]: rec.chroma,
  };
  return { label, type: CT.MOTION, set, replaceCorrector: template || undefined };
}

module.exports = {
  CT, P, ME, WHEEL, DEFAULTS, OFFSET_SIGNAL_PER_STORED, hasZstd,
  decode, encode, decodeBody, encodeBody, zstdRawFrame,
  readClipBody, writeClipBody, xmlTag,
  listNodes, hasKeyframes, roundTrips, patchNodes, extractCorrector, nodeParams, nodeParamsByIndex, readParams,
  parseCube, cubeGray, calibrateHighlights,
  highlightsSlider, nrEdit, expWheelEdit, expWheelUi, invertGray,
};
