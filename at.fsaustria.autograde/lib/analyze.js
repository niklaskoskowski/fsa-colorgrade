/*
 * AutoGrade – Bildanalyse (läuft im Panel/Renderer, testbar in Node)
 * analyzeFrame(): misst ein einzelnes Proxy-Frame (Display Rec.709).
 * aggregateClip(): fasst die Samples eines Clips zusammen und erkennt Lichtsprünge/WB-Drift.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./colormath'));
  else root.Analyze = factory(root.ColorMath);
})(typeof self !== 'undefined' ? self : this, function (CM) {
  'use strict';

  const ANALYSIS_VERSION = 6;
  const HI_CUT = 0.88; // ab hier: Himmel/Spitzlichter – zählen nicht zur Motivbelichtung
  const ZONES = { sh: [0.04, 0.25], mid: [0.25, 0.6], hi: [0.6, 0.93] };

  /**
   * @param {Uint8ClampedArray} data RGBA
   * @param {number} w
   * @param {number} h
   * @param {Array<{x:number,y:number,w:number,h:number}>} faces normalisiert 0..1
   */
  function analyzeFrame(data, w, h, faces) {
    const n = w * h;
    const hist = new Float64Array(256); // gewichtet (Mitte betont)
    const histS = new Float64Array(256); // Motiv: gewichtet, ohne Himmel/Spitzlichter
    const histU = new Uint32Array(256); // ungewichtet
    let wSum = 0, sSum = 0, bright = 0;
    const zone = { sh: [0, 0, 0, 0], mid: [0, 0, 0, 0], hi: [0, 0, 0, 0] };
    let clipped = 0;
    // Plausibilität des CST: Farbclipping, Neon-Sättigung, abgesoffene Tiefen
    let colorClip = 0, neon = 0, crushed = 0;

    // neutrale Pixel (für Weißabgleich), linear 709
    let nr = 0, ng = 0, nb = 0, nCount = 0;
    // Graue-Welt-Fallback
    let gr = 0, gg = 0, gb = 0, gCount = 0;
    const sats = [];

    const cx = w / 2, cy = h / 2;
    const maxD2 = cx * cx + cy * cy;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const bin = Math.min(255, Math.round(lum * 255));
        const dx = x - cx, dy = y - cy;
        const wgt = Math.max(0.3, 1 - 0.7 * ((dx * dx + dy * dy) / maxD2));
        hist[bin] += wgt;
        histU[bin]++;
        wSum += wgt;
        if (mx >= 0.985) clipped++;
        if (lum < 0.012) crushed++;
        if (mx > 0.3 && mx - mn > 0.5 && (mx >= 0.985 || mn <= 0.01)) colorClip++;
        if (mx > 0.15 && (mx - mn) / mx > 0.88) neon++;
        if (lum < HI_CUT) {
          // Motiv eher in Mitte/unterer Hälfte
          const vy = (y / h - 0.55) / 0.55;
          const sw = wgt * Math.max(0.35, 1 - 0.5 * vy * vy);
          histS[bin] += sw; sSum += sw;
        } else bright++;
        if (mx < 0.97) {
          const satZ = mx > 0 ? (mx - mn) / mx : 0;
          for (const k in ZONES) {
            const [zlo, zhi] = ZONES[k];
            if (lum >= zlo && lum < zhi && satZ < (k === 'sh' ? 0.3 : 0.2)) {
              const z = zone[k];
              z[0] += CM.displayToLinear(r); z[1] += CM.displayToLinear(g); z[2] += CM.displayToLinear(b); z[3]++;
            }
          }
        }

        if (lum > 0.1 && lum < 0.9 && mx < 0.97) {
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          if ((x + y) % 3 === 0) sats.push(Math.hypot(...CM.rgbToYCbCr(r, g, b).slice(1)));
          const lr = CM.displayToLinear(r), lg = CM.displayToLinear(g), lb = CM.displayToLinear(b);
          gr += lr; gg += lg; gb += lb; gCount++;
          if (sat < 0.18 && lum > 0.12 && lum < 0.85) {
            nr += lr; ng += lg; nb += lb; nCount++;
          }
        }
      }
    }

    const histMedian = (hh, total) => {
      let acc = 0;
      for (let k = 0; k < 256; k++) {
        acc += hh[k];
        if (acc >= total / 2) return k / 255;
      }
      return 1;
    };
    // gewichtetes Perzentil (z. B. Motiv-Lichter ohne Lichtquellen/Spitzlichter)
    const histPctW = (hh, total, p) => {
      let acc = 0;
      for (let k = 0; k < 256; k++) {
        acc += hh[k];
        if (acc >= total * p) return k / 255;
      }
      return 1;
    };
    const histPct = (p) => {
      let acc = 0;
      for (let k = 0; k < 256; k++) {
        acc += histU[k];
        if (acc >= n * p) return k / 255;
      }
      return 1;
    };

    let neutral = null;
    let grayWorld = false;
    if (nCount >= n * 0.01) {
      neutral = [nr / nCount, ng / nCount, nb / nCount];
    } else if (gCount >= n * 0.05) {
      neutral = [gr / gCount, gg / gCount, gb / gCount];
      grayWorld = true;
    }

    // ---- Hauttöne aus Gesichtern ----
    let skin = null;
    if (faces && faces.length) {
      let sr = 0, sg = 0, sb = 0, sc = 0;
      for (const f of faces) {
        const x0 = Math.floor((f.x + f.w * 0.2) * w), x1 = Math.ceil((f.x + f.w * 0.8) * w);
        const y0 = Math.floor((f.y + f.h * 0.3) * h), y1 = Math.ceil((f.y + f.h * 0.75) * h);
        for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
          for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
            const i = (y * w + x) * 4;
            const r = data[i] / 255, g = data[i + 1] / 255, b = data[i + 2] / 255;
            const [Y, cb, cr] = CM.rgbToYCbCr(r, g, b);
            const mag = Math.hypot(cb, cr);
            const ang = CM.vectorAngle(cb, cr);
            if (Y > 0.12 && Y < 0.9 && mag > 0.015 && mag < 0.3 && ang > 75 && ang < 175) {
              sr += r; sg += g; sb += b; sc++;
            }
          }
        }
      }
      if (sc >= 30) {
        const rgb = [sr / sc, sg / sc, sb / sc];
        const [, cb, cr] = CM.rgbToYCbCr(...rgb);
        skin = { rgb, angle: CM.vectorAngle(cb, cr), mag: Math.hypot(cb, cr), count: sc };
      }
    }

    const zones = {};
    for (const k in zone) {
      const z = zone[k];
      zones[k] = z[3] >= n * 0.004 ? { rgb: [z[0] / z[3], z[1] / z[3], z[2] / z[3]], count: z[3] } : null;
    }
    return {
      lum: histMedian(hist, wSum),
      subj: sSum > 0 ? histMedian(histS, sSum) : histMedian(hist, wSum),
      // hellste Motivteile ohne Lichtquellen (> 0.88): „Weiß“ einer dunklen Szene
      subjHi: sSum > 0 ? histPctW(histS, sSum, 0.95) : histPct(0.95),
      brightFrac: bright / n,
      zones,
      p01: histPct(0.01),
      p02: histPct(0.02),
      p98: histPct(0.98),
      p99: histPct(0.99),
      clipFrac: clipped / n,
      colorClipFrac: colorClip / n,
      neonFrac: neon / n,
      crushFrac: crushed / n,
      chP75: sats.length ? CM.percentile(sats, 0.75) : NaN,
      chP95: sats.length ? CM.percentile(sats, 0.95) : NaN,
      neutral,
      neutralCount: grayWorld ? 0 : nCount,
      grayWorld,
      sat: sats.length ? CM.median(sats) : NaN,
      skin,
      faces: faces ? faces.length : 0,
    };
  }

  /** log2-Verhältnisse R/G und B/G eines linearen 709-Wertes, im DWG-Raum. */
  function wbLogs(neutral709) {
    const d = CM.apply3(CM.M709_TO_DWG, neutral709);
    const g = Math.max(d[1], 1e-6);
    return [Math.log2(Math.max(d[0], 1e-6) / g), Math.log2(Math.max(d[2], 1e-6) / g)];
  }

  /**
   * @param {Array<{frame:number, m:ReturnType<typeof analyzeFrame>}>} samples
   * @param {{dynamicStops:number, wbDriftThreshold:number}} opts
   */
  function aggregateClip(samples, opts) {
    const valid = samples.filter((s) => s.m && s.m.lum > 0.004);
    if (!valid.length) return { ok: false, reason: 'Keine auswertbaren Frames (schwarz?)' };

    const subjOf = (m) => (m.subj != null ? m.subj : m.lum);
    const stops = valid.map((s) => CM.displayToStops(Math.max(subjOf(s.m), 0.004)));
    const lumMed = CM.median(valid.map((s) => subjOf(s.m)));

    // Zonen (Tiefen/Mitten/Lichter): neutrale Flächen je Zone, gewichtet über alle Samples
    const zones = {};
    for (const k of ['sh', 'mid', 'hi']) {
      let r = 0, g = 0, b = 0, c = 0;
      for (const s of valid) {
        const z = s.m.zones && s.m.zones[k];
        if (!z) continue;
        r += z.rgb[0] * z.count; g += z.rgb[1] * z.count; b += z.rgb[2] * z.count; c += z.count;
      }
      zones[k] = c ? { rgb: [r / c, g / c, b / c], count: c } : null;
    }
    const expRange = valid.length >= 5
      ? CM.percentile(stops, 0.9) - CM.percentile(stops, 0.1)
      : Math.max(...stops) - Math.min(...stops);

    // Weißabgleich
    const wbSamples = valid.filter((s) => s.m.neutral);
    let neutral = null, grayWorld = false, wbDrift = 0, wbPerSample = [];
    if (wbSamples.length) {
      let r = 0, g = 0, b = 0, wt = 0;
      for (const s of wbSamples) {
        const k = s.m.grayWorld ? 0.3 : 1;
        r += s.m.neutral[0] * k; g += s.m.neutral[1] * k; b += s.m.neutral[2] * k; wt += k;
      }
      neutral = [r / wt, g / wt, b / wt];
      grayWorld = wbSamples.every((s) => s.m.grayWorld);
      wbPerSample = wbSamples.map((s) => ({ frame: s.frame, logs: wbLogs(s.m.neutral) }));
      const mr = CM.median(wbPerSample.map((x) => x.logs[0]));
      const mb = CM.median(wbPerSample.map((x) => x.logs[1]));
      const dists = wbPerSample.map((x) => Math.hypot(x.logs[0] - mr, x.logs[1] - mb));
      wbDrift = wbPerSample.length >= 4 ? CM.percentile(dists, 0.9) : Math.max(...dists);
    }

    // Haut
    const skinSamples = valid.filter((s) => s.m.skin);
    let skin = null;
    if (skinSamples.length) {
      let r = 0, g = 0, b = 0, c = 0;
      for (const s of skinSamples) {
        const k = s.m.skin.count;
        r += s.m.skin.rgb[0] * k; g += s.m.skin.rgb[1] * k; b += s.m.skin.rgb[2] * k; c += k;
      }
      const rgb = [r / c, g / c, b / c];
      const [, cb, cr] = CM.rgbToYCbCr(...rgb);
      skin = { rgb, angle: CM.vectorAngle(cb, cr), mag: Math.hypot(cb, cr), count: c, samples: skinSamples.length };
    }

    // Größter Sprung (für Marker)
    let jump = null;
    for (let i = 1; i < valid.length; i++) {
      const dExp = Math.abs(stops[i] - stops[i - 1]);
      let dWb = 0;
      if (valid[i].m.neutral && valid[i - 1].m.neutral) {
        const a = wbLogs(valid[i].m.neutral), b = wbLogs(valid[i - 1].m.neutral);
        dWb = Math.hypot(a[0] - b[0], a[1] - b[1]);
      }
      const score = dExp + dWb * 4;
      if (!jump || score > jump.score) jump = { frame: valid[i].frame, score, dExp, dWb };
    }

    const dynamic = expRange > opts.dynamicStops;
    const drifting = !dynamic && wbDrift > opts.wbDriftThreshold;

    return {
      ok: true,
      version: ANALYSIS_VERSION,
      samples: valid.length,
      lum: lumMed,
      subj: lumMed,
      lumAll: CM.median(valid.map((s) => s.m.lum)),
      p02: CM.percentile(valid.map((s) => (s.m.p02 != null ? s.m.p02 : s.m.p01)), 0.2),
      p98: CM.percentile(valid.map((s) => (s.m.p98 != null ? s.m.p98 : s.m.p99)), 0.8),
      brightFrac: CM.median(valid.map((s) => s.m.brightFrac || 0)),
      subjHi: medianOf(valid, 'subjHi'),
      zones,
      expRange,
      p99: CM.percentile(valid.map((s) => s.m.p99), 0.9),
      p01: CM.percentile(valid.map((s) => s.m.p01), 0.1),
      clipFrac: CM.median(valid.map((s) => s.m.clipFrac)),
      plateauFrac: medianOf(valid, 'plateauFrac'),
      colorClipFrac: medianOf(valid, 'colorClipFrac'),
      neonFrac: medianOf(valid, 'neonFrac'),
      crushFrac: medianOf(valid, 'crushFrac'),
      chP75: medianOf(valid, 'chP75'),
      chP95: medianOf(valid, 'chP95'),
      neutral,
      grayWorld,
      wbDrift,
      sat: CM.median(valid.map((s) => s.m.sat)),
      skin,
      dynamic,
      drifting,
      jumpFrame: (dynamic || drifting) && jump ? jump.frame : null,
      curve: valid.map((s, i) => [s.frame, +stops[i].toFixed(3)]),
    };
  }

  function medianOf(valid, key) {
    const v = valid.map((s) => s.m[key]).filter(Number.isFinite);
    return v.length ? CM.median(v) : NaN;
  }

  /**
   * Rauschen aus einem Standbild in voller Auflösung (8 Bit RGBA, Display).
   * Residuum = Pixel minus Mittel der 8 Nachbarn, gemessen in den flachsten Blöcken der Mitten.
   * Ergebnis in 8-Bit-Codewerten (Sigma). Textur hebt den Wert leicht an – daher die flachsten 15 %.
   */
  function measureNoise(data, w, h) {
    const B = 16;
    const Y = new Float32Array(w * h), Cb = new Float32Array(w * h), Cr = new Float32Array(w * h);
    for (let i = 0, p = 0; p < w * h; p++, i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      Y[p] = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      Cb[p] = (b - Y[p]) / 1.8556;
      Cr[p] = (r - Y[p]) / 1.5748;
    }
    const resid = (A, x, y) => {
      const o = y * w + x;
      return A[o] - (A[o - 1] + A[o + 1] + A[o - w] + A[o + w] + A[o - w - 1] + A[o - w + 1] + A[o + w - 1] + A[o + w + 1]) / 8;
    };
    const blocks = [];
    for (let by = 1; by + B < h - 1; by += B) {
      for (let bx = 1; bx + B < w - 1; bx += B) {
        let sy = 0, syy = 0, sr = 0, scb = 0, scr = 0, grad = 0, n = 0, hi = 0;
        for (let y = by; y < by + B; y++) {
          for (let x = bx; x < bx + B; x++) {
            const o = y * w + x, v = Y[o];
            if (v > 245 || v < 8) hi++;
            sy += v; syy += v * v;
            const ry = resid(Y, x, y), rb = resid(Cb, x, y), rr = resid(Cr, x, y);
            sr += ry * ry; scb += rb * rb; scr += rr * rr;
            grad += Math.abs(Y[o + 1] - Y[o - 1]) + Math.abs(Y[o + w] - Y[o - w]);
            n++;
          }
        }
        const mean = sy / n;
        if (hi > n * 0.02 || mean < 30 || mean > 210) continue;
        // Fläche mit Verlauf: Gradient über den Block statt Pixelrauschen
        const sd = Math.sqrt(Math.max(syy / n - mean * mean, 0));
        blocks.push({ grad: grad / n, sd, y: Math.sqrt(sr / n / 1.125), c: Math.sqrt((scb + scr) / (2 * n) / 1.125) });
      }
    }
    if (blocks.length < 12) return { ok: false, luma: NaN, chroma: NaN, blocks: blocks.length };
    blocks.sort((a, b) => a.grad - b.grad);
    const flat = blocks.slice(0, Math.max(6, Math.round(blocks.length * 0.15)));
    return {
      ok: true,
      luma: +CM.median(flat.map((b) => b.y)).toFixed(3),
      chroma: +CM.median(flat.map((b) => b.c)).toFixed(3),
      blocks: flat.length,
    };
  }

  /**
   * Echtes Clipping („pinned“): Anteil der Pixel genau auf dem höchsten Wert des Frames (flaches Plateau) –
   * gemessen am szenenbezogenen Proxy VOR der Display-Umrechnung. Helle Wolken mit Zeichnung verteilen sich über
   * viele Werte; ein ausgebrannter Sensor sammelt sich auf einem. Nur ab Code 200 (8 Bit), sonst ist nichts hell.
   */
  function plateauFrac(data, w, h) {
    const n = w * h;
    let top = 0;
    for (let p = 0; p < n; p++) { const i = p * 4, mx = Math.max(data[i], data[i + 1], data[i + 2]); if (mx > top) top = mx; }
    if (top < 200) return 0;
    let c = 0;
    for (let p = 0; p < n; p++) { const i = p * 4; if (Math.max(data[i], data[i + 1], data[i + 2]) >= top - 1) c++; }
    return c / n;
  }

  /** Verteilt Sample-Zeitpunkte über die sichtbaren Bereiche eines Clips. */
  function sampleFrames(intervals, fps, sampleFps, maxSamples) {
    const total = intervals.reduce((a, [s, e]) => a + (e - s), 0);
    if (total <= 0) return [];
    const want = Math.max(3, Math.min(maxSamples, Math.ceil((total / fps) * sampleFps)));
    const pad = Math.min(2, Math.floor(total / 8));
    const usable = Math.max(1, total - 2 * pad);
    const out = [];
    for (let k = 0; k < want; k++) {
      let pos = pad + Math.floor(((k + 0.5) / want) * usable);
      for (const [s, e] of intervals) {
        const len = e - s;
        if (pos < len) { out.push(s + pos); break; }
        pos -= len;
      }
    }
    return [...new Set(out)];
  }

  return { ANALYSIS_VERSION, analyzeFrame, aggregateClip, sampleFrames, wbLogs, measureNoise, plateauFrac };
});
