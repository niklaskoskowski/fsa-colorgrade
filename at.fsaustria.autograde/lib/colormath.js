/*
 * AutoGrade – Farbmathematik (geteilt zwischen Main- und Renderer-Prozess)
 * DaVinci Intermediate, DaVinci Wide Gamut, Rec.709, YCbCr/Vektorskop.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ColorMath = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- DaVinci Intermediate (Blackmagic Whitepaper) ----
  const DI = {
    A: 0.0075,
    B: 7.0,
    C: 0.07329248,
    M: 10.44426855,
    LIN_CUT: 0.00262409,
    LOG_CUT: 0.02740668,
  };
  /** Eine Blende in DI-Codewerten (gilt für lineare Werte >> 0.0075). */
  const STOP_DI = DI.C;

  function diEncode(x) {
    return x <= DI.LIN_CUT ? x * DI.M : (Math.log2(x + DI.A) + DI.B) * DI.C;
  }
  function diDecode(y) {
    return y <= DI.LOG_CUT ? y / DI.M : Math.pow(2, y / DI.C - DI.B) - DI.A;
  }

  // ---- Primärvalenzen ----
  const D65 = [0.3127, 0.329];
  const PRIMARIES = {
    rec709: { r: [0.64, 0.33], g: [0.3, 0.6], b: [0.15, 0.06], w: D65 },
    dwg: { r: [0.8, 0.313], g: [0.1682, 0.9877], b: [0.079, -0.1155], w: D65 },
  };

  function xyToXYZ(xy) {
    return [xy[0] / xy[1], 1, (1 - xy[0] - xy[1]) / xy[1]];
  }
  function inv3(m) {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    return [
      A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
      B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
      C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
    ];
  }
  function mul3(m, n) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++)
        r[i * 3 + j] = m[i * 3] * n[j] + m[i * 3 + 1] * n[3 + j] + m[i * 3 + 2] * n[6 + j];
    return r;
  }
  function apply3(m, v) {
    return [
      m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
      m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
      m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
    ];
  }
  /** RGB→XYZ-Matrix (zeilenweise) aus Primärvalenzen. */
  function rgbToXYZMatrix(p) {
    const R = xyToXYZ(p.r), G = xyToXYZ(p.g), B = xyToXYZ(p.b), W = xyToXYZ(p.w);
    const P = [R[0], G[0], B[0], R[1], G[1], B[1], R[2], G[2], B[2]];
    const S = apply3(inv3(P), W);
    return [
      P[0] * S[0], P[1] * S[1], P[2] * S[2],
      P[3] * S[0], P[4] * S[1], P[5] * S[2],
      P[6] * S[0], P[7] * S[1], P[8] * S[2],
    ];
  }

  const M709_XYZ = rgbToXYZMatrix(PRIMARIES.rec709);
  const MDWG_XYZ = rgbToXYZMatrix(PRIMARIES.dwg);
  const M709_TO_DWG = mul3(inv3(MDWG_XYZ), M709_XYZ);
  const MDWG_TO_709 = inv3(M709_TO_DWG);
  /** Luminanzgewichte (Y-Zeile) in DWG-linear. */
  const DWG_LUMA = [MDWG_XYZ[3], MDWG_XYZ[4], MDWG_XYZ[5]];
  const REC709_LUMA = [0.2126, 0.7152, 0.0722];

  // ---- Display (Rec.709 / Gamma 2.4) ----
  const DISPLAY_GAMMA = 2.4;
  function displayToLinear(v) {
    return v <= 0 ? 0 : Math.pow(v, DISPLAY_GAMMA);
  }
  function linearToDisplay(v) {
    return v <= 0 ? 0 : Math.pow(v, 1 / DISPLAY_GAMMA);
  }

  // ---- YCbCr / Vektorskop (klassische Graticule nach BT.601, Display-Werte 0..1) ----
  // Die Hauttonlinie (I-Achse, 123°) ist in dieser Geometrie definiert:
  // Rot ≈ 103°, Gelb ≈ 167°, Magenta ≈ 61°.
  /** Hauttonlinie im Vektorskop (Grad, gegen den Uhrzeigersinn ab +Cb). */
  const SKIN_LINE_DEG = 123;
  function rgbToYCbCr(r, g, b) {
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    return [y, 0.492 * (b - y), 0.877 * (r - y)]; // U/V-Skalierung der Vektorskop-Graticule
  }
  function yCbCrToRgb(y, cb, cr) {
    const r = y + cr / 0.877;
    const b = y + cb / 0.492;
    const g = (y - 0.299 * r - 0.114 * b) / 0.587;
    return [r, g, b];
  }
  function vectorAngle(cb, cr) {
    let a = (Math.atan2(cr, cb) * 180) / Math.PI;
    if (a < 0) a += 360;
    return a;
  }

  // ---- Display-Modell (Näherung der Ausgabe Szene-linear → Rec.709 Gamma 2.4 mit Tonemapping) ----
  // Wird genutzt, um gemessene Display-Werte in Blenden (Szene) umzurechnen.
  function tonemap(x) {
    x = Math.max(0, x) * 0.6;
    return Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
  }
  function sceneToDisplay(L) {
    return Math.pow(tonemap(L), 1 / DISPLAY_GAMMA);
  }
  function displayToScene(d) {
    d = Math.min(Math.max(d, 0.002), 0.995);
    let lo = 0, hi = 64;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (sceneToDisplay(mid) < d) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }
  /** Display-Wert → Blenden relativ zu 18 % Grau. */
  function displayToStops(d) {
    return Math.log2(displayToScene(d) / 0.18);
  }

  /** Monotone kubische Interpolation (Fritsch-Carlson). xs aufsteigend. */
  function pchip(xs, ys) {
    const n = xs.length;
    if (n === 1) return () => ys[0];
    const h = [], dl = [];
    for (let i = 0; i < n - 1; i++) { h.push(xs[i + 1] - xs[i]); dl.push((ys[i + 1] - ys[i]) / h[i]); }
    const m = new Array(n);
    m[0] = dl[0]; m[n - 1] = dl[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (dl[i - 1] * dl[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / dl[i - 1] + w2 / dl[i]);
      }
    }
    return (x) => {
      if (x <= xs[0]) return ys[0];
      if (x >= xs[n - 1]) return ys[n - 1];
      let i = 0;
      while (x > xs[i + 1]) i++;
      const t = (x - xs[i]) / h[i], t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h[i] * m[i] +
        (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h[i] * m[i + 1];
    };
  }

  /**
   * Szenenbezogenes Proxy (DaVinci Wide Gamut / DaVinci Intermediate, 8 Bit RGBA) in-place
   * in das interne Display-Modell umrechnen. Damit ist die Messung exakt umkehrbar (displayToScene).
   */
  let _dec = null, _enc = null;
  function diFrameToDisplay(data) {
    if (!_dec) {
      _dec = new Float64Array(256);
      for (let i = 0; i < 256; i++) _dec[i] = diDecode(i / 255);
      _enc = new Uint8Array(4097);
      for (let i = 0; i <= 4096; i++) _enc[i] = Math.round(Math.pow(i / 4096, 1 / DISPLAY_GAMMA) * 255);
    }
    const M = MDWG_TO_709;
    for (let i = 0; i < data.length; i += 4) {
      const a = _dec[data[i]], b = _dec[data[i + 1]], c = _dec[data[i + 2]];
      const r = M[0] * a + M[1] * b + M[2] * c, g = M[3] * a + M[4] * b + M[5] * c, bl = M[6] * a + M[7] * b + M[8] * c;
      const Y = Math.max(1e-6, 0.2126 * r + 0.7152 * g + 0.0722 * bl);
      const k = tonemap(Y) / Y;
      data[i] = _enc[Math.round(clamp(r * k, 0, 1) * 4096)];
      data[i + 1] = _enc[Math.round(clamp(g * k, 0, 1) * 4096)];
      data[i + 2] = _enc[Math.round(clamp(bl * k, 0, 1) * 4096)];
    }
    return data;
  }

  // ---- Hilfen ----
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  function smoothstep(e0, e1, x) {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function median(arr) {
    const a = arr.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
    if (!a.length) return NaN;
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }
  function percentile(arr, p) {
    const a = arr.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
    if (!a.length) return NaN;
    const idx = clamp((a.length - 1) * p, 0, a.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lerp(a[lo], a[hi], idx - lo);
  }

  /** Display-Rec.709 (0..1) → DWG linear. */
  function display709ToDwgLinear(rgb) {
    return apply3(M709_TO_DWG, rgb.map(displayToLinear));
  }
  /** DWG linear → Display-Rec.709 (0..1, ohne Tonemapping – nur Vorschau). */
  function dwgLinearToDisplay709(lin) {
    return apply3(MDWG_TO_709, lin).map((v) => clamp(linearToDisplay(v), 0, 1));
  }

  return {
    DI, STOP_DI, diEncode, diDecode,
    PRIMARIES, M709_TO_DWG, MDWG_TO_709, DWG_LUMA, REC709_LUMA,
    inv3, mul3, apply3, rgbToXYZMatrix,
    DISPLAY_GAMMA, displayToLinear, linearToDisplay,
    SKIN_LINE_DEG, rgbToYCbCr, yCbCrToRgb, vectorAngle,
    display709ToDwgLinear, dwgLinearToDisplay709,
    clamp, lerp, smoothstep, median, percentile,
    tonemap, sceneToDisplay, displayToScene, displayToStops, pchip, diFrameToDisplay,
  };
});
