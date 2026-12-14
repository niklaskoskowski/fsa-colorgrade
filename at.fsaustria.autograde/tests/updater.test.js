/* Update aus GitHub (mit lokalem Archiv statt Netz): node tests/updater.test.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const U = require('../lib/updater');

(async () => {
  const repoRoot = path.join(__dirname, '..', '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-upd-'));
  // Archiv wie von codeload.github.com: <repo>-<sha>/at.fsaustria.autograde/...
  const sha = 'a'.repeat(40);
  const stage = path.join(tmp, 'stage', `fsa-colorgrade-${sha}`);
  fs.mkdirSync(stage, { recursive: true });
  fs.cpSync(path.join(__dirname, '..'), path.join(stage, 'at.fsaustria.autograde'), { recursive: true, filter: (p) => !/node_modules|tests[\\/]tmp/.test(p) });
  const tgz = path.join(tmp, 'src.tar.gz');
  execFileSync('/usr/bin/tar', ['-czf', tgz, '-C', path.join(tmp, 'stage'), `fsa-colorgrade-${sha}`]);

  // installiertes Plugin: alter Stand + lokale Dateien
  const plug = path.join(tmp, 'Workflow Integration Plugins', 'at.fsaustria.autograde');
  fs.mkdirSync(path.join(plug, 'models'), { recursive: true });
  fs.mkdirSync(path.join(plug, 'templates'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'manifest.xml'), path.join(plug, 'manifest.xml'));
  fs.writeFileSync(path.join(plug, 'WorkflowIntegration.node'), 'BINARY');
  fs.writeFileSync(path.join(plug, 'models', 'blaze_face_short_range.tflite'), 'MODEL');
  fs.writeFileSync(path.join(plug, 'templates', 'Felix.drx'), 'TREE');
  fs.writeFileSync(path.join(plug, 'main.js'), 'old');
  fs.writeFileSync(path.join(plug, 'lib_old.js'), 'weg damit');
  fs.writeFileSync(path.join(plug, 'version.json'), JSON.stringify({ commit: 'b'.repeat(40), files: ['main.js', 'lib_old.js', 'manifest.xml'] }));

  const calls = [];
  U._setFetchForTests(async (url) => {
    calls.push(url);
    if (/\/commits\/main$/.test(url)) return { ok: true, status: 200, json: async () => ({ sha, commit: { message: 'Neu: Regler\n\nDetails', committer: { date: '2026-12-14T20:00:00Z' } } }) };
    if (/\/compare\//.test(url)) return { ok: true, status: 200, json: async () => ({ commits: [{ commit: { message: 'Erster' } }, { commit: { message: 'Neu: Regler' } }] }) };
    if (/codeload/.test(url)) return { ok: true, status: 200, arrayBuffer: async () => fs.readFileSync(tgz) };
    return { ok: false, status: 404 };
  });

  const c = await U.check(plug, 'niklaskoskowski/fsa-colorgrade', 'main');
  assert(c.available && c.latest.commit === sha && c.changes[0] === 'Neu: Regler', JSON.stringify(c));
  const r = await U.install(plug, 'niklaskoskowski/fsa-colorgrade', 'main', sha);
  assert.strictEqual(fs.readFileSync(path.join(plug, 'main.js'), 'utf8'), fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8'));
  assert(fs.existsSync(path.join(plug, 'lib', 'drx.js')) && fs.existsSync(path.join(plug, 'renderer', 'app.js')));
  assert(!fs.existsSync(path.join(plug, 'lib_old.js')), 'veraltete Datei entfernt');
  assert(!fs.existsSync(path.join(plug, 'tests')), 'Tests werden nicht installiert');
  assert.strictEqual(fs.readFileSync(path.join(plug, 'WorkflowIntegration.node'), 'utf8'), 'BINARY');
  assert.strictEqual(fs.readFileSync(path.join(plug, 'models', 'blaze_face_short_range.tflite'), 'utf8'), 'MODEL');
  assert.strictEqual(fs.readFileSync(path.join(plug, 'templates', 'Felix.drx'), 'utf8'), 'TREE');
  assert(fs.readdirSync(plug).every((f) => !f.endsWith('.agnew')));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(plug, 'version.json'), 'utf8')).commit, sha);
  assert(r.removed === 1 && r.files > 20);
  const c2 = await U.check(plug, 'niklaskoskowski/fsa-colorgrade', 'main');
  assert(!c2.available);
  console.log('✓ Update: prüfen, laden, entpacken, lokale Dateien bleiben, Veraltetes weg');

  // falsches Plugin im Archiv → abbrechen, nichts anfassen
  fs.writeFileSync(path.join(stage, 'at.fsaustria.autograde', 'manifest.xml'), '<Id>com.fremd.plugin</Id>');
  execFileSync('/usr/bin/tar', ['-czf', tgz, '-C', path.join(tmp, 'stage'), `fsa-colorgrade-${sha}`]);
  const before = fs.readFileSync(path.join(plug, 'main.js'), 'utf8');
  await assert.rejects(U.install(plug, 'niklaskoskowski/fsa-colorgrade', 'main', sha), /nicht dieses Plugin/);
  assert.strictEqual(fs.readFileSync(path.join(plug, 'main.js'), 'utf8'), before);
  console.log('✓ Fremdes Archiv wird abgelehnt');

  // Entwicklermodus (Git-Checkout) → kein Überschreiben
  await assert.rejects(U.install(path.join(repoRoot, 'at.fsaustria.autograde'), 'x/y', 'main', sha), /Entwicklermodus/);
  console.log('✓ Entwicklermodus: kein Überschreiben des Git-Ordners');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nUpdate-Tests bestanden.');
})().catch((e) => { console.error(e); process.exit(1); });
