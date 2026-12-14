/*
 * AutoGrade – Update direkt aus GitHub (öffentliches Repo, ohne Login).
 *
 * check():   neuester Commit auf dem Branch vs. installierter Stand (version.json im Plugin-Ordner)
 * install(): genau diesen Commit als tar.gz laden, entpacken (macOS tar), prüfen (gleiche Plugin-ID),
 *            Dateien in den Plugin-Ordner kopieren. Lokale Dateien bleiben: WorkflowIntegration.node,
 *            models/, eigene templates/. Dateien, die der vorige Stand mitgebracht hat und die es nicht mehr
 *            gibt, werden entfernt. Danach: Plugin-Fenster schließen und neu öffnen.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const PLUGIN_SUBDIR = 'at.fsaustria.autograde';
const KEEP = [/^WorkflowIntegration\.node$/, /^models\//, /^version\.json$/, /^templates\/(?!LIESMICH\.txt$)/];
const SKIP = [/^tests\//, /(^|\/)\.DS_Store$/];
const UA = { 'User-Agent': 'AutoGrade-Updater', Accept: 'application/vnd.github+json' };

let fetchImpl = (...a) => fetch(...a);
const _setFetchForTests = (f) => { fetchImpl = f; };

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return d; } };
const manifestId = (dir) => {
  try { return (/<Id>([^<]+)<\/Id>/.exec(fs.readFileSync(path.join(dir, 'manifest.xml'), 'utf8')) || [])[1] || null; } catch (_) { return null; }
};
const manifestVersion = (dir) => {
  try { return (/<Version>([^<]+)<\/Version>/.exec(fs.readFileSync(path.join(dir, 'manifest.xml'), 'utf8')) || [])[1] || null; } catch (_) { return null; }
};

function installed(pluginDir) {
  const v = readJson(path.join(pluginDir, 'version.json'), {});
  let linked = false;
  try { linked = fs.lstatSync(pluginDir).isSymbolicLink() || fs.existsSync(path.join(pluginDir, '..', '.git')); } catch (_) { /* egal */ }
  return { commit: v.commit || null, date: v.date || null, version: manifestVersion(pluginDir), linked };
}

async function getJson(url) {
  const r = await fetchImpl(url, { headers: UA });
  if (r.status === 403) throw new Error('GitHub-Limit erreicht (60 Anfragen/Stunde) – später erneut versuchen.');
  if (!r.ok) throw new Error(`GitHub antwortet mit ${r.status}.`);
  return r.json();
}

/** Neuester Stand auf GitHub + Liste der Änderungen seit dem installierten Commit. */
async function check(pluginDir, repo, branch) {
  const cur = installed(pluginDir);
  const head = await getJson(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`);
  const latest = { commit: head.sha, date: head.commit && head.commit.committer && head.commit.committer.date, message: head.commit ? head.commit.message.split('\n')[0] : '' };
  let changes = [];
  if (cur.commit && cur.commit !== latest.commit) {
    try {
      const cmp = await getJson(`https://api.github.com/repos/${repo}/compare/${cur.commit}...${latest.commit}`);
      changes = (cmp.commits || []).map((x) => x.commit.message.split('\n')[0]).reverse();
    } catch (_) { /* Vergleich optional */ }
  } else if (!cur.commit) changes = [latest.message];
  return { installed: cur, latest, available: cur.commit !== latest.commit, changes, repo, branch };
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, (e, so, se) => (e ? rej(new Error(se || e.message)) : res(so))));

/** Lädt und installiert einen Commit (Standard: neuester auf dem Branch). */
async function install(pluginDir, repo, branch, commit, onProgress = () => {}) {
  const cur = installed(pluginDir);
  if (cur.linked) throw new Error('Entwicklermodus (Plugin ist mit einem Git-Ordner verlinkt) – dort „git pull“ ausführen.');
  try { fs.accessSync(pluginDir, fs.constants.W_OK); } catch (_) {
    throw new Error('Plugin-Ordner ist nicht beschreibbar. Einmal ./setup.sh aus dem Repo ausführen – danach gehen Updates ohne Passwort.');
  }
  const sha = commit || (await check(pluginDir, repo, branch)).latest.commit;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Ungültiger Commit.');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'autograde-update-'));
  try {
    onProgress('Lade Update …');
    const r = await fetchImpl(`https://codeload.github.com/${repo}/tar.gz/${sha}`, { headers: { 'User-Agent': UA['User-Agent'] } });
    if (!r.ok) throw new Error(`Download fehlgeschlagen (${r.status}).`);
    const tgz = path.join(tmp, 'src.tar.gz');
    fs.writeFileSync(tgz, Buffer.from(await r.arrayBuffer()));
    onProgress('Entpacke …');
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    await run('/usr/bin/tar', ['-xzf', tgz, '-C', out]);
    const top = fs.readdirSync(out).filter((d) => fs.statSync(path.join(out, d)).isDirectory());
    if (top.length !== 1) throw new Error('Unerwarteter Archiv-Aufbau.');
    const src = path.join(out, top[0], PLUGIN_SUBDIR);
    const id = manifestId(src);
    if (!id || id !== manifestId(pluginDir)) throw new Error(`Archiv enthält nicht dieses Plugin (Id ${id || '–'}).`);
    if (!fs.existsSync(path.join(src, 'main.js'))) throw new Error('Archiv unvollständig (main.js fehlt).');

    onProgress('Installiere …');
    const files = walk(src).filter((f) => !SKIP.some((re) => re.test(f)));
    for (const f of files) {
      if (KEEP.some((re) => re.test(f)) && fs.existsSync(path.join(pluginDir, f))) continue;
      const dest = path.join(pluginDir, f);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const t = `${dest}.agnew`;
      fs.copyFileSync(path.join(src, f), t);
      fs.renameSync(t, dest);
    }
    // Dateien des vorigen Stands, die es nicht mehr gibt
    const prev = readJson(path.join(pluginDir, 'version.json'), {}).files || [];
    const now = new Set(files);
    let removed = 0;
    for (const f of prev) {
      if (now.has(f) || KEEP.some((re) => re.test(f))) continue;
      const p = path.join(pluginDir, f);
      if (!path.resolve(p).startsWith(path.resolve(pluginDir) + path.sep)) continue;
      try { fs.unlinkSync(p); removed++; } catch (_) { /* schon weg */ }
    }
    const info = { commit: sha, date: new Date().toISOString(), repo, branch, files };
    fs.writeFileSync(path.join(pluginDir, 'version.json'), JSON.stringify(info, null, 2));
    return { commit: sha, files: files.length, removed, version: manifestVersion(pluginDir) };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* egal */ }
  }
}

module.exports = { check, install, installed, _setFetchForTests };
