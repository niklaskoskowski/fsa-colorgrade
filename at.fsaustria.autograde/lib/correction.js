/*
 * AutoGrade – Berechnung der Primärkorrektur aus den Messwerten.
 *
 * Ausgabe pro Clip: vier CDLs für den Standard-Node-Baum (FSA-Doku):
 *   EXP       Offset                → Belichtung (DaVinci Intermediate: 1 Blende = 0.0733)
 *   BAL       Slope pro Kanal       → Weißabgleich/Hautton. Node-Gamma = Linear → Slope = Gain-Wheel
 *   CONTRAST  Slope + Offset (+Power)→ Kontrast um Pivot; mit Power zusätzlich Tiefen/Lichter getrennt
 *   SAT       Slope (HSV, nur Kanal 2) oder CDL-Saturation → Sättigung
 * EXP, CONTRAST und SAT bekommen auf allen Kanälen denselben Wert – keine Farbverschiebung.
 * Zusätzlich im EXP-Node: 1D-LUT mit weichem Highlight-Rolloff (Ersatz für den Highlights-Regler,
 * den die API nicht erreicht), nur wenn Lichter überstrahlen.
 */
'use strict';
const CM = require('./colormath');
const { wbLogs } = require('./analyze');

const MODES = {
  konservativ: { maxExp: 1.0, deadband: 0.2, maxLift: 0.8, maxCrush: 2.0, maxRoll: 1.5, maxBoost: 0.7,
    maxWb: 0.3, satMin: 0.88, satMax: 1.25, skinMaxDeg: 10, cMin: 0.8, cMax: 1.45, maxHl: 0.5,
    darkGainMax: 8, darkGammaUi: 0.05, maxDarkExp: 3 },
  voll: { maxExp: 2.5, deadband: 0.1, maxLift: 1.5, maxCrush: 3.0, maxRoll: 2.5, maxBoost: 1.2,
    maxWb: 0.8, satMin: 0.8, satMax: 1.4, skinMaxDeg: 20, cMin: 0.7, cMax: 1.8, maxHl: 1,
    darkGainMax: 12, darkGammaUi: 0.08, maxDarkExp: 4 },
};
const DEFAULT_TARGETS = { exposureTarget: 0.42, blackTarget: 0.035, highlightTarget: 0.93 };
// Sättigung: Ziel für das 75. Perzentil der Chroma (YCbCr, Display) bunter Bildteile
const SAT = { target: 0.13, absWeight: 0.6, neonCap: 0.42, skinCap: 0.16 };

// ---------- Scope-Prüfung: gemessenes Ergebnis → EXP-Offset und CONTRAST nachführen ----------
/**
 * Eine Runde der Scope-Prüfung. state: { wheels, contrast {slope, offset, power}, sc, prev?: { sc, wheels }, r? }
 *   sc: Messung des gegradeten Stills (Display, wie die Scopes): { p02, subj }
 *   want: { mid, black } (Display)
 * Belichtung → Offset im EXP (das Belichtungswerkzeug im Log-Raum), Schwarz → CONTRAST (Kontrast um das Motiv).
 * Wie stark der Offset in Resolve wirklich wirkt (r), wird aus der vorigen Runde gelernt.
 * Liefert { wheels, contrast, r, learned, changed, note }.
 */
function scopeAdjust(state, want, mode) {
  const S = CM.STOP_DI;
  const w = { ...state.wheels }, con = { ...state.contrast };
  const outMid = diOf(state.sc.subj), outBlack = diOf(Math.max(state.sc.p02, 0.004));
  const tMid = diOf(want.mid), tBlack = diOf(want.black);
  // gelernt: beobachtete Änderung der Mitten pro angewendeter Offset-Änderung (DI)
  let r = state.r || 1, learned = false;
  if (state.prev) {
    const ap = w.offset - state.prev.wheels.offset;
    if (Math.abs(ap) > 0.01) {
      const rr = (outMid - diOf(state.prev.sc.subj)) / ap;
      if (rr > 0.1 && rr < 4) { r = rr; learned = true; }
    }
  }
  const steps = [];
  const errMid = tMid - outMid;
  if (state.space === 'linear') {
    // EXP im Linear-Node: Belichtungsfehler in Blenden → Gain × 2^Fehler (exakt wie eine Blende), kein Offset
    const errStops = stopsOf(want.mid) - stopsOf(state.sc.subj);
    const maxEv = (state.dark ? mode.maxDarkExp : mode.maxExp) + 0.5;
    // gemessene Wirkung: Blenden am Motiv pro Blende Gain (1 im Linear-Node, anders wenn der Node doch im Log ist)
    let rate = state.r || 1;
    if (state.prev && state.prev.wheels) {
      const dG = Math.log2(w.gain / state.prev.wheels.gain);
      if (Math.abs(dG) > 0.05) {
        const rr = (stopsOf(state.sc.subj) - stopsOf(state.prev.sc.subj)) / dG;
        if (rr > 0.2 && rr < 5) { rate = rr; learned = true; }
      }
    }
    r = rate;
    if (Math.abs(errStops) >= 0.2) {
      const g2 = CM.clamp(w.gain * Math.pow(2, (errStops / rate) * 0.9), Math.pow(2, -maxEv), Math.pow(2, maxEv));
      if (Math.abs(Math.log2(g2 / w.gain)) > 0.02) { steps.push(`Gain ${w.gain.toFixed(2)}→${g2.toFixed(2)} (${errStops > 0 ? '+' : '−'}${Math.abs(Math.log2(g2 / w.gain)).toFixed(2)} EV)`); w.gain = g2; }
    } else {
      // Belichtung sitzt → Schwarz per Kontrast um den festen Pivot
      const pv = Number.isFinite(state.pivot) ? state.pivot : PIVOT_DI;
      if (Math.abs(outBlack - tBlack) > 0.12 * S && outBlack < pv - 0.03 && tBlack < pv - 0.03) {
        const f = CM.clamp((pv - tBlack) / (pv - outBlack), 0.8, 1.5);
        if (Math.abs(f - 1) > 0.01 && con.slope * f <= mode.cMax * 1.3) {
          con.offset = con.offset * f + pv * (1 - f); con.slope *= f;
          steps.push(`Kontrast ×${f.toFixed(2)} um Pivot ${pv.toFixed(3)} (Schwarz ${outBlack > tBlack ? 'runter' : 'hoch'})`);
        }
      }
    }
    const changed = steps.length > 0;
    return { wheels: w, contrast: con, r, learned, gainRate: true, changed, note: changed ? `Scopes: ${steps.join(', ')}` : 'Scopes ok' };
  }
  if (state.dark) {
    // dunkle Szene: Abstand Schwarz→Mitte per Gain (wirkt ab 0), Schwarz per Offset
    let changed = false;
    if (Math.abs(errMid) >= 0.15 * S && outMid - outBlack > 0.005) {
      const f = CM.clamp((tMid - tBlack) / (outMid - outBlack), 0.6, 2.5);
      const g2 = CM.clamp(w.gain * (1 + (f - 1) * 0.9), 1, mode.darkGainMax);
      if (Math.abs(g2 - w.gain) > 1e-3) { steps.push(`Gain ${w.gain.toFixed(2)}→${g2.toFixed(2)}`); w.gain = g2; changed = true; }
      // Gain am Anschlag und noch zu dunkel → Mitten dezent per Gamma
      if (f > 1 && w.gain >= mode.darkGainMax - 1e-6 && w.gamma < mode.darkGammaUi / 4) {
        const g3 = mode.darkGammaUi / 4;
        steps.push(`Gamma ${(w.gamma * 4).toFixed(3)}→${(g3 * 4).toFixed(3)}`); w.gamma = g3; changed = true;
      }
    }
    const blackPred = outBlack * (w.gain / state.wheels.gain);
    if (Math.abs(blackPred - tBlack) > 0.004) {
      const dOffD = ((tBlack - blackPred) / r) * 0.9;
      w.offset += dOffD; steps.push(`Offset ${dOffD > 0 ? '+' : '−'}${Math.abs(dOffD * r).toFixed(3)} (Schwarz)`); changed = true;
    }
    return { wheels: w, contrast: con, r, learned: false, changed, note: changed ? `Scopes: ${steps.join(', ')}` : 'Scopes ok' };
  }
  let dOff = 0;
  if (Math.abs(errMid) >= 0.15 * S) {
    // Grenzen gelten für die echte Wirkung (r), nicht für den Modellwert
    const lo = (-0.5 * S) / r, hi = (((mode.maxDarkExp || mode.maxExp) + 0.5) * S) / r;
    dOff = CM.clamp(w.offset + (errMid / r) * 0.9, lo, hi) - w.offset;
    if (Math.abs(dOff) > 1e-4) { w.offset += dOff; steps.push(`Offset ${dOff > 0 ? '+' : '−'}${Math.abs((dOff * r) / S).toFixed(2)} EV`); }
  }
  // Schwarz nach der Offset-Änderung (wandert mit), dann per Kontrast um die Mitte auf den Schwarzpunkt
  // erst die Belichtung (und den Offset-Effekt lernen), dann in der nächsten Runde das Schwarz
  const midAfter = outMid, blackAfter = outBlack;
  if (Math.abs(dOff) <= 1e-4 && Math.abs(blackAfter - tBlack) > 0.12 * S && midAfter - blackAfter > 0.03 && midAfter > tBlack + 0.03) {
    const f = CM.clamp((midAfter - tBlack) / (midAfter - blackAfter), 0.75, 1.6);
    if (Math.abs(f - 1) > 0.01 && con.slope * f <= mode.cMax * 1.3) {
      con.offset = con.offset * f + midAfter * (1 - f);
      con.slope *= f;
      steps.push(`Kontrast ×${f.toFixed(2)} (Schwarz ${blackAfter > tBlack ? 'runter' : 'hoch'})`);
    }
  }
  const changed = steps.length > 0;
  return { wheels: w, contrast: con, r, learned, changed, note: changed ? `Scopes: ${steps.join(', ')}` : 'Scopes ok' };
}

// ---------- Highlight-Rolloff (EXP-Node, 1D-LUT in DaVinci Intermediate) ----------
/** y = k + (x−k) / (1 + s·(x−k)) über dem Knie: stetig, Steigung 1 am Knie, monoton. */
function highlightCurve(knee, amount) {
  const sk = 10 * amount;
  return (x) => (x <= knee ? x : knee + (x - knee) / (1 + sk * (x - knee)));
}
function highlightCube(knee, amount, size = 1024) {
  const f = highlightCurve(knee, amount);
  const lines = [`TITLE "AutoGrade Highlights knee ${knee.toFixed(2)} amount ${amount.toFixed(2)}"`, `LUT_1D_SIZE ${size}`, 'LUT_1D_INPUT_RANGE 0.0 1.0'];
  for (let i = 0; i < size; i++) { const v = f(i / (size - 1)).toFixed(6); lines.push(`${v} ${v} ${v}`); }
  return `${lines.join('\n')}\n`;
}
const highlightFileName = (hl) => `AutoGrade_HL_k${Math.round(hl.knee * 100)}_a${Math.round(hl.amount * 100)}.cube`;

// ---------- Prüfungen ----------
const CHECK_DEFAULTS = { cstNeonFrac: 0.15, cstColorClipFrac: 0.08, cstCastLog2: 1.0, noiseLuma: 1.5, noiseChroma: 2.0 };

/** Empfehlung Temporal NR (Motion Effects): Better, 3 Frames, Threshold eher zu niedrig. */
function nrRecommendation(noise) {
  return {
    frames: 3, moEst: 'Better',
    luma: Math.round(CM.clamp(noise.luma * 2.5, 2, 15)),
    chroma: Math.round(CM.clamp(noise.chroma * 3, 3, 20)),
  };
}

/**
 * Plausibilität eines Clips. Liefert Flags { code, level: 'problem'|'info', text }.
 * cst: Farbraum passt nicht (Neon-Sättigung, Farbclipping, extremer Farbstich) – typisch für Rec.709/8-Bit-Material
 * im Log-CST. Felix: dann erst einmal Rec.709-Gruppe.
 */
function assessClip(m, s = {}) {
  const T = { ...CHECK_DEFAULTS };
  for (const key of Object.keys(CHECK_DEFAULTS)) if (Number.isFinite(s[key])) T[key] = s[key];
  const flags = [];
  if (!m || !m.ok) return flags;
  const why = [];
  if (m.neonFrac > T.cstNeonFrac) why.push(`${Math.round(m.neonFrac * 100)} % Neon-Sättigung`);
  if (m.colorClipFrac > T.cstColorClipFrac) why.push(`${Math.round(m.colorClipFrac * 100)} % Farbclipping`);
  if (m.neonFrac > T.cstNeonFrac / 2 && m.colorClipFrac > T.cstColorClipFrac / 2 && !why.length) why.push('Sättigung und Farbclipping hoch');
  const mn = m.zones && m.zones.mid ? m.zones.mid.rgb : m.neutral;
  if (mn) {
    const [lr, lb] = wbLogs(mn);
    const cast = Math.hypot(lr, lb);
    if (cast > T.cstCastLog2) why.push(`extremer Farbstich (${cast.toFixed(1)} Blenden)`);
  }
  if (why.length) flags.push({ code: 'cst', level: 'problem', text: `CST unplausibel: ${why.join(', ')}` });
  if (m.noise && m.noise.ok && (m.noise.luma >= T.noiseLuma || m.noise.chroma >= T.noiseChroma)) {
    const r = nrRecommendation(m.noise);
    flags.push({ code: 'noise', level: 'problem', rec: r,
      text: `Rauschen (σ ${m.noise.luma.toFixed(1)} / ${m.noise.chroma.toFixed(1)}) – NR: Motion Effects, ${r.moEst}, ${r.frames} Frames, Luma ${r.luma}, Chroma ${r.chroma}` });
  }
  if (m.dynamic) flags.push({ code: 'dynamic', level: 'problem', text: `Lichtsprung ${m.expRange.toFixed(1)} EV – EXP keyframen` });
  if (m.drifting) flags.push({ code: 'drift', level: 'problem', text: `WB wandert (${m.wbDrift.toFixed(2)}) – BAL keyframen` });
  return flags;
}
const IDENTITY_CDL = { Slope: '1 1 1', Offset: '0 0 0', Power: '1 1 1', Saturation: '1' };

function normalizeGains(g) {
  const L = CM.DWG_LUMA;
  const shift = (L[0] * g[0] + L[1] * g[1] + L[2] * g[2]) / (L[0] + L[1] + L[2]);
  return g.map((v) => v - shift);
}

/** Gains (log2, DWG), die den Hautton auf die Hauttonlinie drehen. */
function skinGains(skin, maxDeg) {
  let diff = CM.SKIN_LINE_DEG - skin.angle;
  if (Math.abs(diff) < 3) return [0, 0, 0];
  diff = CM.clamp(diff, -maxDeg, maxDeg);
  const [Y] = CM.rgbToYCbCr(...skin.rgb);
  const ta = ((skin.angle + diff) * Math.PI) / 180;
  const target = CM.yCbCrToRgb(Y, skin.mag * Math.cos(ta), skin.mag * Math.sin(ta));
  if (target.some((v) => v <= 0.005)) return [0, 0, 0];
  const s = CM.display709ToDwgLinear(skin.rgb), t = CM.display709ToDwgLinear(target);
  return normalizeGains([0, 1, 2].map((c) => Math.log2(Math.max(t[c], 1e-6) / Math.max(s[c], 1e-6))));
}

const stopsOf = (d) => CM.displayToStops(CM.clamp(d, 0.004, 0.995));
const diOf = (d) => CM.diEncode(CM.displayToScene(CM.clamp(d, 0.004, 0.995)));
const dispOf = (x) => CM.sceneToDisplay(Math.max(CM.diDecode(x), 0));

/**
 * EXP-Node als Wheels (Resolve, im Timeline-Signal = DaVinci Intermediate):
 *   y = (gain · x + offset) ^ (1 / (1 + gamma))      gamma = gespeicherter Wert (Panel = ×4)
 * Gain/Gamma bekommen in Y, R, G, B denselben Wert (wie das Master-Rad) – Lift bleibt neutral.
 */
const expMapDI = (x, e) => Math.pow(Math.max(x * e.gain + e.offset, 0), 1 / (1 + e.gamma));
/**
 * EXP-Node im Gamma „Linear“ (Blueprint: Belichtung = Gain wie eine Blende, +1 Blende = ×2, kein Offset):
 * DI → szenenlinear → × Gain (→ Gamma) → DI.
 */
const expMapLinear = (x, e) => {
  let L = Math.max(CM.diDecode(x), 0) * e.gain;
  if (e.gamma && L > 0) L = Math.pow(L, 1 / (1 + e.gamma));
  return CM.diEncode(L + (e.offset || 0));
};
const expMap = (x, e) => (e.space === 'linear' ? expMapLinear(x, e) : expMapDI(x, e));
const PIVOT_DI = 0.336; // 18 % Grau in DaVinci Intermediate

/**
 * Reihenfolge des Coloristen für ganz dunkle Szenen – statt die Schatten (Lift) hochzuziehen:
 * 1 Offset (Schwarz exakt auf den Schwarzpunkt), 2 Gain (trägt die Mitten), 3 Highlights (was der Gain ins
 * Clipping schiebt, nur große helle Flächen), 4 Gain nachziehen, 5 Gamma (Mitten dezent).
 * Warum Gain: in DaVinci Intermediate liegen sehr dunkle Werte im linearen Fuß der Kurve – ein Offset hebt dort
 * das Schwarz relativ viel stärker als die Mitten (milchig). Gain skaliert ab 0 und lässt das Schwarz unten.
 * xb, xm, xhi: DI von Schwarz, Motiv, Motiv-Lichtern; need: Blenden fürs Motiv (inkl. Stärke).
 */
function darkSceneExp(xb, xm, xhi, need, T, mode, k, hotOf) {
  const S = CM.STOP_DI;
  const tb = diOf(T.blackTarget), tm = xm + need * S;
  // 1 + 2: Schwarz → Schwarzpunkt (Offset), Motiv → +need (Gain)
  let gain = CM.clamp((tm - tb) / Math.max(xm - xb, 0.01), 1, mode.darkGainMax);
  let offset = tb - gain * xb;
  // 3: Highlights auf das, was der Gain hochschiebt (Motiv-Lichter, z. B. Leinwand – keine Lichtpunkte)
  const hot = hotOf(dispOf(xhi * gain + offset));
  // 4: Gain nachziehen, Schwarz bleibt (Offset gleicht aus)
  if (hot > 0) { const g2 = Math.min(gain * (1 + 0.06 * hot), mode.darkGainMax); offset -= (g2 - gain) * xb; gain = g2; }
  // 5: Gamma dezent
  const gamma = CM.clamp(0.004 * need, 0, mode.darkGammaUi / 4) * Math.min(1, k / 0.8);
  return { gain, offset, gamma, hot };
}
const shifted = (d, ev) => CM.sceneToDisplay(CM.displayToScene(CM.clamp(d, 0.004, 0.995)) * Math.pow(2, ev));

/**
 * Kontrast-CDL: bildet (xs→ys, xm→xm, xh→yh) ab.
 * strict: nur Kontrast + Pivot (Slope/Offset). Sonst zusätzlich Power → Tiefen und Lichter getrennt.
 */
function fitContrast(xs, xm, xh, ys, yh, strict, lim, pivot) {
  // Slope (und optional Power) so wählen, dass Tiefen- und Lichter-Ziel möglichst gut getroffen werden,
  // ohne dass die Tiefen hart auf Schwarz abreißen. pivot gesetzt (Blueprint: 0.336 = 18 % Grau): fester Pivot,
  // die gesetzte Belichtung bleibt geschützt; sonst Pivot = Motiv.
  const pv = Number.isFinite(pivot) ? pivot : xm;
  const powers = strict ? [1] : [0.8, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2, 1.25];
  let best = null;
  for (const p of powers) {
    const M = Math.pow(pv, 1 / p);
    for (let i = 0; i <= 100; i++) {
      const sl = lim.cMin * 0.8 + ((lim.cMax * 1.2 - lim.cMin * 0.8) * i) / 100;
      const o = M - sl * pv;
      if (sl * xs * 0.75 + o <= 0) continue; // Schwarz-Abriss zu nah an den Bildtiefen
      const f = (x) => Math.pow(Math.max(sl * x + o, 0), p);
      const err = 2 * (f(xs) - ys) ** 2 + (f(xh) - yh) ** 2 + (f(xm) - xm) ** 2 + 0.002 * (p - 1) ** 2;
      if (!best || err < best.err) best = { slope: sl, offset: o, power: p, pivot: pv, err };
    }
  }
  if (!best) return { slope: 1, offset: 0, power: 1, pivot: pv };
  delete best.err;
  return best;
}

/** Wendet eine Korrektur auf einen DI-Wert (DWG) an – für Tests, Vorschau und Simulation. */
function applyToDI(rgb, c) {
  const e = { space: c.num.expSpace || 'di', gain: c.num.expGain ?? 1, offset: c.num.expOffset, gamma: c.num.expGamma ?? 0 };
  let v = rgb.map((x) => expMap(x, e));
  v = v.map((x, i) => CM.diEncode(Math.max(CM.diDecode(x), 0) * c.num.balGain[i]));
  v = v.map((x) => Math.pow(Math.max(x * c.num.slope + c.num.offset, 0), c.num.power));
  const mx = Math.max(...v);
  return v.map((x) => mx - (mx - x) * c.num.sat);
}

/**
 * @param {Array<{id:string, camera:string, m:object}>} clips  m = aggregateClip()
 * @param {object} s Einstellungen
 */
function computeCorrections(clips, s) {
  const mode = MODES[s.mode] || MODES.konservativ;
  const k = CM.clamp(s.strength ?? 0.8, 0, 1);
  const T = { ...DEFAULT_TARGETS };
  for (const key of Object.keys(DEFAULT_TARGETS)) if (Number.isFinite(s[key])) T[key] = s[key];
  const usable = clips.filter((c) => c.m && c.m.ok);

  // WB-Ziel: Median der Mitten aller Clips ohne wandernden Weißabgleich (Kameraabgleich)
  const midNeutral = (m) => (m.zones && m.zones.mid ? m.zones.mid.rgb : m.neutral);
  const stable = usable.filter((c) => midNeutral(c.m) && !c.m.drifting);
  let target = [0, 0];
  if (s.wbMode === 'match' && stable.length) {
    const logs = stable.map((c) => wbLogs(midNeutral(c.m)));
    const blend = CM.clamp(s.wbNeutralBlend ?? 0.35, 0, 1);
    target = [CM.lerp(CM.median(logs.map((l) => l[0])), 0, blend), CM.lerp(CM.median(logs.map((l) => l[1])), 0, blend)];
  }

  const satOf = (m) => (Number.isFinite(m.chP75) ? m.chP75 : m.sat);
  const satByCam = new Map();
  for (const c of usable) {
    if (!Number.isFinite(satOf(c.m)) || c.m.drifting) continue;
    if (!satByCam.has(c.camera)) satByCam.set(c.camera, []);
    satByCam.get(c.camera).push(satOf(c.m));
  }
  const camSat = new Map([...satByCam].map(([key, v]) => [key, CM.median(v)]));
  const satTarget = CM.median([...camSat.values()]);

  const out = new Map();
  for (const c of usable) {
    const m = c.m, notes = [];
    const subj = m.subj != null ? m.subj : m.lum;
    const p02 = m.p02 != null ? m.p02 : (m.p01 ?? 0.03);
    const p98 = m.p98 != null ? m.p98 : (m.p99 ?? 0.9);
    const clipped = (m.clipFrac || 0) > 0.01 || p98 >= 0.985;

    // EXP – Motivbelichtung (ohne Himmel/Spitzlichter)
    const dmRaw = stopsOf(T.exposureTarget) - stopsOf(subj);
    let dm = dmRaw;
    if (Math.abs(dm) <= mode.deadband) dm = 0; else dm -= Math.sign(dm) * mode.deadband * 0.5;
    dm = CM.clamp(dm, -mode.maxExp, mode.maxExp);

    // Zielwerte für Schwarz- und Weißpunkt
    const shS = shifted(p02, dm);
    let tS = shS;
    // Schwarz über dem Schwarzpunkt (+1.5 %) → zurück auf den Schwarzpunkt; darunter bleibt die natürliche Tiefe
    if (shS > T.blackTarget + 0.015) { tS = T.blackTarget + 0.005; notes.push('Schwarz auf den Schwarzpunkt'); }
    else if (shS < 0.015) { tS = 0.025; notes.push('abgesoffene Tiefen angehoben'); }
    const ds = CM.clamp(stopsOf(tS) - stopsOf(p02), dm - mode.maxCrush, dm + mode.maxLift);
    const shH = shifted(p98, dm);
    let tH = shH;
    if (clipped && shH > 0.95) { tH = 0.96; notes.push('Lichter abgerollt'); }
    else if (shH > T.highlightTarget + 0.02) { tH = T.highlightTarget; notes.push('Lichter zurückgeholt'); }
    else if (shH < 0.78 && !clipped) { tH = 0.86; notes.push('Lichter angehoben'); }
    const dh = CM.clamp(stopsOf(tH) - stopsOf(p98), dm - mode.maxRoll, dm + mode.maxBoost);

    // CONTRAST – Anker nach der Belichtung (DI)
    const S = CM.STOP_DI;
    const x0 = [diOf(p02), diOf(subj), diOf(p98)];
    let xs = x0[0] + dm * k * S, xm = x0[1] + dm * k * S, xh = x0[2] + dm * k * S;
    xm = CM.clamp(xm, xs + 0.04, 0.95); xh = Math.max(xh, xm + 0.04);
    const ys = CM.clamp(x0[0] + ds * k * S, 0.02, xm - 0.02);
    const yh = CM.clamp(x0[2] + dh * k * S, xm + 0.02, 0.98);
    // Highlights: wie heiß ist die Spitze nach der Belichtung? (0…1, für den Highlights-Regler)
    const p99 = m.p99 != null ? m.p99 : p98;
    const clipF = m.clipFrac || 0;
    // Ausgefressene Fläche zählt erst ab 2 % des Bildes – einzelne Lichtquellen (Lampen, LEDs, Beamer) nicht
    const hotOf = (d99) => { let h = CM.clamp((d99 - 0.86) / 0.10, 0, 1); if (clipF > 0.02) h = Math.max(h, 0.85); return h; };

    // EXP-Node: Gamma „Linear“ (Blueprint, Standard) → Belichtung nur über Gain = 2^Blenden; „di“ → alter Weg
    const space = s.expNodeSpace === 'di' ? 'di' : 'linear';
    const pivot = s.contrastPivotFixed === false ? undefined : (Number.isFinite(s.contrastPivot) ? s.contrastPivot : PIVOT_DI);
    const subjHi = Number.isFinite(m.subjHi) ? m.subjHi : p98;
    // Nacht/Low-Key: Motiv wirklich dunkel (< 15 %), nicht nur „etwas unterbelichtet“ (das macht der normale Weg)
    const dark = s.darkSceneWheels !== false && dmRaw >= 1.0 && subjHi < 0.8 && subj < 0.15;
    // Geclippte Fläche > 5 % („pinned“, flaches Plateau): Highlights nur mäßig, sonst graue Flächen statt Zeichnung
    // gemessen als Plateau am szenenbezogenen Bild (Sensor-Clipping); ältere Messungen ohne Plateau: Display-Clipping
    const pinned = (Number.isFinite(m.plateauFrac) ? m.plateauFrac : clipF) > 0.05;
    let exp = space === 'linear' ? { space, gain: Math.pow(2, dm * k), offset: 0, gamma: 0 } : { space, gain: 1, offset: dm * k * S, gamma: 0 };
    let sh99 = shifted(p99, dm * k), con, nightMid = null;
    if (dark && space === 'linear') {
      // Nacht / Low-Key: im unteren Drittel lassen, nicht auf Tageslicht strecken; bei Rauschen deckeln
      nightMid = Math.min(T.exposureTarget, Number.isFinite(s.nightTarget) ? s.nightTarget : 0.24);
      let need = CM.clamp(stopsOf(nightMid) - stopsOf(subj), 0, mode.maxDarkExp) * k;
      const noisy = m.noise && m.noise.ok && Number.isFinite(m.noise.luma) && m.noise.luma >= (s.noiseLuma ?? 1.5);
      if (noisy && need > 1.5) { need = 1.5; notes.push('Belichtung am Rauschboden gedeckelt (1.5 EV)'); }
      exp = { space, gain: Math.pow(2, need), offset: 0, gamma: 0 };
      sh99 = shifted(subjHi, need); // Highlights nur aus großen hellen Motivflächen, nicht aus Lichtpunkten
      const as = expMap(x0[0], exp), am = expMap(x0[1], exp), ah = Math.max(expMap(diOf(subjHi), exp), am + 0.04);
      const ysN = CM.clamp(diOf(T.blackTarget), 0.01, am - 0.03);
      const yhN = CM.clamp(Math.min(ah, diOf(T.highlightTarget)), am + 0.02, 0.98);
      con = fitContrast(Math.min(as, am - 0.04), am, ah, ysN, yhN, s.contrastMode !== 'fit', mode, pivot);
      notes.push(`Nachtszene: +${need.toFixed(1)} EV über Gain ${exp.gain.toFixed(2)} (unteres Drittel, Ziel ${Math.round(nightMid * 100)} %), Schwarz über CONTRAST – kein Offset, kein Lift`);
    } else if (dark) {
      const need = CM.clamp(dmRaw - mode.deadband * 0.5, 0, mode.maxDarkExp) * k;
      const d = darkSceneExp(x0[0], x0[1], diOf(subjHi), need, T, mode, k, hotOf);
      exp = { space, gain: d.gain, offset: d.offset, gamma: d.gamma };
      // Highlights-Regler aus den Motiv-Lichtern nach dem Gain (große helle Flächen wie eine Leinwand), nicht aus Lichtpunkten
      sh99 = dispOf(diOf(subjHi) * d.gain + d.offset);
      con = { slope: 1, offset: 0, power: 1, pivot: expMap(x0[1], exp) };
      notes.push(`Dunkle Szene: +${need.toFixed(1)} EV – Offset ${(exp.offset / S).toFixed(2)} EV (Schwarz), Gain ${exp.gain.toFixed(2)}, Gamma ${(exp.gamma * 4).toFixed(3)} – Lift unverändert`);
    } else if (exp.space === 'linear') {
      // Anker nach dem EXP-Gain im Linear-Node (exakt, nicht als Offset im Log genähert – im Schatten ein großer Unterschied)
      const ax = expMap(x0[0], exp);
      const am = CM.clamp(expMap(x0[1], exp), ax + 0.04, 0.95);
      const ah = Math.max(expMap(x0[2], exp), am + 0.04);
      const ysL = CM.clamp(CM.lerp(ax, diOf(tS), k), 0.01, am - 0.02);
      const yhL = CM.clamp(CM.lerp(ah, diOf(tH), k), am + 0.02, 0.98);
      con = fitContrast(ax, am, ah, ysL, yhL, s.contrastMode !== 'fit', mode, pivot);
    } else {
      con = fitContrast(xs, xm, xh, ys, yh, s.contrastMode !== 'fit', mode, pivot);
    }
    // Highlights auf das Bild NACH dem Kontrast rechnen: der CONTRAST-Node schiebt die Spitzen wieder hoch,
    // was der Highlights-Regler im EXP vorher schon zurückholen muss (Nacht: Motiv-Lichter statt Lichtpunkte)
    const conMap = (x) => Math.pow(Math.max(x * con.slope + con.offset, 0), con.power);
    sh99 = dispOf(conMap(expMap(dark ? diOf(subjHi) : diOf(p99), exp)));

    // BAL – Weißabgleich + Hautton (linear)
    let g = [0, 0, 0];
    const mn = midNeutral(m);
    if (mn) {
      const [lr, lb] = wbLogs(mn);
      g = normalizeGains([target[0] - lr, 0, target[1] - lb]);
      if (m.grayWorld && !(m.zones && m.zones.mid)) { g = g.map((v) => v * 0.5); notes.push('wenig Neutralflächen – WB vorsichtig'); }
    }
    if (m.skin && s.skinWeight > 0) {
      const sg = skinGains(m.skin, mode.skinMaxDeg);
      const conf = CM.clamp(m.skin.count / 400, 0, 1) * s.skinWeight;
      g = g.map((v, i) => CM.lerp(v, sg[i], conf));
      if (Math.abs(CM.SKIN_LINE_DEG - m.skin.angle) >= 3) notes.push(`Hautton ${m.skin.angle.toFixed(0)}° → 123°`);
    }
    g = g.map((v) => CM.clamp(v, -mode.maxWb, mode.maxWb) * k);

    // SAT – absolutes Ziel (bunte Bildteile) + Kameraabgleich. Kontrast-Slope hebt die Chroma bereits mit an.
    let sat = 1;
    const ch = satOf(m);
    const satT = Number.isFinite(s.satTarget) ? s.satTarget : SAT.target;
    if (Number.isFinite(ch) && ch > 0.01) {
      const effSlope = con.slope * exp.gain; // dunkle Szene: der Gain im EXP hebt die Chroma mit an
      const pred = ch * effSlope;
      let gAbs = Math.pow(CM.clamp(satT / pred, mode.satMin, mode.satMax), SAT.absWeight);
      if (m.grayWorld) gAbs = Math.min(gAbs, 1.05); // kaum Neutralflächen: oft ohnehin bunt/unsicher
      let gCam = 1;
      if (s.satMatch && camSat.has(c.camera) && Number.isFinite(satTarget) && camSat.get(c.camera) > 0.005) {
        gCam = Math.pow(CM.clamp(satTarget / camSat.get(c.camera), 0.9, 1.1), 0.5);
      }
      sat = gAbs * gCam;
      // Grenzen: keine Neonfarben, Haut nicht übersättigen
      if (Number.isFinite(m.chP95) && m.chP95 * effSlope * sat > SAT.neonCap) { sat = Math.max(SAT.neonCap / (m.chP95 * effSlope), mode.satMin); notes.push('Sättigung begrenzt (Neon)'); }
      if (m.skin && m.skin.mag * effSlope * sat > SAT.skinCap) { sat = Math.max(Math.min(sat, SAT.skinCap / (m.skin.mag * effSlope)), mode.satMin); notes.push('Sättigung begrenzt (Haut)'); }
      sat = CM.clamp(1 + (CM.clamp(sat, mode.satMin, mode.satMax) - 1) * k, mode.satMin, mode.satMax);
      if (sat > 1.03) notes.push(`Sättigung +${Math.round((sat - 1) * 100)} %`);
      else if (sat < 0.97) notes.push(`Sättigung −${Math.round((1 - sat) * 100)} %`);
    }

    // EXP-Highlights: weicher Rolloff, wenn die Lichter nach der Belichtung überstrahlen
    let hl = null;
    if (s.highlightRolloff !== false) {
      // Ersatz-LUT (unsichtbar für den Coloristen → vorsichtig, in Vierteln für wiederverwendbare Dateien)
      let a = CM.clamp((sh99 - 0.94) / 0.05, 0, 1);
      if (clipF > 0.003) a = Math.max(a, 0.25);
      if (clipF > 0.12) a = Math.min(a, 0.75); // große ausgefressene Flächen nicht grau ziehen
      a = Math.round(CM.clamp(a * mode.maxHl * k, 0, 1) * 4) / 4;
      // Highlights-Regler (sichtbar, von Hand änderbar → kräftiger). Felix: heißes Außenbild ≈ −50.
      const hot = hotOf(sh99);
      const hMax = (Number.isFinite(s.highlightsMax) ? s.highlightsMax : 70) * (s.mode === 'voll' ? 1.25 : 1);
      let slider = -Math.min(100, Math.round((hot * hMax * k) / 5) * 5);
      if (pinned && slider < -35) { slider = -35; notes.push('große geclippte Fläche – Highlights nur mäßig'); }
      if (a > 0 || slider < 0) {
        const knee = Math.round(CM.clamp(diOf(subj) + 0.17, 0.45, 0.6) * 50) / 50;
        hl = { knee, amount: a, slider };
        notes.push(`Highlights ${slider}${a > 0 ? ` (Ersatz-LUT −${Math.round(a * 100)} %)` : ''}`);
      }
    }

    const f = (v) => (Math.abs(v) < 5e-7 ? 0 : v).toFixed(6);
    const tri = (v) => `${f(v)} ${f(v)} ${f(v)}`;
    const num = {
      expSpace: space, expOffset: exp.offset, expGain: exp.gain, expGamma: exp.gamma,
      balGain: g.map((v) => Math.pow(2, v)), slope: con.slope, offset: con.offset, power: con.power, sat,
    };
    const expPow = 1 / (1 + exp.gamma);
    out.set(c.id, {
      exposureStops: +((expMap(x0[1], exp) - x0[1]) / S).toFixed(3),
      dark,
      // Ziel für die Scope-Prüfung (Display): Motiv mit Stärke k Richtung Ziel, Schwarz auf den Schwarzpunkt
      // Ziel der Scope-Prüfung = geplantes Ergebnis (EXP + CONTRAST nach Modell, inkl. Stärke und Grenzen) –
      // die Prüfung korrigiert nur, wo Resolve anders reagiert als das Modell, nicht die Absicht
      scopeWant: {
        mid: +dispOf(Math.pow(Math.max(con.slope * expMap(x0[1], exp) + con.offset, 0), con.power)).toFixed(4),
        black: +dispOf(Math.pow(Math.max(con.slope * expMap(x0[0], exp) + con.offset, 0), con.power)).toFixed(4),
      },
      expSpace: space, pivot: con.pivot,
      // EXP als Wheels: Offset (DI-Signal), Gain und Gamma (gespeichert) – alle Kanäle gleich
      expWheels: { offset: +exp.offset.toFixed(6), gain: +exp.gain.toFixed(5), gamma: +exp.gamma.toFixed(5) },
      shadowStops: +(ds * k).toFixed(3), highlightStops: +(dh * k).toFixed(3),
      contrast: +con.slope.toFixed(3), pivot: +con.pivot.toFixed(3), power: +con.power.toFixed(3),
      wbGains: g.map((v) => +v.toFixed(4)),
      saturation: +sat.toFixed(4),
      highlights: hl,
      notes, num,
      cdl: {
        exp: { ...IDENTITY_CDL, Slope: tri(exp.gain), Offset: tri(exp.offset), Power: tri(expPow) },
        bal: { ...IDENTITY_CDL, Slope: num.balGain.map(f).join(' ') },
        contrast: { Slope: tri(con.slope), Offset: tri(con.offset), Power: tri(con.power), Saturation: '1' },
        // Kompaktmodus (kein Node-Baum): alles in einem Node. Balance als Log-Offset (= Gain in linear).
        // Kompaktmodus: ein Node im Timeline-Raum (DI) → Belichtung dort als Offset-Äquivalent
        compact: space === 'linear' ? {
          Slope: tri(con.slope),
          Offset: g.map((v) => f(con.slope * (Math.log2(exp.gain) * S + v * S) + con.offset)).join(' '),
          Power: tri(con.power), Saturation: f(sat),
        } : {
          Slope: tri(con.slope * exp.gain),
          Offset: g.map((v) => f(con.slope * (exp.offset + v * S) + con.offset)).join(' '),
          Power: tri(con.power * expPow), Saturation: f(sat),
        },
        sat: s.satMethod === 'cdl' ? { ...IDENTITY_CDL, Saturation: f(sat) } : { ...IDENTITY_CDL, Slope: tri(sat) },
      },
    });
  }
  return out;
}

module.exports = {
  MODES, DEFAULT_TARGETS, IDENTITY_CDL, CHECK_DEFAULTS, computeCorrections, skinGains, normalizeGains, fitContrast, applyToDI,
  assessClip, nrRecommendation, highlightCurve, highlightCube, highlightFileName, expMap, darkSceneExp, scopeAdjust, PIVOT_DI,
};
