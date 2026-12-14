/*
 * AutoGrade – Look-Presets als 3D-LUTs (Ein-/Ausgang: DaVinci Wide Gamut / DaVinci Intermediate).
 * Die LUT sitzt im Node "LOOK" und arbeitet damit im Timeline-Farbraum vor der Ausgabetransformation.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./colormath'));
  else root.Looks = factory(root.ColorMath);
})(typeof self !== 'undefined' ? self : this, function (CM) {
  'use strict';

  const PIVOT = CM.diEncode(0.18); // ≈ 0.336

  /**
   * Werte für Tints in DI-Codewerten (0.0733 = 1 Blende).
   * shadowTint / highlightTint werden luminanzneutral gemacht.
   */
  const PRESETS = {
    summer_track: {
      label: 'Summer Track',
      description: 'Knackig, warme Lichter, leicht kühle Schatten – Sonne, Asphalt, Lack.',
      contrast: 1.18, sat: 1.12, rolloff: 1.6,
      shadowTint: [-0.010, 0.001, 0.012], highlightTint: [0.010, 0.003, -0.012],
      warmth: [0.003, 0, -0.003], skinProtect: 0.7, blackLift: 0.004,
    },
    golden_hour: {
      label: 'Golden Hour',
      description: 'Weicher, warm, goldene Lichter – Abendsonne an der Strecke.',
      contrast: 1.10, sat: 1.08, rolloff: 1.9,
      shadowTint: [-0.004, 0.000, 0.006], highlightTint: [0.016, 0.005, -0.016],
      warmth: [0.008, 0.002, -0.008], skinProtect: 0.6, blackLift: 0.008,
    },
    clean_motorsport: {
      label: 'Clean Motorsport',
      description: 'Neutral, sauber, mehr Kontrast und Farbe – Werbung & Produkt.',
      contrast: 1.12, sat: 1.06, rolloff: 1.5,
      shadowTint: [0, 0, 0], highlightTint: [0, 0, 0],
      warmth: [0, 0, 0], skinProtect: 0.8, blackLift: 0.0,
    },
  };

  function zeroLuma(v) {
    const L = CM.DWG_LUMA;
    const s = (L[0] * v[0] + L[1] * v[1] + L[2] * v[2]) / (L[0] + L[1] + L[2]);
    return v.map((x) => x - s);
  }

  function hue709(lin) {
    const [r, g, b] = CM.apply3(CM.MDWG_TO_709, lin);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (d <= 1e-9) return { h: 0, s: 0 };
    let h;
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
    return { h, s: mx > 0 ? d / mx : 0 };
  }

  /** Wendet ein Preset auf einen DI-Wert (r,g,b ∈ ~0..1) an. */
  function applyLook(p, rgb) {
    const sh = zeroLuma(p.shadowTint), hi = zeroLuma(p.highlightTint), wa = zeroLuma(p.warmth);
    let lin = rgb.map(CM.diDecode);
    const L = Math.max(1e-6, CM.DWG_LUMA[0] * lin[0] + CM.DWG_LUMA[1] * lin[1] + CM.DWG_LUMA[2] * lin[2]);
    const yl = CM.diEncode(L);

    // Kontrast um Mittelgrau mit weichem Toe/Shoulder (farbtonerhaltend)
    const d = yl - PIVOT;
    const k = p.rolloff;
    let yl2 = PIVOT + Math.tanh(d * p.contrast * k) / k;
    yl2 += p.blackLift * (1 - CM.smoothstep(0.05, 0.3, yl2));
    let y = rgb.map((v) => v + (yl2 - yl));

    // Split-Toning + Wärme
    const ws = 1 - CM.smoothstep(0.15, 0.45, yl2);
    // Lichter-Tönung läuft vor Weiß wieder aus (Himmel/Spitzlichter bleiben sauber)
    const nearWhite = CM.smoothstep(0.5, 0.62, yl2);
    const wh = CM.smoothstep(0.33, 0.47, yl2) * (1 - nearWhite);
    y = y.map((v, i) => v + sh[i] * ws + hi[i] * wh + wa[i] * (1 - 0.8 * nearWhite));

    // Sättigung (in Lichtern/Schatten zurückgenommen, Haut geschützt)
    lin = y.map(CM.diDecode);
    const L2 = Math.max(1e-6, CM.DWG_LUMA[0] * lin[0] + CM.DWG_LUMA[1] * lin[1] + CM.DWG_LUMA[2] * lin[2]);
    const tone = CM.smoothstep(0.05, 0.25, yl2) * (1 - 0.6 * CM.smoothstep(0.6, 0.95, yl2));
    const { h } = hue709(lin);
    const skinW = CM.smoothstep(5, 18, h) * (1 - CM.smoothstep(40, 55, h));
    const satAmt = 1 + (p.sat - 1) * tone * (1 - p.skinProtect * skinW);
    lin = lin.map((v) => L2 + (v - L2) * satAmt);

    return lin.map((v) => CM.clamp(CM.diEncode(Math.max(v, -0.0005)), 0, 1));
  }

  /** Erzeugt den Inhalt einer .cube-Datei. */
  function buildCube(presetId, intensity, size = 33) {
    const p = PRESETS[presetId];
    const amt = intensity / 100;
    const lines = [
      `TITLE "AutoGrade ${p ? p.label : 'Identity'} ${p ? intensity : ''}"`.trim(),
      '# Input/Output: DaVinci Wide Gamut / DaVinci Intermediate',
      `LUT_3D_SIZE ${size}`,
      'DOMAIN_MIN 0.0 0.0 0.0',
      'DOMAIN_MAX 1.0 1.0 1.0',
    ];
    const n = size - 1;
    for (let b = 0; b < size; b++) {
      for (let g = 0; g < size; g++) {
        for (let r = 0; r < size; r++) {
          const inp = [r / n, g / n, b / n];
          let o = inp;
          if (p) {
            const full = applyLook(p, inp);
            o = inp.map((v, i) => v + (full[i] - v) * amt);
          }
          lines.push(o.map((v) => v.toFixed(6)).join(' '));
        }
      }
    }
    return lines.join('\n') + '\n';
  }

  function lutFileName(presetId, intensity) {
    return presetId === 'identity' ? 'AutoGrade_Identity.cube' : `AutoGrade_${presetId}_${intensity}.cube`;
  }

  /** Vorschau: Look auf ein Display-709-Bild (ImageData) anwenden (Näherung ohne Tonemapping). */
  function previewImageData(src, dst, presetId, intensity) {
    const p = PRESETS[presetId];
    const amt = intensity / 100;
    const cache = new Map();
    for (let i = 0; i < src.length; i += 4) {
      const key = ((src[i] >> 2) << 12) | ((src[i + 1] >> 2) << 6) | (src[i + 2] >> 2);
      let out = cache.get(key);
      if (!out) {
        const disp = [src[i] / 255, src[i + 1] / 255, src[i + 2] / 255];
        const lin = CM.display709ToDwgLinear(disp);
        const di = lin.map((v) => CM.diEncode(Math.max(0, v)));
        const full = p ? applyLook(p, di) : di;
        const mixed = di.map((v, k) => v + (full[k] - v) * amt);
        out = CM.dwgLinearToDisplay709(mixed.map(CM.diDecode)).map((v) => Math.round(v * 255));
        cache.set(key, out);
      }
      dst[i] = out[0]; dst[i + 1] = out[1]; dst[i + 2] = out[2]; dst[i + 3] = 255;
    }
  }

  return { PRESETS, applyLook, buildCube, lutFileName, previewImageData, PIVOT };
});
