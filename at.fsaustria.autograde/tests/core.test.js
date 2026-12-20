/* Node-Tests der Kernlogik: node tests/core.test.js */
'use strict';
const assert = require('assert');
const CM = require('../lib/colormath');
const A = require('../lib/analyze');
const { computeCorrections } = require('../lib/correction');
const Looks = require('../lib/looks');
const { detectCamera, DEFAULT_PROFILES } = require('../lib/cameras');
const { DEFAULT_SETTINGS } = require('../lib/store');

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('✓', name); };

// DI Roundtrip
t('DaVinci Intermediate roundtrip', () => {
  for (const x of [0, 0.001, 0.0026, 0.01, 0.18, 1, 10, 100]) {
    assert(Math.abs(CM.diDecode(CM.diEncode(x)) - x) < 1e-6 * Math.max(1, x), `x=${x}`);
  }
  assert(Math.abs(CM.diEncode(0.36) - CM.diEncode(0.18) - CM.STOP_DI) < 0.003);
});

t('Matrizen: Weiß bleibt Weiß', () => {
  const w = CM.apply3(CM.M709_TO_DWG, [1, 1, 1]);
  w.forEach((v) => assert(Math.abs(v - 1) < 1e-6));
  const sumL = CM.DWG_LUMA.reduce((a, b) => a + b, 0);
  assert(Math.abs(sumL - 1) < 1e-6);
});

t('Rot liegt bei ~103°, Hauttonlinie zwischen Rot und Gelb', () => {
  const [, cb, cr] = CM.rgbToYCbCr(1, 0, 0);
  assert(Math.abs(CM.vectorAngle(cb, cr) - 103) < 1.5);
  const [, cb2, cr2] = CM.rgbToYCbCr(1, 1, 0);
  assert(Math.abs(CM.vectorAngle(cb2, cr2) - 167) < 1.5);
});

// Synthetisches Bild: Graukarte mit Farbstich
function makeFrame(w, h, base, cast, face) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const v = base * (0.7 + 0.6 * (x / w));
    let rgb = [v * cast[0], v * cast[1], v * cast[2]];
    if (face && x > w * 0.4 && x < w * 0.6 && y > h * 0.3 && y < h * 0.7) rgb = face;
    d[i] = rgb[0] * 255; d[i + 1] = rgb[1] * 255; d[i + 2] = rgb[2] * 255; d[i + 3] = 255;
  }
  return d;
}

t('Analyse erkennt Unterbelichtung und warmen Stich', () => {
  const W = 160, H = 90;
  const frame = makeFrame(W, H, 0.25, [1.04, 1.0, 0.94]);
  const m = A.analyzeFrame(frame, W, H, []);
  assert(m.lum < 0.3 && m.lum > 0.2, `lum ${m.lum}`);
  assert(m.neutral && m.neutral[0] > m.neutral[2], 'warm erkannt');

  const agg = A.aggregateClip([0, 10, 20, 30, 40].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
  assert(agg.ok && !agg.dynamic && !agg.drifting);

  const s = { ...DEFAULT_SETTINGS, wbMode: 'neutral', strength: 1, mode: 'voll' };
  const c = computeCorrections([{ id: 'a', camera: 'x', m: agg }], s).get('a');
  assert(c.exposureStops > 0.5, `exp ${c.exposureStops}`);
  // R runter, B hoch
  assert(c.wbGains[0] < 0 && c.wbGains[2] > 0, `wb ${c.wbGains}`);
  // Nach Anwendung der Gains ist das Neutral (in DWG) wieder grau
  const n = CM.apply3(CM.M709_TO_DWG, agg.neutral).map((v, i) => v * Math.pow(2, c.wbGains[i]));
  assert(Math.abs(Math.log2(n[0] / n[1])) < 0.02 && Math.abs(Math.log2(n[2] / n[1])) < 0.02, `n ${n}`);
  assert(/^1\.0\d+ 0\.9\d+ |^0\.9\d+ /.test(c.cdl.bal.Slope));
  // EXP hebt an (Offset und/oder Gain), alle Kanäle gleich
  const eo = c.cdl.exp.Offset.split(' '), es = c.cdl.exp.Slope.split(' ');
  assert(new Set(eo).size === 1 && new Set(es).size === 1 && (+eo[0] > 0 || +es[0] > 1), JSON.stringify(c.cdl.exp));
});

t('Konservativ begrenzt stärker als voll', () => {
  const W = 160, H = 90;
  const m = A.analyzeFrame(makeFrame(W, H, 0.08, [1, 1, 1]), W, H, []);
  const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
  const k = computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, strength: 1 }).get('a');
  const v = computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, strength: 1, mode: 'voll' }).get('a');
  // sehr dunkel → Nachtszene: beide Modi auf dasselbe Nacht-Ziel (unteres Drittel), höchstens maxDarkExp
  assert(k.dark && v.dark && k.exposureStops <= 3.01 && Math.abs(v.exposureStops - k.exposureStops) < 0.3, `${k.exposureStops} / ${v.exposureStops}`);
  assert(+k.scopeWant.mid <= 0.24 + 1e-9, `Nacht-Ziel ${k.scopeWant.mid}`);
  // normal belichtet, nur etwas dunkel → konservativ höchstens 1 EV
  const m2 = A.analyzeFrame(makeFrame(W, H, 0.22, [1, 1, 1]), W, H, []);
  const agg2 = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m: m2 })), DEFAULT_SETTINGS);
  const k2 = computeCorrections([{ id: 'a', camera: 'x', m: agg2 }], { ...DEFAULT_SETTINGS, strength: 1, darkSceneWheels: false }).get('a');
  assert(k2.exposureStops <= 1.0001, `${k2.exposureStops}`);
});

t('Lichtsprung (draußen → drinnen) wird als dynamisch markiert', () => {
  const W = 120, H = 68;
  const bright = A.analyzeFrame(makeFrame(W, H, 0.6, [1, 1, 1]), W, H, []);
  const dark = A.analyzeFrame(makeFrame(W, H, 0.12, [1, 1, 1]), W, H, []);
  const samples = [bright, bright, bright, dark, dark, dark].map((m, i) => ({ frame: 100 + i * 12, m }));
  const agg = A.aggregateClip(samples, DEFAULT_SETTINGS);
  assert(agg.dynamic, `range ${agg.expRange}`);
  assert.strictEqual(agg.jumpFrame, 136);
});

t('WB-Drift (Auto-WB) wird erkannt', () => {
  const W = 120, H = 68;
  const ms = [1.0, 1.0, 1.15, 1.3, 1.45, 1.6].map((k) => A.analyzeFrame(makeFrame(W, H, 0.4, [k, 1, 1 / k]), W, H, []));
  const agg = A.aggregateClip(ms.map((m, i) => ({ frame: i * 10, m })), DEFAULT_SETTINGS);
  assert(!agg.dynamic && agg.drifting, `drift ${agg.wbDrift}`);
});

t('Hautton zu gelb → Korrektur Richtung Magenta (G runter)', () => {
  const W = 160, H = 90;
  const yellowSkin = [0.78, 0.66, 0.42];
  const frame = makeFrame(W, H, 0.4, [1, 1, 1], yellowSkin);
  const m = A.analyzeFrame(frame, W, H, [{ x: 0.35, y: 0.2, w: 0.3, h: 0.6 }]);
  assert(m.skin && m.skin.angle > 130, `angle ${m.skin && m.skin.angle}`);
  const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
  const c = computeCorrections([{ id: 'a', camera: 'x', m: agg }],
    { ...DEFAULT_SETTINGS, strength: 1, skinWeight: 1, wbMode: 'neutral' }).get('a');
  assert(c.wbGains[1] < Math.max(c.wbGains[0], c.wbGains[2]), `wb ${c.wbGains}`);
  assert(c.notes.some((n) => /Hautton/.test(n)));
});

t('Kameraabgleich: WB-Ziel = Median, Sättigung pro Kamera', () => {
  const W = 120, H = 68;
  const mk = (cast, sat) => {
    const m = A.analyzeFrame(makeFrame(W, H, 0.4, cast), W, H, []);
    const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
    agg.sat = sat; agg.chP75 = sat; agg.chP95 = sat * 2;
    return agg;
  };
  const clips = [
    { id: 's1', camera: 'sony', m: mk([1.05, 1, 0.95], 0.10) },
    { id: 's2', camera: 'sony', m: mk([1.05, 1, 0.95], 0.10) },
    { id: 'c1', camera: 'canon', m: mk([0.95, 1, 1.08], 0.13) },
  ];
  const r = computeCorrections(clips, { ...DEFAULT_SETTINGS, strength: 1, wbNeutralBlend: 0 });
  assert(Math.abs(r.get('s1').wbGains[0]) < 0.02, 'Mehrheit bleibt');
  assert(r.get('c1').wbGains[0] > 0.03, 'Ausreißer wird angeglichen');
  assert(r.get('c1').saturation < r.get('s1').saturation, `${r.get('c1').saturation} ${r.get('s1').saturation}`);
});

t('Looks: Identität bei 0 %, 33er Cube, Mittelgrau bleibt nahe', () => {
  const cube = Looks.buildCube('summer_track', 0, 9).trim().split('\n');
  const data = cube.filter((l) => /^[\d.]/.test(l));
  assert.strictEqual(data.length, 9 ** 3);
  assert.strictEqual(data[1], '0.125000 0.000000 0.000000');
  const full = Looks.buildCube('summer_track', 100);
  assert(full.split('\n').filter((l) => /^[\d.]/.test(l)).length === 33 ** 3);
  for (const id of Object.keys(Looks.PRESETS)) {
    const g = Looks.applyLook(Looks.PRESETS[id], [Looks.PIVOT, Looks.PIVOT, Looks.PIVOT]);
    g.forEach((v) => assert(Math.abs(v - Looks.PIVOT) < 0.03, `${id} ${g}`));
    // Schwarz und Weiß bleiben im Bereich, Kontrast steigt
    const hi = Looks.applyLook(Looks.PRESETS[id], [0.55, 0.55, 0.55]);
    assert(hi[1] > 0.55 && hi[1] < 1);
  }
});

t('Kameraerkennung', () => {
  const d = (o) => detectCamera({ fileName: '', filePath: '', codec: '', camera: '', bin: '', ...o }, DEFAULT_PROFILES);
  assert.strictEqual(d({ fileName: 'A001_C003_0612AB.R3D' }).profile.id, 'red');
  assert.strictEqual(d({ fileName: 'A001C012_250612XY_CANON.MP4' }).profile.id, 'canon_c50');
  assert.strictEqual(d({ fileName: 'MVI_0042.MP4' }).profile.id, 'canon_r8');
  assert.strictEqual(d({ fileName: 'C0007.MP4', camera: 'ILCE-7SM3' }).profile.id, 'sony_a7s3');
  assert.strictEqual(d({ fileName: 'C0007.MP4', bin: 'Tag1/FX5' }).profile.id, 'sony_fx5');
  assert.strictEqual(d({ fileName: 'C0007.MXF', codec: 'Sony X-OCN LT' }).profile.id, 'sony_xocn');
  assert.strictEqual(d({ fileName: 'C0007.MP4' }).profile.id, 'sony_generic');
  assert.strictEqual(d({ fileName: 'DJI_0001.MP4' }).group, 'D-LogM');
  assert.strictEqual(d({ fileName: 'foo.mov' }).profile, null);
  assert.strictEqual(d({ fileName: 'A_0001C059A260728_174153Z1_CANON.MXF' }).group, 'C-Log2');
});

t('Sample-Verteilung über sichtbare Bereiche', () => {
  const f = A.sampleFrames([[100, 150], [200, 300]], 25, 2, 16);
  assert(f.length >= 5 && f.every((x) => (x >= 100 && x < 150) || (x >= 200 && x < 300)));
});

t('Flaches Bild: CONTRAST-CDL hebt Kontrast, Mitte bleibt, keine Farbverschiebung', () => {
  const { applyToDI } = require('../lib/correction');
  const W = 160, H = 90;
  const d = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { const v = 0.25 + 0.45 * ((i % W) / W); d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = v * 255; d[i * 4 + 3] = 255; }
  const m = A.analyzeFrame(d, W, H, []);
  const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
  for (const contrastMode of ['fit', 'pivot']) {
    const c = computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, strength: 1, mode: 'voll', contrastMode }).get('a');
    assert(c.contrast > 1.05, `${contrastMode} contrast ${c.contrast}`);
    if (contrastMode === 'pivot') assert.strictEqual(c.power, 1);
    const [s1, s2, s3] = c.cdl.contrast.Slope.split(' ');
    assert(s1 === s2 && s2 === s3);
    // Eingang, der nach EXP genau auf dem Pivot landet (EXP linear: ÷ Gain im Szenenlicht; DI: − Offset)
    const inv = c.num.expSpace === 'linear' ? CM.diEncode(CM.diDecode(c.pivot) / c.num.expGain) : c.pivot - c.num.expOffset;
    const mid = applyToDI([inv, inv, inv], c);
    assert(Math.abs(mid[1] - c.pivot) < 0.005, `Pivot bleibt: ${mid[1]} vs ${c.pivot}`);
    assert(Math.abs(mid[0] - mid[2]) < 1e-6);
    const blk = CM.diEncode(CM.displayToScene(0.25)) * 0.85;
    assert(applyToDI([blk, blk, blk], c)[0] > 0, 'kein Schwarz-Abriss unterhalb der Bildtiefen');
  }
});

t('Szenen-Proxy (DWG/DI) wird exakt ins Display-Modell umgerechnet', () => {
  const g = Math.round(CM.diEncode(0.18) * 255);
  const px = CM.diFrameToDisplay(new Uint8ClampedArray([g, g, g, 255]));
  assert(Math.abs(px[0] / 255 - CM.sceneToDisplay(0.18)) < 0.01 && px[0] === px[1] && px[1] === px[2]);
  assert(Math.abs(CM.displayToStops(px[0] / 255)) < 0.06);
});

t('Gegenlicht: Himmel zählt nicht zur Motivbelichtung', () => {
  const W = 160, H = 90;
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const v = y < H * 0.5 ? 0.98 : 0.3; const i = (y * W + x) * 4;
    d[i] = d[i + 1] = d[i + 2] = v * 255; d[i + 3] = 255;
  }
  const m = A.analyzeFrame(d, W, H, []);
  assert(Math.abs(m.subj - 0.3) < 0.02, `subj ${m.subj}`);
  const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
  const c = computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, strength: 1 }).get('a');
  assert(c.exposureStops > 0, `Motiv wird aufgehellt, nicht abgedunkelt: ${c.exposureStops}`);
});

t('CST: Hersteller-Mittelgrau wird zu 18 %, Grau bleibt neutral, DCTL = JS-Mathematik', () => {
  const CST = require('../lib/cst');
  const mid = { slog3: 420 / 1023, logc3: 0.391, logc4: 0.2784, log3g10: 1 / 3, vlog: 0.423, flog2: 0.391, bmdfilm5: 0.3836, dlog: 0.399, clog2: 0.398, clog3: 0.343 };
  for (const k in mid) assert(Math.abs(CST.CURVES[k].js(mid[k]) - 0.18) < 0.002, k);
  for (const g of Object.keys(CST.GROUP_CST)) {
    const w = CST.camToDI(g)([0.45, 0.45, 0.45]);
    assert(Math.abs(w[0] - w[1]) < 1e-6 && Math.abs(w[1] - w[2]) < 1e-6, g);
    const d = CST.build.camDctl(g);
    assert(d.includes('__DEVICE__ float3 transform') && !/NaN|undefined/.test(d), g);
    // DCTL-Rumpf als JS ausführen und mit der JS-Kurve vergleichen
    const body = CST.CURVES[CST.lookup(g).curve].dctl.replace(/(\d)f\b/g, '$1').replace(/_powf/g, 'Math.pow').replace(/_expf/g, 'Math.exp').replace(/_fmaxf/g, 'Math.max');
    const fn = new Function('x', body);
    for (const x of [0.02, 0.1, 0.16, 0.3, 0.5, 0.8]) assert(Math.abs(fn(x) - CST.CURVES[CST.lookup(g).curve].js(x)) < 2e-6 * Math.max(1, Math.abs(fn(x))), `${g} @${x}`);
  }
  const grey = CM.diEncode(0.18);
  const o = CST.diToDisplay([grey, grey, grey]);
  assert(o[0] > 0.38 && o[0] < 0.46 && Math.abs(o[0] - o[2]) < 1e-9);
  assert(CST.supports('c-log2') && !CST.supports('GoPro'));
});

t('Kompakt-CDL entspricht den vier Einzel-Nodes (EXP im DI exakt, linear als Offset-Näherung)', () => {
  const { applyToDI } = require('../lib/correction');
  const W = 160, H = 90;
  const m = A.analyzeFrame(makeFrame(W, H, 0.3, [1, 1, 1]), W, H, []);
  const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m })), DEFAULT_SETTINGS);
  for (const [space, tol] of [['di', 0.004], ['linear', 0.015]]) {
    const c = computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, strength: 1, wbMode: 'neutral', expNodeSpace: space }).get('a');
    const sl = +c.cdl.compact.Slope.split(' ')[0], of = c.cdl.compact.Offset.split(' ').map(Number), pw = +c.cdl.compact.Power.split(' ')[0];
    for (const x of [0.2, 0.35, 0.5]) {
      const ref = applyToDI([x, x, x], c);
      const cmp = of.map((o) => Math.pow(Math.max(x * sl + o, 0), pw));
      cmp.forEach((v, i) => assert(Math.abs(v - ref[i]) < tol, `${space} ${x}: ${v} vs ${ref[i]}`));
    }
  }
});

t('CST-Prüfung: Rec.709-Material im Log-CST wird erkannt, korrektes Material nicht', () => {
  const CST = require('../lib/cst');
  const { assessClip } = require('../lib/correction');
  const W = 160, H = 90;
  const scene = (u, v) => (v < 0.35 ? [0.55 + 0.2 * v, 0.7 + 0.2 * v, 0.88] : v < 0.55 && u > 0.6 ? [0.72, 0.12, 0.1]
    : v < 0.6 && u < 0.2 ? [0.78, 0.58, 0.48] : v < 0.75 ? [0.3 + 0.1 * u, 0.32 + 0.1 * u, 0.33 + 0.1 * u] : [0.18, 0.32, 0.12]);
  const render = (fn) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, c = fn(scene(x / W, y / H));
      for (let k = 0; k < 3; k++) d[i + k] = Math.round(CM.clamp(c[k], 0, 1) * 255);
      d[i + 3] = 255;
    }
    return A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m: A.analyzeFrame(d, W, H, []) })), DEFAULT_SETTINGS);
  };
  assert.deepStrictEqual(assessClip(render((c) => c), DEFAULT_SETTINGS).map((f) => f.code), []);
  for (const g of ['C-Log2', 'C-Log3', 'S-Log3_cine', 'RWG', 'V-Log']) {
    const f = CST.camToDI(g);
    const flags = assessClip(render((c) => CST.diToDisplay(f(c))), DEFAULT_SETTINGS);
    assert(flags.some((x) => x.code === 'cst'), `${g} nicht erkannt`);
  }
});

t('Rauschmessung: Sigma wird getroffen, Textur zählt nicht', () => {
  const W = 640, H = 360;
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const mk = (sigma) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const tex = x > W / 2 ? 40 * Math.sin(x * 0.9) * Math.sin(y * 0.7) : 0; // rechte Hälfte: feine Struktur
      const base = 110 + 30 * (y / H) + tex, n = gauss() * sigma;
      d[i] = base + n; d[i + 1] = base + n; d[i + 2] = base + n; d[i + 3] = 255;
    }
    return A.measureNoise(d, W, H);
  };
  const clean = mk(0), noisy = mk(3);
  assert(clean.ok && clean.luma < 0.5, `clean ${clean.luma}`);
  assert(noisy.ok && Math.abs(noisy.luma - 3) < 0.6, `noisy ${noisy.luma}`);
  const { nrRecommendation } = require('../lib/correction');
  const r = nrRecommendation(noisy);
  assert(r.moEst === 'Better' && r.frames === 3 && r.luma >= 6 && r.luma <= 9);
});

t('Highlights: Rolloff stetig, monoton, nur über dem Knie', () => {
  const { highlightCurve, highlightCube } = require('../lib/correction');
  const f = highlightCurve(0.5, 0.75);
  assert.strictEqual(f(0.3), 0.3);
  assert(Math.abs(f(0.5001) - 0.5001) < 1e-4);
  let prev = -1;
  for (let x = 0; x <= 1; x += 0.01) { assert(f(x) >= prev); prev = f(x); }
  assert(f(0.65) < 0.65 - 0.06 && f(1) < 0.62);
  const lines = highlightCube(0.5, 0.5).trim().split('\n');
  assert(lines.includes('LUT_1D_SIZE 1024') && lines.length === 1024 + 3);
});

t('Sättigung: flaches Bild wird angehoben, Neon und Haut begrenzt', () => {
  const W = 120, H = 68;
  const base = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m: A.analyzeFrame(makeFrame(W, H, 0.4, [1, 1, 1]), W, H, []) })), DEFAULT_SETTINGS);
  const run = (patch) => computeCorrections([{ id: 'a', camera: 'x', m: { ...base, ...patch } }], { ...DEFAULT_SETTINGS, strength: 1 }).get('a');
  const dull = run({ chP75: 0.06, chP95: 0.12 });
  assert(dull.saturation > 1.1, `dull ${dull.saturation}`);
  const loud = run({ chP75: 0.2, chP95: 0.5 });
  assert(loud.saturation < 1, `loud ${loud.saturation}`);
  const skin = run({ chP75: 0.06, chP95: 0.12, skin: { angle: 123, mag: 0.15, count: 500, rgb: [0.7, 0.5, 0.4] } });
  assert(skin.saturation < dull.saturation && skin.notes.some((n) => /Haut/.test(n)));
});

t('Kameras: Bilder → sRGB, 8 Bit → Rec.709, alle Gruppen', () => {
  const { allGroups, bitDepthOf } = require('../lib/cameras');
  assert.strictEqual(detectCamera({ fileName: 'Logo.PNG' }, DEFAULT_PROFILES).group, 'sRGB');
  const d8 = detectCamera({ fileName: 'C0001.MP4', camera: 'ILCE-7SM3', bitDepth: 8 }, DEFAULT_PROFILES);
  assert(d8.group === 'Rec.709' && d8.eightBit && d8.logGroup === 'S-Log3_cine');
  assert.strictEqual(detectCamera({ fileName: 'B001.R3D', bitDepth: 8 }, DEFAULT_PROFILES).group, 'RWG', 'RAW bleibt');
  assert.strictEqual(bitDepthOf({ 'Bit Depth': '10 bit' }), 10);
  const g = allGroups();
  for (const x of ['C-Log2', 'RWG', 'Rec.709', 'sRGB', 'GoPro', 'S-Log3']) assert(g.includes(x));
});

t('Highlights-Regler: heißes Außenbild ≈ −50 (Felix), normales Bild 0', () => {
  const W = 160, H = 90;
  const run = (fn, strength = 0.8) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, v = fn(x / W, y / H);
      d[i] = d[i + 1] = d[i + 2] = Math.round(v * 255); d[i + 3] = 255;
    }
    const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m: A.analyzeFrame(d, W, H, []) })), DEFAULT_SETTINGS);
    return computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, strength, wbMode: 'neutral' }).get('a');
  };
  // Sonne, weiße Zelte/Shirts knapp am Clipping, aber kein flaches Plateau (Test-Screenshot im Feedback)
  const hot = run((u, v) => (v < 0.3 ? 0.955 + 0.025 * u : 0.35 + 0.25 * u));
  assert(hot.highlights && hot.highlights.slider <= -45 && hot.highlights.slider >= -60, JSON.stringify(hot.highlights));
  const calm = run((u, v) => 0.25 + 0.4 * u * v);
  assert(!calm.highlights || calm.highlights.slider === 0, JSON.stringify(calm.highlights));
  const half = run((u, v) => (v < 0.3 ? 0.955 + 0.025 * u : 0.35 + 0.25 * u), 0.4);
  assert(half.highlights.slider > hot.highlights.slider, 'Stärke skaliert den Regler');
  // großer, flach geclippter Himmel (> 5 %): nur mäßig, sonst graue Fläche
  const pinned = run((u, v) => (v < 0.3 ? 1 : 0.35 + 0.25 * u));
  assert(pinned.highlights && pinned.highlights.slider >= -35 && pinned.highlights.slider < 0, JSON.stringify(pinned.highlights));
});

t('Standbilder werden erkannt', () => {
  const { isStillImage } = require('../lib/cameras');
  assert(isStillImage('Sponsor.JPG') && isStillImage('x.png') && isStillImage('a.tiff'));
  assert(!isStillImage('C0001.MP4') && !isStillImage('A001.R3D'));
});

t('Nachtszene (Blueprint): EXP linear nur Gain, unteres Drittel, Schwarz per CONTRAST – kein Offset, kein Lift', () => {
  const { applyToDI } = require('../lib/correction');
  const W = 160, H = 90;
  const run = (fn, extra = {}) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, v = fn(x / W, y / H);
      d[i] = d[i + 1] = d[i + 2] = Math.round(CM.clamp(v, 0, 1) * 255); d[i + 3] = 255;
    }
    const agg = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m: A.analyzeFrame(d, W, H, []) })), DEFAULT_SETTINGS);
    return { agg, c: computeCorrections([{ id: 'a', camera: 'x', m: agg }], { ...DEFAULT_SETTINGS, wbMode: 'neutral', ...extra }).get('a') };
  };
  // Event-Saal: Publikum im Dunkeln, Beamer-Leinwand, Lichterkette (kleine geclippte Punkte)
  const hall = (u, v) => ((((u * 37 + v * 53) * 97) % 1) < 0.006 ? 1 : v < 0.35 && u > 0.3 && u < 0.7 ? 0.5 : 0.015 + 0.11 * (1 - v) * (0.4 + u * 0.6));
  const { agg, c } = run(hall);
  assert(c.dark && c.expSpace === 'linear', 'Nachtszene, EXP linear');
  const w = c.expWheels;
  assert(w.offset === 0 && w.gamma === 0 && w.gain > 2, `nur Gain: ${JSON.stringify(w)}`);
  assert(+c.scopeWant.mid <= 0.24 + 1e-9, `unteres Drittel: ${c.scopeWant.mid}`);
  assert(Math.abs(c.pivot - 0.336) < 1e-9, 'Pivot 0.336');
  const di = (d) => CM.diEncode(CM.displayToScene(d)), disp = (x) => CM.sceneToDisplay(Math.max(CM.diDecode(x), 0));
  const out = (d) => disp(applyToDI([di(d), di(d), di(d)], c)[1]);
  const mid1 = out(agg.subj), blk1 = out(Math.max(agg.p02, 0.005));
  assert(mid1 > agg.subj * 2 && mid1 < 0.34, `Mitten heller, aber Nacht: ${agg.subj.toFixed(3)} → ${mid1.toFixed(3)}`);
  assert(blk1 < 0.06, `Schwarz nicht milchig: ${blk1.toFixed(3)}`);
  // nur Lichtpunkte, keine Leinwand → keine Highlights
  const dots = run((u, v) => ((((u * 37 + v * 53) * 97) % 1) < 0.006 ? 1 : 0.015 + 0.11 * (1 - v) * (0.4 + u * 0.6))).c;
  assert(dots.dark && (!dots.highlights || dots.highlights.slider === 0), `Lichtpunkte allein: ${JSON.stringify(dots.highlights)}`);
  // verrauscht → Belichtung am Rauschboden gedeckelt
  const noisy = computeCorrections([{ id: 'a', camera: 'x', m: { ...agg, noise: { ok: true, luma: 3, chroma: 3 } } }], { ...DEFAULT_SETTINGS, wbMode: 'neutral' }).get('a');
  assert(Math.log2(noisy.expWheels.gain) <= 1.5 + 1e-4 && noisy.notes.some((n) => /Rauschboden/.test(n)), JSON.stringify(noisy.expWheels));
  // normal unterbelichteter Tag (Motiv 25 %) ist keine Nacht: EXP-Gain Richtung Tagesziel
  const day = run((u, v) => 0.12 + 0.3 * u * (1 - 0.3 * v)).c;
  assert(!day.dark && day.expWheels.gain > 1 && day.expWheels.offset === 0, JSON.stringify(day.expWheels));
  // EXP-Node noch im Log (DI): alter Weg mit Offset bleibt verfügbar
  const diPath = run(hall, { expNodeSpace: 'di' }).c;
  assert(diPath.expSpace === 'di' && diPath.dark, 'DI-Weg');
  assert(!run(hall, { darkSceneWheels: false }).c.dark, 'abschaltbar');
});

t('Scope-Prüfung: normale Szene lernt den echten Offset, dunkle Szene trifft per Gain', () => {
  const { scopeAdjust, MODES } = require('../lib/correction');
  const di = (d) => CM.diEncode(CM.displayToScene(d)), disp = (x) => CM.sceneToDisplay(Math.max(CM.diDecode(x), 0));
  const TRUE_R = 0.4; // Resolve: Offset wirkt nur 40 % so stark wie angenommen
  const loop = (base, want, dark, wheels) => {
    const measure = (wh, con) => {
      const f = (x) => con.slope * (wh.gain * x + wh.offset * TRUE_R) + con.offset;
      return { subj: disp(f(base.mid)), p02: disp(f(base.black)) };
    };
    let st = { wheels, contrast: { slope: 1, offset: 0, power: 1 }, dark };
    st.sc = measure(st.wheels, st.contrast);
    let r = null;
    for (let i = 0; i < 5; i++) {
      const a = scopeAdjust(st, want, MODES.konservativ);
      if (!a.changed) break;
      st = { prev: { sc: st.sc, wheels: st.wheels }, wheels: a.wheels, contrast: a.contrast, r: a.r, dark };
      st.sc = measure(st.wheels, st.contrast);
      if (a.learned) r = a.r;
    }
    return { sc: st.sc, r, wheels: st.wheels };
  };
  const off = (sc, want) => Math.abs(Math.log2(CM.displayToScene(sc.subj) / CM.displayToScene(want.mid)));
  // normal, etwas zu dunkel: Offset, Wirkung wird gelernt
  const wantN = { mid: 0.38, black: 0.035 };
  const n = loop({ mid: di(0.2), black: di(0.03) }, wantN, false, { offset: 0.04, gain: 1, gamma: 0 });
  assert(n.r != null && Math.abs(n.r - TRUE_R) < 0.12, `gelernt: ${n.r}`);
  assert(off(n.sc, wantN) < 0.3 && n.sc.p02 < 0.06, JSON.stringify(n.sc));
  // sehr dunkel (Fuß der Kurve): Gain trägt, Offset setzt nur das Schwarz
  const wantD = { mid: 0.3, black: 0.035 };
  const d = loop({ mid: di(0.05), black: di(0.012) }, wantD, true, { offset: 0, gain: 2, gamma: 0 });
  assert(off(d.sc, wantD) < 0.3, `Mitten: ${JSON.stringify(d.sc)}`);
  assert(Math.abs(d.sc.p02 - wantD.black) < 0.015, `Schwarz: ${d.sc.p02}`);
  assert(d.wheels.gain > 2, `Gain trägt: ${JSON.stringify(d.wheels)}`);
});

t('Highlights: nach dem Kontrast gerechnet; „pinned“ nur bei echtem Sensor-Clipping (Plateau)', () => {
  const W = 160, H = 90;
  // Plateau-Messung: Sensor-Clipping sammelt sich auf einem Wert, helle Wolken mit Zeichnung nicht
  const mk = (fn) => { const d = new Uint8ClampedArray(W * H * 4); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4, v = Math.round(fn(x / W, y / H) * 255); d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; } return d; };
  const clipped = mk((u, v) => (v < 0.3 ? 0.93 : 0.3 + 0.3 * u));
  const clouds = mk((u, v) => (v < 0.3 ? 0.80 + 0.13 * u * v * 3 : 0.3 + 0.3 * u));
  assert(A.plateauFrac(clipped, W, H) > 0.25, 'Sensor-Clipping erkannt');
  assert(A.plateauFrac(clouds, W, H) < 0.03, 'Wolken mit Zeichnung sind kein Plateau');
  assert.strictEqual(A.plateauFrac(mk(() => 0.4), W, H), 0, 'dunkles Bild: kein Plateau');
  // gleiche Messung, im Display >5 % geclippt: mit Plateau gedeckelt, ohne Plateau (Wolken mit Zeichnung) frei
  const base = A.aggregateClip([0, 5, 10].map((f) => ({ frame: f, m: A.analyzeFrame(mk((u, v) => (v < 0.3 ? 1 : 0.35 + 0.25 * u)), W, H, []) })), DEFAULT_SETTINGS);
  const run = (m) => computeCorrections([{ id: 'a', camera: 'x', m }], { ...DEFAULT_SETTINGS, wbMode: 'neutral' }).get('a');
  const pinned = run({ ...base, plateauFrac: 0.3 }), free = run({ ...base, plateauFrac: 0 });
  assert(pinned.highlights.slider >= -35, `Plateau → max −35: ${pinned.highlights.slider}`);
  assert(free.highlights.slider < pinned.highlights.slider, `ohne Plateau stärker: ${free.highlights.slider}`);
  // nach dem Kontrast: hebt CONTRAST die Spitze an, muss der Regler mindestens so stark sein wie ohne Kontrast-Hub
  const flat = run({ ...base, plateauFrac: 0, p02: 0.12 }); // flaches Schwarz → Kontrast > 1
  assert(+flat.cdl.contrast.Slope.split(' ')[0] > 1 && flat.highlights.slider <= free.highlights.slider, `${flat.contrast} / ${flat.highlights.slider} vs ${free.highlights.slider}`);
});

/** Post-Clip-DCTL nach JS übersetzen (für den Vergleich DCTL = Modell). */
function dctlToJs(src) {
  let js = src.replace(/\/\/[^\n]*/g, '')
    .replace(/__DEVICE__ float3 transform\([^)]*\)/, 'function transform(p_R, p_G, p_B)')
    .replace(/__DEVICE__ float (\w+)\(float (\w+)\)/g, 'function $1($2)')
    .replace(/(\d)f\b/g, '$1')
    .replace(/const float /g, 'const ').replace(/\bfloat /g, 'let ')
    .replace(/_powf/g, 'Math.pow').replace(/_expf/g, 'Math.exp').replace(/_fmaxf/g, 'Math.max').replace(/_fminf/g, 'Math.min')
    .replace(/make_float3\(([^;]*)\);/g, '[$1];');
  return new Function(`${js}; return transform;`)();
}

t('Sättigungskompression im Post-Clip: aus = unverändert, an = nur über dem Knie, Luminanz bleibt, DCTL = Modell', () => {
  const CST = require('../lib/cst');
  const samples = [];
  for (const di of [0.1, 0.3, 0.45, 0.55, 0.62, 0.7, 0.8]) for (const hue of [[1, 0.2, 0.2], [0.2, 0.3, 1], [0.3, 1, 0.4], [1, 0.7, 0.5], [1, 1, 1]]) samples.push(hue.map((h) => di * (0.75 + 0.25 * h)));
  for (const out of Object.keys(CST.OUTPUTS)) {
    for (const knee of [null, 0.8]) {
      const fn = dctlToJs(CST.build.outDctl(out, knee));
      for (const rgb of samples) {
        const a = fn(...rgb), b = CST.diToDisplay(rgb, out, knee);
        a.forEach((v, i) => assert(Math.abs(v - b[i]) < 1e-5, `${out} ${knee} ${rgb}: DCTL ${a} vs JS ${b}`));
      }
    }
    // aus = identisch zum bisherigen Weg, an = nur Pixel mit einem Kanal über dem Knie
    let touched = 0;
    for (const rgb of samples) {
      const off = CST.diToDisplay(rgb, out), on = CST.diToDisplay(rgb, out, 0.8);
      const linMax = Math.max(...off.map((v) => Math.pow(v, CST.OUTPUTS[out].gamma)));
      const diff = Math.max(...on.map((v, i) => Math.abs(v - off[i])));
      if (linMax < 0.8 - 1e-6) assert(diff < 1e-9, `${out}: unter dem Knie verändert ${rgb}`);
      if (diff > 1e-4) touched++;
    }
    assert(touched > 0, `${out}: Kompression greift`);
  }
  // Luminanz bleibt (linear, Rec.709), Kanal-Clipping sinkt
  const bright = [0.62, 0.5, 0.85]; // helles, gesättigtes Blau
  const lin = (d) => d.map((v) => Math.pow(v, 2.4));
  const y = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const off = CST.diToDisplay(bright, 'rec709_24'), on = CST.diToDisplay(bright, 'rec709_24', 0.8);
  assert(Math.max(...off) >= 0.999 && Math.max(...on) < Math.max(...off), `Clipping ${off} → ${on}`);
  assert(Math.abs(y(lin(on)) - Math.min(1, y(lin(CST.diToDisplay(bright, 'rec709_24', 0.8))))) < 1e-9);
  assert.strictEqual(CST.files.out('dctl', 'rec709_24'), 'AutoGrade_DWG_to_Rec709_G24.dctl');
  assert.strictEqual(CST.files.out('dctl', 'rec709_24', 0.8), 'AutoGrade_DWG_to_Rec709_G24_SC80.dctl');
});

console.log(`\n${passed} Tests bestanden.`);
