// Cue detection and failure bookkeeping (jobs 1 and 4), as plain functions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectCues, mainFamily, failureCode } from '../lib/capture.mjs';
import { FAKE } from './helpers.mjs';

test('decision cues: lasting phrasing counts, questions and code do not', () => {
  assert.deepEqual(detectCues('From now on always upload the portal with --modelVersion 2, we moved to the enhanced data model.').decision.sort(), ['always', 'from now on']);
  assert.deepEqual(detectCues("Let's go with Dataverse for the case table.").decision, ["let's go with"]);
  assert.deepEqual(detectCues('Never edit files in .portalconfig/, pac regenerates them.').decision, ['never']);
  assert.deepEqual(detectCues('Why does the build always fail?').decision, [], 'a question about "always" is not a rule');
  assert.deepEqual(detectCues('Fix the typo in the header template.').decision, []);
  assert.deepEqual(detectCues('Run `git log --always` and tell me.').decision, [], 'words inside code do not count');
  assert.deepEqual(detectCues('/clear').decision, [], 'slash commands are not messages');
});

test('correction cues: corrections of Claude or of an old rule', () => {
  assert.ok(detectCues("No, that's wrong. I told you not to touch .portalconfig").correction.includes('i told you'));
  assert.ok(detectCues('paportal is deprecated, we use pac pages now.').correction.includes('is deprecated'));
  assert.deepEqual(detectCues('Thanks, that looks great.').correction, []);
});

test('the family that failed is the real command, not the cd or echo around it', () => {
  assert.equal(mainFamily('cd site && pac pages upload --path . --modelVersion 2'), 'pac pages upload');
  assert.equal(mainFamily('pac pages upload --path site; echo "exit=$?"'), 'pac pages upload');
  assert.equal(mainFamily('npm run build'), 'npm run build');
});

test('only the exit code of a failure is kept, never its output', () => {
  assert.equal(failureCode('Exit code 1\nError: No active authentication profile.'), 'exit code 1');
  assert.equal(failureCode(`Exit code 2\nError: login failed for ${FAKE.clientSecret}`), 'exit code 2');
  assert.equal(failureCode(`Error: ${FAKE.clientSecret}`), 'failed');
});

test('looking around (ls, cat, head) is not a step in between; a fix in the same line is', async () => {
  const { openJournal } = await import('../lib/journal.mjs');
  const { onShellFailure, onShellSuccess } = await import('../lib/capture.mjs');
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const j = openJournal(null, 'x', { env: { CLAUDE_PLUGIN_DATA: fs.mkdtempSync(path.join(os.tmpdir(), 'mnemos-j-')) } });
  const now = () => new Date('2026-12-14T10:00:00Z');
  onShellFailure(j, { command: './bin/pac pages upload --path ./site --modelVersion 2', error: 'Exit code 1\nError: No active authentication profile.', now });
  assert.equal(onShellSuccess(j, { command: 'ls -la ./bin; echo ---; ./bin/pac auth list 2>&1; ./bin/pac --help | head -40', now }), null);
  assert.equal(onShellSuccess(j, { command: 'cat ./bin/pac', now }), null);
  const it = onShellSuccess(j, { command: './bin/pac auth create && ./bin/pac auth list && ./bin/pac pages upload --path ./site --modelVersion 2', now });
  assert.deepEqual(it.between, ['pac auth list', 'pac', 'pac auth create']);
  assert.equal(it.same_command, true, 'the upload itself was the same command');
});
