/*
 * AutoGrade – DaVinci Resolve Studio Workflow Integration Plugin (Electron Main-Prozess)
 */
'use strict';
const { app, BrowserWindow, ipcMain, protocol, dialog, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const R = require('./lib/resolve');
const service = require('./lib/service');
const updater = require('./lib/updater');

const PLUGIN_ID = 'at.fsaustria.autograde';
const PLUGIN_DIR = __dirname;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.tflite': 'application/octet-stream',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'ag', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

/** Liefert Dateien des Plugins (ag://app/...), das Analyse-Proxy (ag://app/__proxy/...) und Rausch-Standbilder (ag://app/__still/...). */
function resolveUrl(url) {
  const u = new URL(url);
  const rel = decodeURIComponent(u.pathname);
  let file;
  if (rel.startsWith('/__proxy/')) {
    file = path.join(service.PROXY_DIR, path.basename(rel));
  } else if (rel.startsWith('/__still/')) {
    file = path.join(service.STILL_DIR, path.basename(rel));
  } else {
    file = path.normalize(path.join(PLUGIN_DIR, rel));
    if (!file.startsWith(PLUGIN_DIR + path.sep)) return null;
  }
  return file;
}

async function serve(url) {
  const file = resolveUrl(url);
  if (!file) return { status: 403, mime: 'text/plain', body: Buffer.from('forbidden') };
  try {
    const body = await fs.promises.readFile(file);
    return { status: 200, mime: MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', body };
  } catch (_) {
    return { status: 404, mime: 'text/plain', body: Buffer.from('not found') };
  }
}

function registerProtocol() {
  if (typeof protocol.handle === 'function') {
    protocol.handle('ag', async (req) => {
      const r = await serve(req.url);
      return new Response(r.body, { status: r.status, headers: { 'content-type': r.mime } });
    });
  } else {
    protocol.registerBufferProtocol('ag', (req, cb) => {
      serve(req.url).then((r) => cb({ statusCode: r.status, mimeType: r.mime.split(';')[0], data: r.body }));
    });
  }
}

let win = null;
let queue = Promise.resolve();

/** Alle Resolve-Operationen laufen nacheinander. */
function exclusive(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

function handle(name, fn, { serial = true } = {}) {
  ipcMain.handle(`ag:${name}`, async (_e, ...args) => {
    try {
      const data = serial ? await exclusive(() => fn(...args)) : await fn(...args);
      return { ok: true, data };
    } catch (err) {
      console.error(`[AutoGrade] ${name}:`, err);
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
  });
}

/** PNG → RGBA (für die Scope-Messung im Main-Prozess). nativeImage liefert BGRA. */
function decodePng(file) {
  let img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  const { width } = img.getSize();
  if (width > 640) img = img.resize({ width: 640, quality: 'good' });
  const { width: w, height: h } = img.getSize();
  const bgra = img.toBitmap();
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = bgra[i + 2]; data[i + 1] = bgra[i + 1]; data[i + 2] = bgra[i]; data[i + 3] = 255; }
  return { data, w, h };
}

function registerIpc() {
  service.setImageDecoder(decodePng);
  handle('connect', async () => {
    await R.init(PLUGIN_DIR, PLUGIN_ID);
    return true;
  });
  handle('scan', () => service.scan());
  handle('prepareAnalysis', (ids) => service.prepareAnalysis(ids));
  handle('saveMeasurements', (batch) => service.saveMeasurements(batch));
  handle('applyCorrections', (opts) => service.applyCorrections(opts));
  handle('applyLook', (preset, intensity) => service.applyLook(preset, intensity));
  handle('setAutoEnabled', (enabled) => service.setAutoEnabled(enabled));
  handle('autoSetup', () => service.autoSetup());
  handle('restoreOriginal', (ids) => service.restoreOriginal(ids));
  handle('listGalleryStills', () => service.listGalleryStills());
  handle('useGalleryStill', (id) => service.useGalleryStill(id));
  handle('findTemplateInGallery', () => service.findTemplateInGallery());
  handle('pickTemplateFile', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Node-Baum wählen (exportiertes Still)', properties: ['openFile'],
      filters: [{ name: 'Resolve Still / Grade', extensions: ['drx', 'dpx', 'tif', 'tiff', 'png', 'jpg'] }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return service.useTemplateFile(r.filePaths[0]);
  });
  handle('createTemplate', (kind) => service.createTemplate(kind));
  handle('applyTemplate', (ids, force) => service.applyTemplate(ids, force));
  handle('resetClip', (id) => service.resetClip(id));
  handle('setLocked', (id, locked) => service.setLocked(id, locked));
  handle('setCamera', (id, profileId) => service.setCamera(id, profileId));
  handle('forgetAnalysis', (ids) => service.forgetAnalysis(ids));
  handle('checkProject', () => service.checkProject());
  handle('fixProject', () => service.fixProject());
  handle('dumpCurrentClip', () => service.dumpCurrentClip());
  handle('testSliders', () => service.testSliders());
  handle('applyOutput', (output, opts) => service.applyOutput(output, opts));
  handle('checkUpdate', () => {
    const s = service.getSettings();
    return updater.check(PLUGIN_DIR, s.updateRepo, s.updateBranch);
  }, { serial: false });
  handle('installUpdate', (commit) => {
    const s = service.getSettings();
    return updater.install(PLUGIN_DIR, s.updateRepo, s.updateBranch, commit, (text) => {
      if (win && !win.isDestroyed()) win.webContents.send('ag:progress', { phase: 'update', done: 0, total: 0, text });
    });
  });
  handle('reloadPanel', () => { if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache(); return true; }, { serial: false });
  handle('getSettings', () => service.getSettings(), { serial: false });
  handle('saveSettings', (patch) => service.saveSettings(patch), { serial: false });
  handle('cancel', () => service.cancel(), { serial: false });
  service.setProgressSink((p) => {
    if (win && !win.isDestroyed()) win.webContents.send('ag:progress', p);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 820,
    minWidth: 760,
    minHeight: 560,
    title: 'AutoGrade',
    backgroundColor: '#161618',
    useContentSize: true,
    webPreferences: {
      preload: path.join(PLUGIN_DIR, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.setMenu(null);
  win.on('closed', () => { win = null; });
  win.loadURL('ag://app/renderer/index.html');
}

app.whenReady().then(() => {
  registerProtocol();
  registerIpc();
  createWindow();
});

app.on('window-all-closed', () => {
  R.cleanup();
  app.quit();
});
