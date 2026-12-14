import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSION, KINDS, WHO, STATUSES, UNTIL_TYPES, ANCHOR_TYPES, ENFORCEMENT_LEVELS, HISTORY_EVENTS,
  buildMemory, validateMemory, migrateMemory, canTransition,
} from '../lib/schema.mjs';
import { newId, isValidId } from '../lib/ids.mjs';

const schema = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../schema/memory.schema.json', import.meta.url)), 'utf8'));
const P = schema.properties;

test('the JSON Schema and the code agree on every enum', () => {
  assert.equal(P.schema_version.const, SCHEMA_VERSION);
  assert.deepEqual(P.kind.enum, KINDS);
  assert.deepEqual(P.source.properties.who.enum, WHO);
  assert.deepEqual(P.lifecycle.properties.status.enum, STATUSES);
  assert.deepEqual(P.lifecycle.properties.until.oneOf[1].properties.type.enum, UNTIL_TYPES);
  assert.deepEqual(P.anchors.items.properties.type.enum, ANCHOR_TYPES);
  assert.deepEqual(P.enforcement.properties.level.enum, ENFORCEMENT_LEVELS);
  assert.deepEqual(P.history.items.properties.event.enum, HISTORY_EVENTS);
});

test('a built memory has exactly the fields the JSON Schema requires', () => {
  const { memory, errors } = buildMemory({ statement: 'Use pnpm.', scope: { global: true } }, { id: 'mn_20261213_abcdef', now: new Date('2026-12-13T10:00:00Z') });
  assert.deepEqual(errors, []);
  assert.deepEqual(Object.keys(memory).sort(), [...schema.required].sort());
  assert.deepEqual(Object.keys(memory.source).sort(), [...P.source.required].sort());
  assert.deepEqual(Object.keys(memory.lifecycle).sort(), [...P.lifecycle.required].sort());
  assert.deepEqual(Object.keys(memory.enforcement).sort(), [...P.enforcement.required].sort());
  assert.deepEqual(validateMemory(memory), []);
});

test('ids are dated, random, and safe as file names', () => {
  const id = newId(new Date('2026-12-13T23:59:59Z'));
  assert.match(id, /^mn_20261213_[0-9a-f]{6}$/);
  assert.ok(isValidId(id));
  for (const bad of ['../etc/passwd', 'mn_20261213_ABCDEF', 'mn_2026121_abcdef', 'mn_20261213_abcdef.json', null]) assert.ok(!isValidId(bad));
});

test('validation explains what is wrong', () => {
  const { errors } = buildMemory({
    kind: 'wish',
    statement: '',
    scope: { paths: ['../outside'], commands: ['--flag-only'] },
    until: { type: 'date', value: 'next week' },
    anchors: [{ type: 'path', value: 'C:\\abs\\file' }, { type: 'nope', value: 'x' }],
    enforcement: { level: 'block', match: null },
  }, { id: 'mn_20261213_abcdef' });
  const text = errors.join('\n');
  for (const expected of ['kind:', 'statement:', 'scope.paths[0]', 'scope.commands[0]', 'lifecycle.until.value', 'anchors[0].value', 'anchors[1].type', 'needs a match']) {
    assert.ok(text.includes(expected), `missing "${expected}" in:\n${text}`);
  }
});

test('a scope is required, and inputs are normalised', () => {
  assert.match(buildMemory({ statement: 'x' }, { id: 'mn_20261213_abcdef' }).errors.join(), /scope/);
  const { memory } = buildMemory({
    statement: 'x',
    scope: { paths: ['site\\web-templates\\**', 'site/web-templates/**'], commands: ['PAC Pages Upload --path site'], tasks: ['  Deploy  '] },
    until: { type: 'branch_merged', value: 'release/1.4' },
    anchors: [{ type: 'path', value: '.\\site\\website.yml' }],
    enforcement: { level: 'remind', match: { tool: 'Bash', command_regex: '^pac pages upload(?!.*--modelVersion 2)' } },
  }, { id: 'mn_20261213_abcdef' });
  assert.deepEqual(memory.scope, { global: false, paths: ['site/web-templates/**'], commands: ['pac pages upload'], tasks: ['deploy'] });
  assert.deepEqual(memory.lifecycle.until, { type: 'branch_merged', value: 'release/1.4' });
  assert.deepEqual(memory.anchors, [{ type: 'path', value: 'site/website.yml' }]);
  assert.equal(memory.enforcement.block_after, 2);
});

test('lifecycle transitions are explicit', () => {
  assert.ok(canTransition('active', 'expired'));
  assert.ok(canTransition('expired', 'active'));
  assert.ok(canTransition('stale', 'superseded'));
  assert.ok(!canTransition('retired', 'stale'));
  assert.ok(!canTransition('expired', 'stale'));
});

test('migration refuses files from a newer Mnemos', () => {
  assert.throws(() => migrateMemory({ schema_version: SCHEMA_VERSION + 1 }), /newer Mnemos/);
  assert.throws(() => migrateMemory({}), /schema_version/);
  assert.equal(migrateMemory({ schema_version: SCHEMA_VERSION }).migrated, false);
});
