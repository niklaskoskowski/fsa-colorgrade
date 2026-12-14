/*
 * AutoGrade – Farbraum-Transformationen als DCTL (exakt) bzw. 3D-LUT (Fallback).
 * Damit kann das Plugin die Color Groups der FSA-Doku selbst befüllen:
 *   Pre-Clip  CAM>DWG : Kamera-Log/Gamut → DaVinci Wide Gamut / DaVinci Intermediate
 *   Post-Clip DWG>709 : DaVinci Wide Gamut / Intermediate → Rec.709 Gamma 2.2 (mit Tonemapping)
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
};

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

/** DWG/DI → Rec.709 Gamma 2.2 (Display, 0..1) – gleiches Tonemapping wie das Messmodell. */
function diToDisplay(rgb, gamma = 2.2) {
  const l = CM.apply3(CM.MDWG_TO_709, rgb.map(CM.diDecode));
  const Y = Math.max(1e-6, 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]);
  const k = CM.tonemap(Y) / Y;
  return l.map((v) => Math.pow(CM.clamp(v * k, 0, 1), 1 / gamma));
}

function outDctl(gamma = 2.2) {
  const M = CM.MDWG_TO_709;
  return `// AutoGrade DWG>709 – DaVinci Wide Gamut / DaVinci Intermediate -> Rec.709 Gamma ${gamma} (luminanzbasiertes Tonemapping)
__DEVICE__ float ag_lin(float y) { return y <= 0.02740668f ? y / 10.44426855f : _powf(2.0f, y / 0.07329248f - 7.0f) - 0.0075f; }
__DEVICE__ float ag_out(float v) { return _powf(_fminf(_fmaxf(v, 0.0f), 1.0f), ${F(1 / gamma)}); }
${TRANSFORM}
{
    const float r = ag_lin(p_R);
    const float g = ag_lin(p_G);
    const float b = ag_lin(p_B);
    const float R = ${F(M[0])} * r + ${F(M[1])} * g + ${F(M[2])} * b;
    const float G = ${F(M[3])} * r + ${F(M[4])} * g + ${F(M[5])} * b;
    const float B = ${F(M[6])} * r + ${F(M[7])} * g + ${F(M[8])} * b;
    const float Y = _fmaxf(0.2126f * R + 0.7152f * G + 0.0722f * B, 0.000001f);
    const float x = Y * 0.6f;
    const float k = _fminf((x * (2.51f * x + 0.03f)) / (x * (2.43f * x + 0.59f) + 0.14f), 1.0f) / Y;
    return make_float3(ag_out(R * k), ag_out(G * k), ag_out(B * k));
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
  out: (ext) => `AutoGrade_DWG_to_Rec709_G22.${ext}`,
};
const build = {
  camDctl, outDctl,
  camCube: (group) => cube(camToDI(group), `AutoGrade CAM>DWG ${group}`),
  outCube: () => cube((rgb) => diToDisplay(rgb), 'AutoGrade DWG>709 Gamma 2.2'),
};

module.exports = { GROUP_CST, CURVES, GAMUTS, supports, lookup, camToDI, diToDisplay, files, build };
