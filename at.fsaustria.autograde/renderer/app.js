/*
 * AutoGrade – Panel (Renderer)
 */
const { Analyze, Looks } = window;
const api = (ch, ...a) => window.ag.invoke(ch, ...a);
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const STATUS = {
  ok: 'OK', check: 'Prüfen', dynamic: 'Lichtsprung', drift: 'WB-Drift', unknown: 'Kamera?', nogroup: 'Gruppe fehlt', notemplate: 'Kein Template',
  pending: 'Offen', locked: 'Gesperrt', error: 'Fehler',
};
const FILTERS = ['all', 'problems', 'pending', 'ok', 'check', 'dynamic', 'drift', 'unknown', 'nogroup', 'notemplate', 'locked', 'error'];
const FLAG_LABEL = {
  cst: 'CST unplausibel', cstFallback: 'Rec.709-Fallback', eightBit: '8 Bit', noise: 'Rauschen',
  dynamic: 'Lichtsprung', drift: 'WB-Drift', highlights: 'Highlights', nrApplied: 'NR gesetzt',
};
const OUTPUT_LABEL = { rec709_24: 'Rec.709 · Gamma 2.4', rec709_22: 'Rec.709 · Gamma 2.2', p3dci: 'DCI-P3 · Gamma 2.6' };
const PROBLEM_STATUS = ['check', 'dynamic', 'drift', 'unknown', 'nogroup', 'error'];
const isProblem = (it) => PROBLEM_STATUS.includes(it.status) || (it.flags || []).some((f) => f.level === 'problem');

const app = {
  data: null,
  settings: null,
  filter: 'all',
  selected: null,
  busy: false,
  faceDetector: undefined,
  look: { preset: 'summer_track', intensity: 75 },
  previewId: null,
};

// ---------------- Hilfen ----------------

function log(msg) {
  const el = $('#logOut');
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  el.textContent = `${line}\n${el.textContent}`.slice(0, 20000);
}

let toastTimer;
function toast(msg, err = false) {
  let el = $('.toast');
  if (!el) { el = document.createElement('div'); el.className = 'toast'; document.body.appendChild(el); }
  el.classList.toggle('err', err);
  el.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), err ? 9000 : 4500);
  log(msg);
}

function setBusy(b, text) {
  app.busy = b;
  $('#progress').hidden = !b;
  if (text) $('#progText').textContent = text;
  if (!b) $('#progBar').style.width = '0';
  $$('button').forEach((x) => {
    if (x.id === 'btnCancel' || x.closest('.tabs') || x.closest('.pv-strip')) return;
    x.disabled = b;
  });
}

function setProgress(done, total, text) {
  if (text) $('#progText').textContent = text;
  if (total) $('#progBar').style.width = `${Math.min(100, (done / total) * 100)}%`;
}

async function task(label, fn) {
  if (app.busy) return;
  setBusy(true, label);
  try {
    return await fn();
  } catch (e) {
    toast(e.message || String(e), true);
  } finally {
    setBusy(false);
  }
}

const fmtEv = (v) => `<b>${v > 0 ? '+' : ''}${(v ?? 0).toFixed(2)}</b>`;
function tintDot(g) {
  if (!g) return '';
  // log2-Gains → Vorschaufarbe der Farbverschiebung
  const k = 2.2;
  const col = g.map((v) => Math.round(128 * Math.pow(2, v * k))).map((v) => Math.max(0, Math.min(255, v)));
  return `<i class="tint" style="background:rgb(${col.join(',')})" title="R ${g[0]} / G ${g[1]} / B ${g[2]}"></i>`;
}
const fmtStops = (v) => (v == null ? '–' : `${v > 0 ? '+' : ''}${v.toFixed(2)} EV`);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------------- Daten ----------------

async function rescan() {
  const d = await api('scan');
  setData(d);
  return d;
}

function setData(d) {
  app.data = d;
  $('#ctx').textContent = `${d.project} · ${d.timeline} · ${d.items.length} Clips · ${d.fps} fps · ${d.pipeline === 'groups' ? 'Color Groups' : 'RCM'}`;
  const w = $('#warnings');
  w.hidden = !d.warnings.length;
  w.innerHTML = d.warnings.map((x) => `<div>⚠ ${esc(x)}</div>`).join('');
  $('#tplStatus').textContent = d.templatePath ? `Vorlage: ${d.templatePath.split('/').pop()}` : 'Keine Vorlage – unberührte Clips werden im Kompaktmodus korrigiert (eine CDL in Node 1).';
  $('#nrTplStatus').textContent = d.nrTemplatePath ? `NR-Vorlage: ${d.nrTemplatePath.split('/').pop()}` : 'Keine NR-Vorlage – verrauschte Clips bekommen nur Marker mit Empfehlung.';
  renderGuide(d);
  renderList();
  renderPreviewStrip();
}

// ---------------- Geführter Ablauf ----------------

function renderGuide(d) {
  const items = d.items || [];
  const groupsMode = d.pipeline === 'groups';
  const absent = groupsMode ? (d.absentGroups || []) : [];
  const setupDone = !absent.length && !(d.missingGroups || []).length;
  const pending = items.filter((x) => x.status === 'pending' || x.status === 'notemplate').length;
  const analyzed = items.filter((x) => x.m && x.m.ok).length;
  const problems = items.filter(isProblem);
  const analyzeDone = items.length > 0 && pending === 0 && analyzed > 0;

  $('#state1').innerHTML = !groupsMode
    ? 'Pipeline RCM – keine Color Groups nötig. Projektwerte unter <b>Diagnose</b> prüfen.'
    : setupDone
      ? `✓ Alle Color Groups vorhanden. Node-Baum: <b>${d.templatePath ? esc(d.templatePath.split('/').pop()) : 'keiner – Kompaktmodus'}</b>. Ausgabe: <b>${esc(OUTPUT_LABEL[app.settings?.outputTransform] || 'Rec.709 · Gamma 2.4')}</b>.`
      : `<b>${absent.length || (d.missingGroups || []).length} Color Groups fehlen</b> (${esc([...new Set([...(d.missingGroups || []), ...absent])].slice(0, 6).join(', '))}${absent.length > 6 ? ' …' : ''}).`;
  $('#state2').innerHTML = !items.length ? 'Keine Clips in der Timeline.'
    : pending ? `<b>${pending} Clips offen</b> · ${analyzed} schon gemessen.` : `✓ Alle ${analyzed} Clips gemessen und korrigiert.`;
  const byFlag = {};
  for (const it of problems) {
    const codes = (it.flags || []).filter((f) => f.level === 'problem').map((f) => f.code);
    if (!codes.length) codes.push(it.status);
    for (const c of new Set(codes)) byFlag[c] = (byFlag[c] || 0) + 1;
  }
  $('#state3').innerHTML = !analyzed ? '<span class="muted">Erst nach der Analyse.</span>'
    : problems.length ? `<div class="probs">${Object.entries(byFlag).map(([c, n]) =>
      `<span class="prob"><i class="${FLAG_LABEL[c] ? `f-${c}` : `s-${c}`}"></i>${n}× ${esc(FLAG_LABEL[c] || STATUS[c] || c)}</span>`).join('')}</div>`
      : '✓ Keine Auffälligkeiten.';
  $('#btnShowProblems').disabled = !problems.length || app.busy;

  const done = [groupsMode ? setupDone : true, analyzeDone, analyzed > 0 && !problems.length, false];
  const active = done.findIndex((x) => !x);
  [1, 2, 3, 4].forEach((n, i) => {
    const el = $(`#step${n}`);
    el.classList.toggle('done', done[i]);
    el.classList.toggle('active', i === active);
  });
  $('#btnSetup').className = active === 0 ? 'primary' : 'ghost';
  $('#btnSetup').textContent = groupsMode && setupDone ? 'Alles erneut prüfen' : 'Auto-Setup starten';
  $('#btnSetup').title = 'Prüft Projektwerte, alle Color Groups, Pre-/Post-Clip und den Node-Baum erneut und ergänzt, was fehlt. Eingerichtete Gruppen-Nodes bleiben unverändert.';
  $('#btnAnalyzeNew').className = active === 1 || pending ? 'primary' : 'ghost';
}

// ---------------- Clipliste ----------------

function counts() {
  const c = Object.fromEntries(FILTERS.map((f) => [f, 0]));
  for (const it of app.data?.items || []) { c.all++; c[it.status] = (c[it.status] || 0) + 1; if (isProblem(it)) c.problems++; }
  return c;
}

function renderFilters() {
  const c = counts();
  const label = { all: 'Alle', problems: '⚠ Probleme', ...STATUS };
  $('#filters').innerHTML = FILTERS.filter((f) => f === 'all' || c[f])
    .map((f) => `<button class="chip ${app.filter === f ? 'active' : ''}" data-f="${f}">${f === 'all' || f === 'problems' ? '' : `<i class="s-${f}"></i>`}${label[f]} ${c[f]}</button>`)
    .join('');
  $('#cntPending').textContent = c.pending + (c.notemplate || 0);
}

function wbSwatch(g) {
  if (!g) return '–';
  const col = (v) => `rgba(${v > 0 ? '255,255,255' : '0,0,0'},${Math.min(0.9, Math.abs(v) * 2.5).toFixed(2)})`;
  return `<span class="wbsw" title="R ${g[0]} / G ${g[1]} / B ${g[2]} (log2)">
    <b style="background:#d33;box-shadow:inset 0 0 0 9px ${col(g[0])}"></b>
    <b style="background:#3b3;box-shadow:inset 0 0 0 9px ${col(g[1])}"></b>
    <b style="background:#36e;box-shadow:inset 0 0 0 9px ${col(g[2])}"></b></span>`;
}

function profileOptions(it) {
  const ps = app.settings?.profiles || [];
  const auto = `<option value="">Auto${!it.manualCamera && it.camera ? ` · ${esc(it.cameraLabel)}` : ''}</option>`;
  return auto + ps.map((p) => `<option value="${esc(p.id)}" ${it.manualCamera === p.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
}

function renderList() {
  renderFilters();
  const items = (app.data?.items || []).filter((x) => app.filter === 'all' || (app.filter === 'problems' ? isProblem(x) : x.status === app.filter));
  $('#empty').hidden = !!items.length;
  $('#list').innerHTML = items.map((it) => {
    const m = it.m, c = it.corr;
    const skin = m && m.skin ? `${m.skin.angle.toFixed(0)}°` : '–';
    const notes = [c?.notes?.join(' · '), m && !m.ok ? m.reason : ''].filter(Boolean).join(' · ');
    const pct = (v) => `${Math.round(v * 100)} %`;
    const sc = it.scope;
    const scope = sc ? `<div class="scope" title="Gemessen am fertigen Bild (wie die Scopes): Schwarz = 2. Perzentil, Mitte = Motiv, Weiß = hellste Motivteile ohne Lichtquellen. Ziel Mitte ${pct(sc.want.mid)}, Schwarz ${pct(sc.want.black)}.">Scopes: Schwarz <b>${pct(sc.black)}</b> · Mitte <b>${pct(sc.mid)}</b> <u>Ziel ${pct(sc.want.mid)}</u> · Weiß <b>${pct(sc.white)}</b></div>` : '';
    const flags = (it.flags || []).map((f) => `<span class="flag ${f.level}" title="${esc(f.text)}"><i class="f-${f.code}"></i><span>${esc(f.level === 'problem' ? f.text : FLAG_LABEL[f.code] || f.text)}</span></span>`).join('');
    return `<div class="row-clip ${app.selected === it.id ? 'sel' : ''}" data-id="${esc(it.id)}">
      <div class="thumb" style="${it.thumb ? `background-image:url('${it.thumb}')` : ''}"><span>V${it.track}</span></div>
      <div class="info">
        <div class="name" title="${esc(it.fileName)}">${esc(it.name)}</div>
        <div class="sub"><select data-act="camera" title="Kamera / Eingangsfarbraum">${profileOptions(it)}</select></div>
        ${flags ? `<div class="flags">${flags}</div>` : ''}
        ${scope}
        ${notes ? `<div class="notes" title="${esc(notes)}">${esc(notes)}</div>` : ''}
      </div>
      <div class="num tonal">${c && c.contrast != null ? `
        <span><em>EXP</em>${fmtEv(c.exposureStops)}<u>EV</u></span>
        <span><em>CONTRAST</em><b>${c.contrast.toFixed(2)}</b><u>${c.power !== 1 ? `γ ${c.power.toFixed(2)}` : ''}</u></span>
        <span><em>SAT</em><b>${c.saturation.toFixed(2)}</b><u></u></span>` : '–'}</div>
      <div class="num col-wb">${wbSwatch(c?.wbGains)}<small>${it.group ? esc(it.group) : ''}${it.compact ? ' · 1 Node' : ''}</small></div>
      <div class="num col-skin" title="Hautton-Winkel (Linie: 123°)">${skin}</div>
      <div class="status"><i class="s-${it.status}"></i>${STATUS[it.status] || it.status}</div>
      <div class="actions">
        <button class="icon" data-act="reanalyze" title="Neu analysieren">⟳</button>
        <button class="icon ${it.locked ? 'on' : ''}" data-act="lock" title="${it.locked ? 'Entsperren' : 'Sperren (AutoGrade fasst den Clip nicht mehr an)'}">${it.locked ? '🔒' : '🔓'}</button>
        <button class="icon" data-act="reset" title="AUTO-Korrektur zurücksetzen">↺</button>
      </div>
    </div>`;
  }).join('');
}

// ---------------- Analyse ----------------

async function getFaceDetector() {
  if (app.faceDetector !== undefined) return app.faceDetector;
  try {
    const vision = await import('../vendor/mediapipe/vision_bundle.mjs');
    const fileset = await vision.FilesetResolver.forVisionTasks(new URL('../vendor/mediapipe/wasm', location.href).href);
    app.faceDetector = await vision.FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: new URL('../models/blaze_face_short_range.tflite', location.href).href, delegate: 'CPU' },
      runningMode: 'IMAGE',
      minDetectionConfidence: 0.55,
    });
    log('Gesichtserkennung aktiv (MediaPipe).');
  } catch (e) {
    app.faceDetector = null;
    log(`Gesichtserkennung nicht verfügbar – Hauttöne werden übersprungen (${e.message}). setup.sh ausführen.`);
  }
  return app.faceDetector;
}

function seek(video, t) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Seek-Timeout')); }, 5000);
    const onSeeked = () => { cleanup(); resolve(); };
    const cleanup = () => { clearTimeout(timer); video.removeEventListener('seeked', onSeeked); };
    video.addEventListener('seeked', onSeeked);
    video.currentTime = t;
  });
}

function loadImage(url) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Standbild nicht lesbar')); i.src = url; });
}

/** Rauschen auf dem Standbild in voller Auflösung, Mitte max. 1920×1080 (kein Skalieren – das würde Rauschen glätten). */
async function measureStillNoise(url) {
  const img = await loadImage(url);
  const w = Math.min(img.naturalWidth, 1920), h = Math.min(img.naturalHeight, 1080);
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, (img.naturalWidth - w) / 2, (img.naturalHeight - h) / 2, w, h, 0, 0, w, h);
  return Analyze.measureNoise(ctx.getImageData(0, 0, w, h).data, w, h);
}

/** Korrekturen anwenden; Clips mit unplausiblem CST liegen danach in Rec.709 und werden einmal neu gemessen. */
async function applyAndFollow(label = 'Berechne Korrekturen …') {
  let again = [];
  await task(label, async () => { const r = await api('applyCorrections', {}); setData(r); again = r.reanalyze || []; });
  if (again.length) {
    toast(`${again.length} Clip(s): CST unplausibel → Gruppe Rec.709, messe neu …`);
    await analyze(again, 1);
  }
}

async function analyze(ids, round = 0) {
  if (!ids.length) { toast('Nichts zu analysieren.'); return; }
  app.cancelled = false;
  let again = [];
  await task('Bereite Analyse vor …', async () => {
    const prep = await api('prepareAnalysis', ids);
    if (prep.skipped?.length) toast(`${prep.skipped.length} Clip(s) ohne Template übersprungen – Template in den Einstellungen anlegen.`, true);
    if (!prep.clips.length) { await rescan(); return; }

    log(prep.mode === 'scene' ? 'Messung szenenbezogen (DWG/Intermediate, Post-Clip der Gruppen war für das Proxy aus).' : 'Messung über die Ausgabe (Display) – Näherung für das Tonemapping.');
    setProgress(0, 1, 'Lade Proxy …');
    const blob = await (await fetch(prep.proxyUrl)).blob();
    const url = URL.createObjectURL(blob);
    const video = $('#video');
    try {
      video.src = url;
      await new Promise((res, rej) => {
        video.onloadeddata = res;
        video.onerror = () => rej(new Error('Proxy-Video kann nicht gelesen werden.'));
      });
      const W = 320, H = Math.max(2, Math.round((W * video.videoHeight) / video.videoWidth));
      const cv = $('#cvWork');
      cv.width = W; cv.height = H;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      const thumbCv = document.createElement('canvas');
      thumbCv.width = 256; thumbCv.height = Math.round((256 * H) / W);
      const tctx = thumbCv.getContext('2d');
      const detector = await getFaceDetector();

      const batch = [];
      let k = 0;
      for (const clip of prep.clips) {
        if (app.cancelled) throw new Error('Abgebrochen.');
        setProgress(k, prep.clips.length, `Analysiere ${k + 1}/${prep.clips.length}: ${clip.name}`);
        const frames = Analyze.sampleFrames(clip.intervals, prep.fps, prep.settings.sampleFps, prep.settings.maxSamplesPerClip);
        const samples = [];
        let thumb = null;
        for (let i = 0; i < frames.length; i++) {
          const t = (frames[i] - prep.markIn + 0.5) / prep.fps;
          if (t < 0 || t > video.duration) continue;
          await seek(video, t);
          ctx.drawImage(video, 0, 0, W, H);
          const img = ctx.getImageData(0, 0, W, H);
          // echtes Clipping (Plateau) vor der Display-Umrechnung messen – szenenbezogen
          const plateau = Analyze.plateauFrac(img.data, W, H);
          if (prep.mode === 'scene') { window.ColorMath.diFrameToDisplay(img.data); ctx.putImageData(img, 0, 0); }
          let faces = [];
          if (detector) {
            try {
              const r = detector.detect(cv);
              faces = (r.detections || []).map((d) => ({
                x: d.boundingBox.originX / W, y: d.boundingBox.originY / H,
                w: d.boundingBox.width / W, h: d.boundingBox.height / H,
              }));
            } catch (_) { /* einzelnes Frame ignorieren */ }
          }
          samples.push({ frame: frames[i], m: { ...Analyze.analyzeFrame(img.data, W, H, faces), plateauFrac: plateau } });
          if (i === Math.floor(frames.length / 2)) {
            tctx.drawImage(cv, 0, 0, thumbCv.width, thumbCv.height);
            thumb = thumbCv.toDataURL('image/jpeg', 0.72);
          }
        }
        const m = Analyze.aggregateClip(samples, prep.settings);
        if (m.ok && prep.stills && prep.stills[clip.id]) {
          try { m.noise = await measureStillNoise(prep.stills[clip.id]); } catch (e) { log(`${clip.name}: ${e.message}`); }
        }
        batch.push({ id: clip.id, m, thumb });
        k++;
        if (batch.length >= 10) await api('saveMeasurements', batch.splice(0));
      }
      if (batch.length) await api('saveMeasurements', batch);
      setProgress(1, 1, 'Wende Korrekturen an …');
      const r = await api('applyCorrections', {});
      setData(r);
      again = round === 0 ? (r.reanalyze || []) : [];
      const c = counts();
      toast(`Fertig: ${prep.clips.length} Clips analysiert · ${c.ok} OK · ${c.problems} zu prüfen.`);
    } finally {
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
    }
  });
  if (again.length) {
    toast(`${again.length} Clip(s): CST unplausibel → Gruppe Rec.709, messe neu …`);
    await analyze(again, round + 1);
  }
}

// ---------------- Look ----------------

function renderPresets() {
  $('#presets').innerHTML = Object.entries(Looks.PRESETS).map(([id, p]) =>
    `<button class="preset ${app.look.preset === id ? 'active' : ''}" data-preset="${id}"><b>${esc(p.label)}</b><span>${esc(p.description)}</span></button>`,
  ).join('');
  $$('#segIntensity button').forEach((b) => b.classList.toggle('active', Number(b.dataset.v) === app.look.intensity));
}

function renderPreviewStrip() {
  const items = (app.data?.items || []).filter((x) => x.thumb).slice(0, 48);
  if (!app.previewId || !items.find((x) => x.id === app.previewId)) app.previewId = items[0]?.id || null;
  $('#pvStrip').innerHTML = items.map((x) =>
    `<button class="${x.id === app.previewId ? 'active' : ''}" data-pv="${esc(x.id)}" style="background-image:url('${x.thumb}')" title="${esc(x.name)}"></button>`).join('');
  drawPreview();
}

const pvCache = { id: null, img: null };
async function drawPreview() {
  const cv = $('#cvPreview');
  const ctx = cv.getContext('2d');
  const it = app.data?.items.find((x) => x.id === app.previewId);
  if (!it || !it.thumb) {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = '#666'; ctx.font = '16px -apple-system'; ctx.textAlign = 'center';
    ctx.fillText('Nach der ersten Analyse erscheint hier eine Vorschau.', cv.width / 2, cv.height / 2);
    return;
  }
  if (pvCache.id !== it.id) {
    pvCache.img = await new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = it.thumb; });
    pvCache.id = it.id;
  }
  const img = pvCache.img;
  cv.width = img.naturalWidth; cv.height = img.naturalHeight;
  ctx.drawImage(img, 0, 0);
  const src = ctx.getImageData(0, 0, cv.width, cv.height);
  const dst = ctx.createImageData(cv.width, cv.height);
  Looks.previewImageData(src.data, dst.data, app.look.preset, app.look.intensity);
  const split = Math.round((Number($('#rngSplit').value) / 100) * cv.width);
  const after = new ImageData(dst.data, cv.width, cv.height);
  ctx.putImageData(after, 0, 0, split, 0, cv.width - split, cv.height);
  ctx.fillStyle = 'rgba(255,255,255,.85)';
  ctx.fillRect(split - 1, 0, 2, cv.height);
}

// ---------------- Einstellungen ----------------

function fillSettings() {
  const s = app.settings;
  $$('[data-key]').forEach((el) => {
    const v = s[el.dataset.key];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
  });
  $$('#segMode button').forEach((b) => b.classList.toggle('active', b.dataset.v === s.mode));
  $$('#segWb button').forEach((b) => b.classList.toggle('active', b.dataset.v === s.wbMode));
  for (const [id, key] of [['#segPipeline', 'pipeline'], ['#segContrast', 'contrastMode'], ['#segSat', 'satMethod'], ['#segSlider', 'sliderMode'], ['#segExpSpace', 'expNodeSpace'], ['#segOutput', 'outputTransform']]) {
    $$(`${id} button`).forEach((b) => b.classList.toggle('active', b.dataset.v === s[key]));
  }
  $$('[data-node]').forEach((el) => { el.value = s.nodes[el.dataset.node] || ''; });
  $('#chkSatComp').checked = !!s.highlightSatCompression;
  $('#numSatKnee').value = s.highlightSatKnee ?? 0.8;
  $('#rngStrength').value = Math.round(s.strength * 100);
  $('#outStrength').textContent = `${Math.round(s.strength * 100)} %`;
  $('#txtProfiles').value = JSON.stringify(s.profiles, null, 2);
  app.look = { ...s.look };
  renderPresets();
}

async function saveSettings(patch, recompute = false) {
  app.settings = await api('saveSettings', patch);
  if (recompute && app.data?.items.some((x) => x.m && x.m.ok)) await applyAndFollow('Berechne Korrekturen neu …');
}

// ---------------- Diagnose ----------------

async function checkProject() {
  const r = await api('checkProject');
  $('#checkOut').innerHTML = `<span class="h">Einstellung</span><span class="h">Aktuell</span><span class="h">Empfohlen</span><span></span>` +
    r.checks.map((c) => `<span title="${esc(c.key)}">${esc(c.key)}</span><span title="${esc(c.have)}">${esc(c.have ?? '–')}</span><span title="${esc(c.want)}">${esc(c.want)}</span><span>${c.ok ? '✓' : '✗'}</span>`).join('') +
    (r.groups.length ? `<span class="h">Color Group</span><span class="h">Pre-Clip-Nodes</span><span class="h">Post-Clip-Nodes</span><span></span>` +
      r.groups.map((g) => `<span>${esc(g.name)} (${g.clips} Clips)</span><span>${g.pre}</span><span>${g.post}</span><span>${g.pre && g.post ? '✓' : '✗'}</span>`).join('') : '');
}

// ---------------- Update ----------------

async function checkUpdate(silent = false) {
  $('#updRepo').textContent = `${app.settings.updateRepo} · ${app.settings.updateBranch}`;
  const r = await api('checkUpdate');
  app.update = r;
  const short = (c) => (c ? c.slice(0, 7) : '–');
  const inst = r.installed.commit ? `${short(r.installed.commit)}${r.installed.linked ? ' (Entwicklermodus)' : ''}` : `${r.installed.version || '?'} (Stand unbekannt)`;
  $('#updState').innerHTML = r.available
    ? `Installiert: <b>${esc(inst)}</b> · Neu auf GitHub: <b>${short(r.latest.commit)}</b> vom ${esc(new Date(r.latest.date).toLocaleDateString())}`
    : `✓ Aktuell (<b>${esc(inst)}</b>).`;
  $('#updChanges').hidden = !(r.available && r.changes.length);
  $('#updChanges').innerHTML = r.changes.slice(0, 12).map((x) => `<li>${esc(x)}</li>`).join('');
  $('#btnUpdInstall').hidden = !r.available || r.installed.linked;
  $('#btnUpdateBadge').hidden = !r.available;
  if (!silent) toast(r.available ? 'Update verfügbar.' : 'AutoGrade ist aktuell.');
}

function renderSliderTest(r) {
  const fmt = (d) => (d == null ? '' : typeof d === 'object' ? JSON.stringify(d) : String(d));
  $('#sliderTestOut').innerHTML = r.steps.map((x) => `<div class="${x.ok ? '' : 'bad'}"><span>${x.ok ? '✓' : '✗'}</span><span>${esc(x.name)}${x.detail != null ? ` <small>${esc(fmt(x.detail))}</small>` : ''}</span></div>`).join('') +
    (r.nodes ? `<div><span></span><small>Resolve ${esc(r.version || '?')} · Node ${esc(r.node)} · Ziel ${esc(r.target || '–')} · Nodes: ${esc(r.nodes.map((n) => n.label || `#${n.index}`).join(', '))}</small></div>` : '');
  $('#sliderTestState').textContent = r.ok ? `Regler-Zugriff funktioniert${r.calibrated ? ' – kalibriert' : ''}.` : 'Regler-Zugriff nicht verfügbar – AutoGrade nutzt LUT/Marker.';
  log(`Selbsttest Regler: ${JSON.stringify(r)}`);
}

// ---------------- Events ----------------

function bind() {
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => {
    $$('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    $$('.tab').forEach((t) => t.classList.toggle('active', t.id === `tab-${b.dataset.tab}`));
    if (b.dataset.tab === 'look') drawPreview();
  }));

  $('#btnRescan').addEventListener('click', () => task('Lese Timeline …', rescan));
  $('#btnAnalyzeNew').addEventListener('click', () =>
    analyze(app.data.items.filter((x) => x.status === 'pending' || x.status === 'notemplate').map((x) => x.id)));
  $('#btnAnalyzeAll').addEventListener('click', async () => {
    const ids = app.data.items.filter((x) => !['locked', 'unknown', 'nogroup'].includes(x.status)).map((x) => x.id);
    if (!ids.length) return;
    if (!confirm(`${ids.length} Clips komplett neu analysieren?`)) return;
    await task('Setze Analyse zurück …', async () => setData(await api('forgetAnalysis', ids)));
    await analyze(ids);
  });
  $('#btnApply').addEventListener('click', () => applyAndFollow());
  $('#btnShowProblems').addEventListener('click', () => { app.filter = 'problems'; renderList(); $('#list').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  $('#btnNrCreate').addEventListener('click', () => task('Erfasse NR-Vorlage …', async () => {
    const r = await api('createTemplate', 'nr');
    toast(`NR-Vorlage gespeichert (${r.templatePath.split('/').pop()}).`);
    await rescan();
  }));
  $('#btnCancel').addEventListener('click', () => { app.cancelled = true; api('cancel'); });

  $('#segMode').addEventListener('click', (e) => {
    const v = e.target.dataset?.v; if (!v) return;
    $$('#segMode button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
    saveSettings({ mode: v }, true);
  });
  $('#segWb').addEventListener('click', (e) => {
    const v = e.target.dataset?.v; if (!v) return;
    $$('#segWb button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
    saveSettings({ wbMode: v }, true);
  });
  for (const [id, key, recompute] of [['#segPipeline', 'pipeline', false], ['#segContrast', 'contrastMode', true], ['#segSat', 'satMethod', true]]) {
    $(id).addEventListener('click', async (e) => {
      const v = e.target.dataset?.v; if (!v) return;
      $$(`${id} button`).forEach((b) => b.classList.toggle('active', b.dataset.v === v));
      await saveSettings({ [key]: v }, recompute);
      if (key === 'pipeline') { await task('Lese Timeline …', rescan); checkProject().catch(() => {}); }
    });
  }
  $$('[data-node]').forEach((el) => el.addEventListener('change', async () => {
    await saveSettings({ nodes: { [el.dataset.node]: el.value.trim() } });
    await task('Lese Timeline …', rescan);
  }));
  $('#btnSetup').addEventListener('click', async () => {
    if (!confirm('Auto-Setup: Projekt auf DaVinci YRGB + Timeline DaVinci WG/Intermediate stellen, alle Color Groups anlegen und deren Pre-/Post-Clip befüllen?\n\nBereits eingerichtete Gruppen-Nodes bleiben unverändert.')) return;
    await task('Auto-Setup …', async () => {
      const r = await api('autoSetup');
      setData(r.data);
      const bad = r.project.filter((x) => !x.ok).map((x) => `${x.key} (ist: ${x.have})`);
      const lines = r.groups.map((g) => `${g.name}${g.created ? ' (neu)' : ''}: Pre ${g.pre} · Post ${g.post}`);
      lines.forEach((l) => log(`Auto-Setup · ${l}`));
      const fail = r.groups.filter((g) => /fehlgeschlagen|kein |keine |nicht angelegt/.test(`${g.pre} ${g.post}`));
      const tpl = r.template.found ? (r.template.source ? ` Node-Baum: ${r.template.source}.` : '') : ' Kein Node-Baum in der Gallery gefunden – Kompaktmodus aktiv.';
      toast(`Auto-Setup fertig: ${r.groups.length} Gruppen.` + tpl + (fail.length ? ` Von Hand nötig: ${fail.map((g) => g.name).join(', ')} (Details im Protokoll).` : '') +
        (bad.length ? ` Projekteinstellung nicht übernommen: ${bad.join(', ')}.` : ''), !!(fail.length || bad.length));
      checkProject().catch(() => {});
    });
  });
  $('#btnOrig').addEventListener('click', async () => {
    if (!confirm('Alle nicht gesperrten Clips auf ihre Grade-Version von vor AutoGrade zurückschalten? Die AutoGrade-Version bleibt erhalten.')) return;
    await task('Lade Original-Versionen …', async () => {
      const r = await api('restoreOriginal', null);
      setData(r.data);
      toast(`${r.restored} Clips auf die Original-Version geschaltet.`);
    });
  });
  let autoOn = true;
  $('#btnAB').addEventListener('click', () => task('Schalte AUTO-Nodes …', async () => {
    autoOn = !autoOn;
    const r = await api('setAutoEnabled', autoOn);
    $('#btnAB').textContent = autoOn ? 'A/B: AUTO aus' : 'A/B: AUTO an';
    toast(`AUTO-Nodes ${r.enabled ? 'ein' : 'aus'} (${r.clips} Clips).`);
  }));
  $('#rngStrength').addEventListener('input', (e) => { $('#outStrength').textContent = `${e.target.value} %`; });
  $('#rngStrength').addEventListener('change', (e) => saveSettings({ strength: Number(e.target.value) / 100 }, true));

  $('#filters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]'); if (!b) return;
    app.filter = b.dataset.f; renderList();
  });

  $('#list').addEventListener('click', async (e) => {
    const row = e.target.closest('.row-clip'); if (!row) return;
    const id = row.dataset.id;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'reanalyze') {
      await task('…', async () => setData(await api('forgetAnalysis', [id])));
      await analyze([id]);
    } else if (act === 'lock') {
      const it = app.data.items.find((x) => x.id === id);
      await task('…', async () => setData(await api('setLocked', id, !it.locked)));
    } else if (act === 'reset') {
      await task('Setze zurück …', async () => setData(await api('resetClip', id)));
    } else if (!act) {
      app.selected = id; app.previewId = id; renderList();
    }
  });
  $('#list').addEventListener('change', async (e) => {
    if (e.target.dataset.act !== 'camera') return;
    const id = e.target.closest('.row-clip').dataset.id;
    await task('Setze Kamera …', async () => setData(await api('setCamera', id, e.target.value || null)));
  });

  // Look
  $('#presets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]'); if (!b) return;
    app.look.preset = b.dataset.preset; renderPresets(); drawPreview();
  });
  $('#segIntensity').addEventListener('click', (e) => {
    const v = Number(e.target.dataset?.v); if (!v) return;
    app.look.intensity = v; renderPresets(); drawPreview();
  });
  $('#rngSplit').addEventListener('input', drawPreview);
  $('#pvStrip').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pv]'); if (!b) return;
    app.previewId = b.dataset.pv; renderPreviewStrip();
  });
  $('#btnLookApply').addEventListener('click', () => task('Setze Look …', async () => {
    const r = await api('applyLook', app.look.preset, app.look.intensity);
    toast(`Look gesetzt auf ${r.applied} Clips${r.missing ? ` · ${r.missing} ohne LOOK-Node` : ''}${r.failed ? ` · ${r.failed} fehlgeschlagen` : ''}.`, !!r.failed);
  }));
  $('#btnLookRemove').addEventListener('click', () => task('Entferne Look …', async () => {
    const r = await api('applyLook', 'none', 0);
    toast(`Look entfernt (${r.applied} Clips).`);
  }));

  // Einstellungen
  $$('[data-key]').forEach((el) => el.addEventListener('change', () => {
    const v = el.type === 'checkbox' ? el.checked : Number(el.value);
    if (el.type !== 'checkbox' && !Number.isFinite(v)) return;
    const recompute = ['exposureTarget', 'blackTarget', 'highlightTarget', 'deadbandStops', 'wbNeutralBlend', 'skinWeight', 'satMatch', 'satTarget',
      'highlightRolloff', 'highlightsMax', 'darkSceneWheels', 'scopeCheck', 'nightTarget', 'cstNeonFrac', 'cstColorClipFrac', 'cstCastLog2', 'noiseLuma', 'noiseChroma', 'cstFallback'].includes(el.dataset.key);
    saveSettings({ [el.dataset.key]: v }, recompute);
  }));
  $('#btnProfilesSave').addEventListener('click', async () => {
    try {
      const p = JSON.parse($('#txtProfiles').value);
      if (!Array.isArray(p) || p.some((x) => !x.id || !x.label)) throw new Error('Jedes Profil braucht id und label.');
      for (const x of p) for (const re of Object.values(x.match || {})) new RegExp(re, 'i');
      await saveSettings({ profiles: p });
      $('#profilesMsg').textContent = 'Gespeichert. „Einlesen“ wendet die Regeln an.';
    } catch (e) {
      $('#profilesMsg').textContent = `Fehler: ${e.message}`;
    }
  });
  $('#btnProfilesReset').addEventListener('click', async () => {
    if (!confirm('Kameraprofile auf Standard zurücksetzen?')) return;
    await saveSettings({ profiles: null });
    fillSettings();
  });
  const tplMsg = (r) => `Node-Baum übernommen (${r.source})` + (r.verified === true ? ' – EXP/BAL/CONTRAST/SAT gefunden.' : r.verified === false ? ' – Achtung: die Labels EXP/BAL/CONTRAST/SAT wurden darin nicht gefunden.' : '.');
  const loadStills = async () => {
    const list = await api('listGalleryStills');
    $('#selStill').innerHTML = '<option value="">Gallery-Still wählen …</option>' + list.map((x) =>
      `<option value="${esc(x.id)}">${esc(x.kind)} · ${esc(x.album)} · #${x.index}${x.label ? ` · ${esc(x.label)}` : ''}</option>`).join('');
  };
  $('#selStill').addEventListener('focus', () => loadStills().catch((e) => toast(e.message, true)));
  $('#selStill').addEventListener('change', (e) => {
    const id = e.target.value; if (!id) return;
    task('Übernehme Still …', async () => { const r = await api('useGalleryStill', id); toast(tplMsg(r), r.verified === false); await rescan(); });
  });
  $('#btnTplFind').addEventListener('click', () => task('Durchsuche Gallery …', async () => {
    const r = await api('findTemplateInGallery');
    toast(r.found ? tplMsg(r) : `Kein Still mit den Nodes EXP/BAL/CONTRAST/SAT gefunden (${r.checked} geprüft). Still in der Liste wählen oder Datei angeben.`, !r.found);
    await rescan();
  }));
  $('#btnTplFile').addEventListener('click', () => task('Lese Datei …', async () => {
    const r = await api('pickTemplateFile');
    if (r) { toast(tplMsg(r), r.verified === false); await rescan(); }
  }));
  $('#btnTplCreate').addEventListener('click', () => task('Erstelle Template …', async () => {
    const r = await api('createTemplate');
    toast(`Template gespeichert (${Object.keys(r.nodes).filter(Boolean).length} Nodes${r.hasLook ? ', mit LOOK' : ', ohne LOOK-Node – Looks sind dann aus'}).`);
    await rescan();
  }));
  $('#btnTplApply').addEventListener('click', () => task('Wende Template an …', async () => {
    const ids = app.data.items.filter((x) => x.status === 'notemplate').map((x) => x.id);
    const r = await api('applyTemplate', ids, false);
    toast(`Template auf ${r.applied} Clips angewendet.`);
    await rescan();
  }));

  // Update
  $('#btnUpdCheck').addEventListener('click', () => task('Suche Update …', () => checkUpdate(false)));
  $('#btnUpdateBadge').addEventListener('click', () => { $('.tabs button[data-tab=diag]').click(); $('#cardUpdate').scrollIntoView({ behavior: 'smooth' }); });
  $('#btnUpdInstall').addEventListener('click', async () => {
    const r = app.update; if (!r || !r.available) return;
    if (!confirm(`Update ${r.latest.commit.slice(0, 7)} installieren?\n\n${r.changes.slice(0, 8).join('\n')}`)) return;
    await task('Installiere Update …', async () => {
      const res = await api('installUpdate', r.latest.commit);
      toast(`Update installiert (${res.files} Dateien). Plugin-Fenster schließen und über Workspace → Workflow Integrations neu öffnen.`);
      $('#btnUpdInstall').hidden = true; $('#btnUpdateBadge').hidden = true;
      $('#updState').innerHTML = `Installiert: <b>${res.commit.slice(0, 7)}</b> – Plugin-Fenster neu öffnen, damit es aktiv wird.`;
    });
  });
  $('#btnSliderTest').addEventListener('click', () => task('Selbsttest Regler …', async () => renderSliderTest(await api('testSliders'))));
  $('#segOutput').addEventListener('click', async (e) => {
    const v = e.target.dataset?.v; if (!v) return;
    $$('#segOutput button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
    await task('Stelle Ausgabe um …', async () => {
      const r = await api('applyOutput', v);
      app.settings = await api('getSettings');
      if (r.rcm) toast(r.rcm.ok ? `Projekt-Ausgabe: ${r.rcm.have}` : `Projekt-Ausgabe nicht übernommen (ist: ${r.rcm.have}, soll: ${r.rcm.want})`, !r.rcm.ok);
      else {
        const changed = r.groups.filter((g) => /DCTL|3D-LUT/.test(g.post)).length;
        const kept = r.groups.filter((g) => /vorhanden/.test(g.post)).length;
        r.groups.forEach((g) => log(`Ausgabe · ${g.name}: ${g.post}`));
        toast(`Ausgabe ${OUTPUT_LABEL[v]}: ${changed} Gruppen umgestellt${kept ? `, ${kept} mit eigenem CST unverändert` : ''}. Die Scope-Prüfung misst beim nächsten Anwenden die neue Ausgabe.`);
      }
      await rescan();
    });
  });
  const applySatComp = () => task('Stelle Post-Clip um …', async () => {
    const on = $('#chkSatComp').checked, knee = Number($('#numSatKnee').value);
    const r = await api('applyOutput', app.settings.outputTransform, { satCompression: on, satKnee: knee });
    app.settings = await api('getSettings');
    const changed = (r.groups || []).filter((g) => /DCTL|3D-LUT/.test(g.post)).length;
    (r.groups || []).forEach((g) => log(`Post-Clip · ${g.name}: ${g.post}`));
    toast(on ? `Sättigungskompression an (ab ${app.settings.highlightSatKnee}) – ${changed} Gruppen umgestellt.` : `Sättigungskompression aus – ${changed} Gruppen umgestellt.`);
    await rescan();
  });
  $('#chkSatComp').addEventListener('change', applySatComp);
  $('#numSatKnee').addEventListener('change', () => { if ($('#chkSatComp').checked) applySatComp(); else saveSettings({ highlightSatKnee: Number($('#numSatKnee').value) }); });
  $('#segExpSpace').addEventListener('click', async (e) => {
    const v = e.target.dataset?.v; if (!v) return;
    $$('#segExpSpace button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
    await saveSettings({ expNodeSpace: v }, true);
  });
  $('#segSlider').addEventListener('click', async (e) => {
    const v = e.target.dataset?.v; if (!v) return;
    $$('#segSlider button').forEach((b) => b.classList.toggle('active', b.dataset.v === v));
    await saveSettings({ sliderMode: v }, true);
  });

  // Diagnose
  $('#btnCheck').addEventListener('click', () => task('Prüfe Projekt …', checkProject));
  $('#btnFix').addEventListener('click', async () => {
    if (!confirm('Farbmanagement des Projekts umstellen? Bestehende Grades können sich dadurch verändern.')) return;
    await task('Setze Projektwerte …', async () => {
      const r = await api('fixProject');
      const bad = r.filter((x) => !x.ok);
      toast(bad.length ? `Nicht übernommen: ${bad.map((x) => `${x.key} (${x.have})`).join(', ')}` : 'Projekt eingestellt.', !!bad.length);
      await checkProject();
      await rescan();
    });
  });
  $('#btnDump').addEventListener('click', () => task('Lese Clip …', async () => {
    $('#dumpOut').textContent = JSON.stringify(await api('dumpCurrentClip'), null, 2);
  }));

  window.ag.onProgress((p) => {
    if (!app.busy) return;
    if (p.phase === 'idle') return;
    setProgress(p.done, p.total, p.text);
  });
}

// ---------------- Start ----------------

(async function start() {
  bind();
  try {
    app.settings = await api('getSettings');
    fillSettings();
    await api('connect');
    $('#conn').className = 'dot on';
    await task('Lese Timeline …', rescan);
    checkProject().catch(() => {});
    checkUpdate(true).catch((e) => log(`Update-Prüfung: ${e.message}`));
  } catch (e) {
    $('#conn').className = 'dot off';
    $('#ctx').textContent = e.message;
    toast(e.message, true);
  }
})();
