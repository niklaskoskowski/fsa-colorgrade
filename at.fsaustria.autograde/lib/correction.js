/*
 * AutoGrade – Berechnung der Primärkorrektur aus den Messwerten.
 *
 * Ausgabe pro Clip: vier CDLs für den Standard-Node-Baum (FSA-Doku):
 *   EXP       Offset                → Belichtung (DaVinci Intermediate: 1 Blende = 0.0733)
 *   BAL       Slope pro Kanal       → Weißabgleich/Hautton. Node-Gamma = Linear → Slope = Gain-Wheel
 *   CONTRAST  Slope + Offset (+Power)→ Kontrast um Pivot; mit Power zusätzlich Tiefen/Lichter getrennt
 *   SAT       Slope (HSV, nur Kanal 2) oder CDL-Saturation → Sättigung
 * EXP, CONTRAST und SAT bekommen auf allen Kanälen denselben Wert – keine Farbverschiebung.
 */
'use strict';
const CM = require('./colormath');
const { wbLogs } = require('./analyze');

const MODES = {
  konservativ: { maxExp: 1.0, deadband: 0.2, maxLift: 0.8, maxCrush: 2.0, maxRoll: 1.5, maxBoost: 0.7,
    maxWb: 0.3, satMin: 0.92, satMax: 1.08, skinMaxDeg: 10, cMin: 0.8, cMax: 1.45 },
  voll: { maxExp: 2.5, deadband: 0.1, maxLift: 1.5, maxCrush: 3.0, maxRoll: 2.5, maxBoost: 1.2,
    maxWb: 0.8, satMin: 0.85, satMax: 1.15, skinMaxDeg: 20, cMin: 0.7, cMax: 1.8 },
};
const DEFAULT_TARGETS = { exposureTarget: 0.42, blackTarget: 0.035, highlightTarget: 0.93 };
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
const shifted = (d, ev) => CM.sceneToDisplay(CM.displayToScene(CM.clamp(d, 0.004, 0.995)) * Math.pow(2, ev));

/**
 * Kontrast-CDL: bildet (xs→ys, xm→xm, xh→yh) ab.
 * strict: nur Kontrast + Pivot (Slope/Offset). Sonst zusätzlich Power → Tiefen und Lichter getrennt.
 */
function fitContrast(xs, xm, xh, ys, yh, strict, lim) {
  // Mitte bleibt exakt; Slope (und optional Power) so wählen, dass Tiefen- und Lichter-Ziel
  // möglichst gut getroffen werden, ohne dass die Tiefen hart auf Schwarz abreißen.
  const powers = strict ? [1] : [0.8, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2, 1.25];
  let best = null;
  for (const p of powers) {
    const M = Math.pow(xm, 1 / p);
    for (let i = 0; i <= 100; i++) {
      const sl = lim.cMin * 0.8 + ((lim.cMax * 1.2 - lim.cMin * 0.8) * i) / 100;
      const o = M - sl * xm;
      if (sl * xs * 0.75 + o <= 0) continue; // Schwarz-Abriss zu nah an den Bildtiefen
      const fs = Math.pow(Math.max(sl * xs + o, 0), p), fh = Math.pow(Math.max(sl * xh + o, 0), p);
      const err = 2 * (fs - ys) ** 2 + (fh - yh) ** 2 + 0.002 * (p - 1) ** 2;
      if (!best || err < best.err) best = { slope: sl, offset: o, power: p, pivot: xm, err };
    }
  }
  if (!best) return { slope: 1, offset: 0, power: 1, pivot: xm };
  delete best.err;
  return best;
}

/** Wendet eine Korrektur auf einen DI-Wert (DWG) an – für Tests, Vorschau und Simulation. */
function applyToDI(rgb, c) {
  let v = rgb.map((x) => x + c.num.expOffset);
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

  const satByCam = new Map();
  for (const c of usable) {
    if (!Number.isFinite(c.m.sat) || c.m.drifting) continue;
    if (!satByCam.has(c.camera)) satByCam.set(c.camera, []);
    satByCam.get(c.camera).push(c.m.sat);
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
    let dm = stopsOf(T.exposureTarget) - stopsOf(subj);
    if (Math.abs(dm) <= mode.deadband) dm = 0; else dm -= Math.sign(dm) * mode.deadband * 0.5;
    dm = CM.clamp(dm, -mode.maxExp, mode.maxExp);

    // Zielwerte für Schwarz- und Weißpunkt
    const shS = shifted(p02, dm);
    let tS = shS;
    if (shS > 0.075) { tS = Math.max(0.05, T.blackTarget + 0.015); notes.push('flaches Bild – Tiefen abgesenkt'); }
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
    const con = fitContrast(xs, xm, xh, ys, yh, s.contrastMode === 'pivot', mode);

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

    // SAT – Kameraabgleich
    let sat = 1;
    if (s.satMatch && camSat.has(c.camera) && Number.isFinite(satTarget) && camSat.get(c.camera) > 0.005) {
      sat = 1 + (CM.clamp(satTarget / camSat.get(c.camera), mode.satMin, mode.satMax) - 1) * k;
    }

    const f = (v) => (Math.abs(v) < 5e-7 ? 0 : v).toFixed(6);
    const tri = (v) => `${f(v)} ${f(v)} ${f(v)}`;
    const num = { expOffset: dm * k * S, balGain: g.map((v) => Math.pow(2, v)), slope: con.slope, offset: con.offset, power: con.power, sat };
    out.set(c.id, {
      exposureStops: +(dm * k).toFixed(3),
      shadowStops: +(ds * k).toFixed(3), highlightStops: +(dh * k).toFixed(3),
      contrast: +con.slope.toFixed(3), pivot: +con.pivot.toFixed(3), power: +con.power.toFixed(3),
      wbGains: g.map((v) => +v.toFixed(4)),
      saturation: +sat.toFixed(4),
      notes, num,
      cdl: {
        exp: { ...IDENTITY_CDL, Offset: tri(num.expOffset) },
        bal: { ...IDENTITY_CDL, Slope: num.balGain.map(f).join(' ') },
        contrast: { Slope: tri(con.slope), Offset: tri(con.offset), Power: tri(con.power), Saturation: '1' },
        // Kompaktmodus (kein Node-Baum): alles in einem Node. Balance als Log-Offset (= Gain in linear).
        compact: {
          Slope: tri(con.slope),
          Offset: g.map((v) => f(con.slope * (num.expOffset + v * S) + con.offset)).join(' '),
          Power: tri(con.power), Saturation: f(sat),
        },
        sat: s.satMethod === 'cdl' ? { ...IDENTITY_CDL, Saturation: f(sat) } : { ...IDENTITY_CDL, Slope: tri(sat) },
      },
    });
  }
  return out;
}

module.exports = { MODES, DEFAULT_TARGETS, IDENTITY_CDL, computeCorrections, skinGains, normalizeGains, fitContrast, applyToDI };
