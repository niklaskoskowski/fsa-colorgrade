/* Regler über den Grade-Body (.drx): node tests/drx.test.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const D = require('../lib/drx');

const FX = path.join(__dirname, 'fixtures', 'drx');
const load = (f) => fs.readFileSync(path.join(FX, f), 'utf8');
let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('✓', name); };

/** Test-Hilfe: Label in Node n setzen (wie Resolve: Feld 6 nach Feld 5). */
function withLabel(raw, label, n = 0) {
  const root = D.decode(raw), g = root.find((x) => x.field === 1 && x.wire === 2);
  const graph = D.decode(g.value);
  const node = graph.filter((x) => x.field === 7 && x.wire === 2)[n];
  const nf = D.decode(node.value).filter((x) => x.field !== 6);
  const pos = nf.findIndex((x) => x.field > 6);
  nf.splice(pos, 0, { field: 6, wire: 2, value: Buffer.from(label, 'utf8') });
  node.value = D.encode(nf); g.value = D.encode(graph);
  return D.encode(root);
}

t('Alle Captures (Resolve 19 + 21) bleiben byte-genau', () => {
  for (const f of fs.readdirSync(FX).filter((x) => x.endsWith('.drx'))) {
    const xml = load(f), raw = D.readClipBody(xml);
    assert(D.roundTrips(raw), f);
    assert(D.readClipBody(D.writeClipBody(xml, raw)).equals(raw), f);
  }
});

t('zstd ohne Kompression (Fallback) ist ein gültiger Frame', () => {
  for (const n of [0, 1, 1000, 300000]) {
    const b = Buffer.alloc(n).map((_, i) => (i * 7) % 256);
    assert(zlib.zstdDecompressSync(D.zstdRawFrame(b)).equals(b), String(n));
  }
});

t('Highlights im Node EXP setzen: nur dieser Wert ändert sich', () => {
  const xml = load('blur-key-motionfx.drx');
  const raw = withLabel(D.readClipBody(xml), 'EXP');
  const before = D.nodeParams(raw, 'EXP', D.CT.PRIMARY);
  const r = D.patchNodes(raw, [{ label: 'exp', type: D.CT.PRIMARY, set: { [D.P.HIGHLIGHTS]: -35 } }]);
  assert.deepStrictEqual(r.done, ['exp']);
  const after = D.nodeParams(r.raw, 'EXP', D.CT.PRIMARY);
  assert.strictEqual(after[D.P.HIGHLIGHTS].f32, -35);
  for (const [k, v] of Object.entries(before)) assert.deepStrictEqual(after[k], v, `Parameter ${k} verändert`);
  assert.strictEqual(Object.keys(after).length, Object.keys(before).length + 1);
  // Key und Motion Effects im selben Node: byte-genau
  for (const ty of [9, 15]) assert(D.extractCorrector(r.raw, 'EXP', ty).equals(D.extractCorrector(raw, 'EXP', ty)));
  // Parameterliste bleibt nach ID sortiert
  const ids = Object.keys(after).map(Number);
  assert.deepStrictEqual(ids, [...ids].sort((a, b) => a - b));
  // zurück auf 0 → Eintrag entfernt → wieder byte-gleich mit dem Original
  const back = D.patchNodes(r.raw, [{ label: 'EXP', type: D.CT.PRIMARY, set: { [D.P.HIGHLIGHTS]: null } }]);
  assert(back.raw.equals(raw));
  // durch die XML-Hülle
  const out = D.writeClipBody(xml, r.raw);
  assert.strictEqual(D.nodeParams(D.readClipBody(out), 'EXP', D.CT.PRIMARY)[D.P.HIGHLIGHTS].f32, -35);
  assert.strictEqual(out.slice(0, 2000).replace(/<Body>[^<]*/g, ''), xml.slice(0, 2000).replace(/<Body>[^<]*/g, ''));
});

t('Unbekanntes Label: nichts geändert, gemeldet', () => {
  const raw = D.readClipBody(load('blur-key-motionfx.drx'));
  const r = D.patchNodes(raw, [{ label: 'EXP', type: D.CT.PRIMARY, set: { [D.P.HIGHLIGHTS]: -20 } }]);
  assert.deepStrictEqual(r.missing, ['EXP']);
  assert(r.raw.equals(raw));
});

t('Temporal NR: Frames ×2, Thresholds 1:1; Vorlage übernimmt Mo.Est. & Co.', () => {
  const raw = withLabel(D.readClipBody(load('blur-key-motionfx.drx')), 'NR');
  const p0 = D.nodeParams(raw, 'NR', D.CT.MOTION);
  assert.strictEqual(p0[D.ME.FRAMES].varint, 4, 'Capture: Frames 2 → 4');
  assert.strictEqual(p0[D.ME.TEMPORAL_LUMA].f32, 21);
  const r = D.patchNodes(raw, [D.nrEdit('NR', { frames: 3, luma: 6, chroma: 8 })]);
  const p = D.nodeParams(r.raw, 'NR', D.CT.MOTION);
  assert.strictEqual(p[D.ME.FRAMES].varint, 6);
  assert.strictEqual(p[D.ME.TEMPORAL_LUMA].f32, 6);
  assert.strictEqual(p[D.ME.TEMPORAL_CHROMA].f32, 8);
  assert.deepStrictEqual(p[0x0c40000a], p0[0x0c40000a], 'Motion Range bleibt');
  // Node ohne Motion Effects (Resolve 21) bekommt den Corrector aus der Vorlage
  const r21 = withLabel(D.readClipBody(load('p5-1-node-with-lut.drx')), 'NR');
  const tpl = D.extractCorrector(raw, 'NR', D.CT.MOTION);
  const q = D.patchNodes(r21, [D.nrEdit('NR', { frames: 3, luma: 5, chroma: 7 }, tpl)]);
  const pq = D.nodeParams(q.raw, 'NR', D.CT.MOTION);
  assert(pq[D.ME.FRAMES].varint === 6 && pq[D.ME.TEMPORAL_LUMA].f32 === 5 && pq[0x0c40000a].f32 === p0[0x0c40000a].f32);
  assert.deepStrictEqual(D.nodeParams(q.raw, 'NR', D.CT.PRIMARY), D.nodeParams(r21, 'NR', D.CT.PRIMARY), 'LUT im Node bleibt');
  assert(D.roundTrips(q.raw));
});

t('Neuer Primary-Corrector in leerem Node (Resolve 21)', () => {
  const raw = withLabel(D.readClipBody(load('p5-1-node-with-lut.drx')), 'CONTRAST');
  const r = D.patchNodes(raw, [{ label: 'CONTRAST', type: D.CT.PRIMARY, set: { [D.P.CONTRAST]: 1.18, [D.P.PIVOT]: 0.36 } }]);
  const p = D.nodeParams(r.raw, 'CONTRAST', D.CT.PRIMARY);
  assert(Math.abs(p[D.P.CONTRAST].f32 - 1.18) < 1e-6 && Math.abs(p[D.P.PIVOT].f32 - 0.36) < 1e-6);
  assert(p[0x860000a1].raw, 'LUT-Verweis bleibt');
});

t('Keyframes werden erkannt und nicht angefasst', () => {
  const raw = D.readClipBody(load('keyframed-grade.drx'));
  assert(D.hasKeyframes(raw));
  assert(!D.hasKeyframes(D.readClipBody(load('blur-key-motionfx.drx'))));
});

t('Highlights-Regler aus dem Rolloff-Anteil', () => {
  assert.strictEqual(D.highlightsSlider(0), 0);
  assert.strictEqual(D.highlightsSlider(0.5), -30);
  assert.strictEqual(D.highlightsSlider(1, { highlightsPerAmount: 80 }), -80);
  assert.strictEqual(D.highlightsSlider(2, { highlightsPerAmount: 80 }), -100);
});

console.log(`\n${passed} DRX-Tests bestanden.`);
