/*
 * AutoGrade – Farbraum-Transformationen als DCTL (exakt) bzw. 3D-LUT (Fallback).
 * Damit kann das Plugin die Color Groups der FSA-Doku selbst befüllen:
 *   Pre-Clip  CAM>DWG : Kamera-Log/Gamut → DaVinci Wide Gamut / DaVinci Intermediate
 *   Post-Clip DWG>OUT : DaVinci Wide Gamut / Intermediate → Ausgabe (Rec.709 Gamma 2.4 / 2.2, DCI-P3 Gamma 2.6; mit Tonemapping)
 * Die API kann keine CST-Effekte anlegen, wohl aber eine LUT/DCTL auf einen vorhandenen Node setzen.
 */
'use strict';
const CM = require('./colormath');

const D65 = [0.3127, 0.329];
const GAMUTS = {
  rec709: { r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06], w: D65 },
  rec2020: { r: [0.708, 0.292], g: [0.17, 0.797], b: [0.131, 0.046], w: D65 },
  awg3: { r: [0.684, 0.313], g: [0.221, 0.848], b: [0.0861, -0.102], w: D65 },
  awg4: { r: [0.7347, 0.2653], g: [0.1424, 0.8576], b: [0.0991, -0.0308], w: D65 },
  rwg: { r: [0.780308, 0.304253], g: [0.121595, 1.493994], b: [0.095612, -0.084589], w: D65 },
  cinema: { r: [0.74, 0.27], g: [0.17, 1.14], b: [0.08, -0.1], w: D65 },
  sgamut3cine: { r: [0.766, 0.275], g: [0.225, 0.8], b: [0.089, -0.087], w: D65 },
  sgamut3: { r: [0.73, 0.28], g: [0.14, 0.855], b: [0.1, -0.05], w: D65 },
  vgamut: { r: [0.73, 0.28], g: [0.165, 0.84], b: [0.1, -0.03], w: D65 },
  dgamut: { r: [0.71, 0.31], g: [0.21, 0.88], b: [0.09, -0.08], w: D65 },
  bwg5: { r: [0.7177215, 0.3171181], g: [0.228041, 0.861569], b: [0.1005841, -0.0820452], w: D65 },
  // DCI-P3 mit DCI-Weiß (Kino); D65 wird per Bradford auf DCI-Weiß angepasst → Grau bleibt R=G=B
  p3dci: { r: [0.68, 0.32], g: [0.265, 0.69], b: [0.15, 0.06], w: [0.314, 0.351] },
};

/** Ausgabe-Farbräume (Post-Clip). rcm = Name in Resolves Projekteinstellung „Output color space“. */
const OUTPUTS = {
  rec709_24: { label: 'Rec.709 · Gamma 2.4', gamut: 'rec709', gamma: 2.4, file: 'Rec709_G24', rcm: 'Rec.709 Gamma 2.4' },
  rec709_22: { label: 'Rec.709 · Gamma 2.2', gamut: 'rec709', gamma: 2.2, file: 'Rec709_G22', rcm: 'Rec.709 Gamma 2.2' },
  p3dci: { label: 'DCI-P3 · Gamma 2.6', gamut: 'p3dci', gamma: 2.6, file: 'P3DCI_G26', rcm: 'P3-DCI' },
};
const outputOf = (key) => OUTPUTS[key] || OUTPUTS.rec709_24;

const LC4 = (() => {
  const a = (Math.pow(2, 18) - 16) / 117.45, b = (1023 - 95) / 1023, c = 95 / 1023;
  const s = (7 * Math.log(2) * Math.pow(2, 7 - (14 * c) / b)) / (a * b);
  const t = (Math.pow(2, (14 * -c) / b + 6) - 64) / a;
  return { a, b, c, s, t };
})();
const F = (v) => { const s = Number(v).toPrecision(10); return (/[.e]/.test(s) ? s : `${s}.0`) + 'f'; };

// Jede Kurve: js(x) → szenenlinear, dctl = Rumpf von "float ag_decode(float x)"
const CURVES = {
  gamma24: { js: (x) => Math.pow(Math.max(x, 0), 2.4), dctl: 'return _powf(_fmaxf(x, 0.0f), 2.4f);' },
  srgb: {
    js: (x) => (x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)),
    dctl: 'return x <= 0.04045f ? x / 12.92f : _powf((x + 0.055f) / 1.055f, 2.4f);',
  },
  logc3: {
    js: (x) => (x > 5.367655 * 0.010591 + 0.092809 ? (Math.pow(10, (x - 0.385537) / 0.24719) - 0.052272) / 5.555556 : (x - 0.092809) / 5.367655),
    dctl: 'return x > 0.1496582f ? (_powf(10.0f, (x - 0.385537f) / 0.24719f) - 0.052272f) / 5.555556f : (x - 0.092809f) / 5.367655f;',
  },
  logc4: {
    js: (x) => (x < 0 ? x * LC4.s + LC4.t : (Math.pow(2, (14 * (x - LC4.c)) / LC4.b + 6) - 64) / LC4.a),
    dctl: `return x < 0.0f ? x * ${F(LC4.s)} + ${F(LC4.t)} : (_powf(2.0f, 14.0f * (x - ${F(LC4.c)}) / ${F(LC4.b)} + 6.0f) - 64.0f) / ${F(LC4.a)};`,
  },
  log3g10: {
    js: (x) => (x < 0 ? x / 15.1927 : (Math.pow(10, x / 0.224282) - 1) / 155.975327) - 0.01,
    dctl: 'return (x < 0.0f ? x / 15.1927f : (_powf(10.0f, x / 0.224282f) - 1.0f) / 155.975327f) - 0.01f;',
  },
  clog2: {
    js: (x) => (x >= 0.092864125 ? (Math.pow(10, (x - 0.092864125) / 0.24136077) - 1) / 87.099375 : -(Math.pow(10, (0.092864125 - x) / 0.24136077) - 1) / 87.099375) * 0.9,
    dctl: 'return (x >= 0.092864125f ? (_powf(10.0f, (x - 0.092864125f) / 0.24136077f) - 1.0f) / 87.099375f : -(_powf(10.0f, (0.092864125f - x) / 0.24136077f) - 1.0f) / 87.099375f) * 0.9f;',
  },
  clog3: {
    js: (x) => (x < 0.097465473 ? -(Math.pow(10, (0.12783901 - x) / 0.36726845) - 1) / 14.98325 : x <= 0.15277891 ? (x - 0.12512219) / 1.9754798 : (Math.pow(10, (x - 0.12240537) / 0.36726845) - 1) / 14.98325) * 0.9,
    dctl: 'return (x < 0.097465473f ? -(_powf(10.0f, (0.12783901f - x) / 0.36726845f) - 1.0f) / 14.98325f : (x <= 0.15277891f ? (x - 0.12512219f) / 1.9754798f : (_powf(10.0f, (x - 0.12240537f) / 0.36726845f) - 1.0f) / 14.98325f)) * 0.9f;',
  },
  slog3: {
    js: (x) => (x >= 171.2102946929 / 1023 ? Math.pow(10, (x * 1023 - 420) / 261.5) * 0.19 - 0.01 : ((x * 1023 - 95) * 0.01125) / (171.2102946929 - 95)),
    dctl: 'return x >= 0.1673609919f ? _powf(10.0f, (x * 1023.0f - 420.0f) / 261.5f) * 0.19f - 0.01f : (x * 1023.0f - 95.0f) * 0.01125f / 76.2102946929f;',
  },
  vlog: {
    js: (x) => (x < 0.181 ? (x - 0.125) / 5.6 : Math.pow(10, (x - 0.598206) / 0.241514) - 0.00873),
    dctl: 'return x < 0.181f ? (x - 0.125f) / 5.6f : _powf(10.0f, (x - 0.598206f) / 0.241514f) - 0.00873f;',
  },
  nlog: {
    js: (x) => (x >= 452 / 1023 ? Math.exp((x * 1023 - 619) / 150) : Math.pow((x * 1023) / 650, 3) - 0.0075),
    dctl: 'return x >= 0.4418377322f ? _expf((x * 1023.0f - 619.0f) / 150.0f) : _powf(x * 1023.0f / 650.0f, 3.0f) - 0.0075f;',
  },
  flog2: {
    js: (x) => (x >= 0.100686685370811 ? (Math.pow(10, (x - 0.384316) / 0.245281) - 0.064829) / 5.555556 : (x - 0.092864) / 8.799461),
    dctl: 'return x >= 0.1006866854f ? (_powf(10.0f, (x - 0.384316f) / 0.245281f) - 0.064829f) / 5.555556f : (x - 0.092864f) / 8.799461f;',
  },
  dlog: {
    js: (x) => (x <= 0.14 ? (x - 0.0929) / 6.025 : (Math.pow(10, 3.89616 * x - 2.27752) - 0.0108) / 0.9892),
    dctl: 'return x <= 0.14f ? (x - 0.0929f) / 6.025f : (_powf(10.0f, 3.89616f * x - 2.27752f) - 0.0108f) / 0.9892f;',
  },
  bmdfilm5: {
    js: (x) => (x < 8.283605932402494 * 0.005 + 0.09246575342465753 ? (x - 0.09246575342465753) / 8.283605932402494 : Math.exp((x - 0.5300133392291939) / 0.08692876065491224) - 0.005494072432257808),
    dctl: 'return x < 0.1338837831f ? (x - 0.09246575342f) / 8.283605932f : _expf((x - 0.5300133392f) / 0.08692876065f) - 0.005494072432f;',
  },
};

// Gruppen der FSA-Doku. Nicht aufgeführte (N-Log, D-LogM, GoPro, Insta360, A-Log2, F-Log2C) haben
// keine öffentlich gesicherte Formel – dort bleibt der CST-Node Handarbeit.
const GROUP_CST = {
  'Rec.709': ['rec709', 'gamma24'], sRGB: ['rec709', 'srgb'],
  AWG4: ['awg4', 'logc4'], AWG3: ['awg3', 'logc3'], RWG: ['rwg', 'log3g10'],
  'C-Log2': ['cinema', 'clog2'], 'C-Log3': ['cinema', 'clog3'],
  'S-Log3_cine': ['sgamut3cine', 'slog3'], 'S-Log3': ['sgamut3', 'slog3'],
  'V-Log': ['vgamut', 'vlog'], 'F-Log2': ['rec2020', 'flog2'],
  'D-Log': ['dgamut', 'dlog'], BWG: ['bwg5', 'bmdfilm5'],
};
const lookup = (group) => {
  const key = Object.keys(GROUP_CST).find((k) => k.toLowerCase() === String(group).toLowerCase());
  return key ? { key, gamut: GROUP_CST[key][0], curve: GROUP_CST[key][1] } : null;
};
const supports = (group) => !!lookup(group);
const camMatrix = (gamut) => CM.mul3(CM.inv3(CM.rgbToXYZMatrix(CM.PRIMARIES.dwg)), CM.rgbToXYZMatrix(GAMUTS[gamut]));
const safe = (s) => String(s).replace(/[^\w.\-]+/g, '_');

const DI_ENC = '__DEVICE__ float ag_di(float x) { return x <= 0.00262409f ? x * 10.44426855f : (_log2f(x + 0.0075f) + 7.0f) * 0.07329248f; }';
const TRANSFORM = '__DEVICE__ float3 transform(int p_Width, int p_Height, int p_X, int p_Y, float p_R, float p_G, float p_B)';

/** Kamera → DWG/DI als Funktion (DI-Werte, nicht geklemmt). */
function camToDI(group) {
  const g = lookup(group);
  const M = camMatrix(g.gamut), dec = CURVES[g.curve].js;
  return (rgb) => CM.apply3(M, rgb.map(dec)).map((v) => CM.diEncode(v));
}

function camDctl(group) {
  const g = lookup(group), M = camMatrix(g.gamut);
  return `// AutoGrade CAM>DWG – ${g.key}: ${g.gamut} / ${g.curve} -> DaVinci Wide Gamut / DaVinci Intermediate
__DEVICE__ float ag_decode(float x) { ${CURVES[g.curve].dctl} }
${DI_ENC}
${TRANSFORM}
{
    const float r = ag_decode(p_R);
    const float g = ag_decode(p_G);
    const float b = ag_decode(p_B);
    const float R = ${F(M[0])} * r + ${F(M[1])} * g + ${F(M[2])} * b;
    const float G = ${F(M[3])} * r + ${F(M[4])} * g + ${F(M[5])} * b;
    const float B = ${F(M[6])} * r + ${F(M[7])} * g + ${F(M[8])} * b;
    return make_float3(ag_di(R), ag_di(G), ag_di(B));
}
`;
}

// Bradford-Weißpunktanpassung (D65 → Zielweiß), damit Grau grau bleibt
const BRADFORD = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
function adaptMatrix(fromXY, toXY) {
  const xyz = (xy) => [xy[0] / xy[1], 1, (1 - xy[0] - xy[1]) / xy[1]];
  const a = CM.apply3(BRADFORD, xyz(fromXY)), b = CM.apply3(BRADFORD, xyz(toXY));
  const D = [b[0] / a[0], 0, 0, 0, b[1] / a[1], 0, 0, 0, b[2] / a[2]];
  return CM.mul3(CM.inv3(BRADFORD), CM.mul3(D, BRADFORD));
}
const outMatrix = (o) => {
  const tgt = GAMUTS[o.gamut];
  const cat = adaptMatrix(D65, tgt.w);
  return CM.mul3(CM.inv3(CM.rgbToXYZMatrix(tgt)), CM.mul3(cat, CM.rgbToXYZMatrix(CM.PRIMARIES.dwg)));
};
const DWG_Y = () => CM.DWG_LUMA;
/** Luminanzgewichte im Ausgabe-Farbraum (Y-Zeile von dessen RGB→XYZ). */
const outLuma = (o) => { const m = CM.rgbToXYZMatrix(GAMUTS[o.gamut]); return [m[3], m[4], m[5]]; };
/** Knie der Sättigungskompression (0.5–0.95) oder null = aus. */
const kneeOf = (satKnee) => (Number.isFinite(satKnee) && satKnee > 0 ? CM.clamp(satKnee, 0.5, 0.95) : null);

/**
 * Sättigungskompression in den Lichtern (optional, wie Gamut-Mapping im CST bzw. Lum vs Sat am Clipping-Rand):
 * läuft ein Kanal (linear, nach dem Tonemapping) über das Knie, wird die Sättigung dieses Pixels weich Richtung
 * seiner Luminanz zurückgenommen (tanh-Knie bis 1). Luminanz und Farbton bleiben; unter dem Knie ändert sich nichts.
 */
function satCompress(c, ly, knee) {
  const y = ly[0] * c[0] + ly[1] * c[1] + ly[2] * c[2];
  const mx = Math.max(c[0], c[1], c[2]);
  let t = 1;
  if (y >= 1) t = 0;
  else if (mx > knee && mx > y) {
    const sft = knee + (1 - knee) * Math.tanh((mx - knee) / (1 - knee));
    t = Math.max(0, (sft - y) / (mx - y));
  }
  return t === 1 ? c : c.map((v) => y + (v - y) * t);
}

/** DWG/DI → Ausgabe (Display, 0..1) – gleiches Tonemapping wie die DCTL. output: Schlüssel aus OUTPUTS. */
function diToDisplay(rgb, output = 'rec709_24', satKnee = null) {
  const o = outputOf(output), M = outMatrix(o), knee = kneeOf(satKnee);
  const lin = rgb.map(CM.diDecode);
  const L = DWG_Y();
  const Y = Math.max(1e-6, L[0] * lin[0] + L[1] * lin[1] + L[2] * lin[2]);
  const k = CM.tonemap(Y) / Y;
  let c = CM.apply3(M, lin).map((v) => v * k);
  if (knee) c = satCompress(c, outLuma(o), knee);
  return c.map((v) => Math.pow(CM.clamp(v, 0, 1), 1 / o.gamma));
}

function outDctl(output = 'rec709_24', satKnee = null) {
  const o = outputOf(output), M = outMatrix(o), L = DWG_Y(), knee = kneeOf(satKnee), ly = outLuma(o);
  const sc = knee ? `
    // Sättigungskompression in den Lichtern ab ${knee.toFixed(2)} (Luminanz und Farbton bleiben)
    {
        const float y = ${F(ly[0])} * R + ${F(ly[1])} * G + ${F(ly[2])} * B;
        const float mx = _fmaxf(R, _fmaxf(G, B));
        float t = 1.0f;
        if (y >= 1.0f) t = 0.0f;
        else if (mx > ${F(knee)} && mx > y) {
            const float u = (mx - ${F(knee)}) / ${F(1 - knee)};
            const float th = 1.0f - 2.0f / (_expf(2.0f * u) + 1.0f);
            const float sft = ${F(knee)} + ${F(1 - knee)} * th;
            t = _fmaxf(0.0f, (sft - y) / (mx - y));
        }
        R = y + (R - y) * t; G = y + (G - y) * t; B = y + (B - y) * t;
    }` : '';
  return `// AutoGrade DWG>OUT – DaVinci Wide Gamut / DaVinci Intermediate -> ${o.label} (luminanzbasiertes Tonemapping${knee ? `, Sättigungskompression ab ${knee.toFixed(2)}` : ''})
__DEVICE__ float ag_lin(float y) { return y <= 0.02740668f ? y / 10.44426855f : _powf(2.0f, y / 0.07329248f - 7.0f) - 0.0075f; }
__DEVICE__ float ag_out(float v) { return _powf(_fminf(_fmaxf(v, 0.0f), 1.0f), ${F(1 / o.gamma)}); }
${TRANSFORM}
{
    const float r = ag_lin(p_R);
    const float g = ag_lin(p_G);
    const float b = ag_lin(p_B);
    const float Y = _fmaxf(${F(L[0])} * r + ${F(L[1])} * g + ${F(L[2])} * b, 0.000001f);
    const float x = Y * 0.6f;
    const float k = _fminf((x * (2.51f * x + 0.03f)) / (x * (2.43f * x + 0.59f) + 0.14f), 1.0f) / Y;
    float R = (${F(M[0])} * r + ${F(M[1])} * g + ${F(M[2])} * b) * k;
    float G = (${F(M[3])} * r + ${F(M[4])} * g + ${F(M[5])} * b) * k;
    float B = (${F(M[6])} * r + ${F(M[7])} * g + ${F(M[8])} * b) * k;${sc}
    return make_float3(ag_out(R), ag_out(G), ag_out(B));
}
`;
}

function cube(fn, title, size = 65) {
  const out = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0'];
  const n = size - 1;
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    out.push(fn([r / n, g / n, b / n]).map((v) => CM.clamp(v, 0, 1).toFixed(6)).join(' '));
  }
  return out.join('\n') + '\n';
}

const files = {
  cam: (group, ext) => `AutoGrade_CAM_${safe(lookup(group).key)}_to_DWG.${ext}`,
  out: (ext, output = 'rec709_24', satKnee = null) => `AutoGrade_DWG_to_${outputOf(output).file}${kneeOf(satKnee) ? `_SC${Math.round(kneeOf(satKnee) * 100)}` : ''}.${ext}`,
};
const build = {
  camDctl, outDctl,
  camCube: (group) => cube(camToDI(group), `AutoGrade CAM>DWG ${group}`),
  outCube: (output = 'rec709_24', satKnee = null) => cube((rgb) => diToDisplay(rgb, output, satKnee), `AutoGrade DWG>OUT ${outputOf(output).label}${kneeOf(satKnee) ? ' SC' : ''}`),
};

module.exports = { GROUP_CST, CURVES, GAMUTS, OUTPUTS, outputOf, kneeOf, satCompress, supports, lookup, camToDI, diToDisplay, files, build };
