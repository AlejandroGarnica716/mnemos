import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactString, redactDeep, containsSecret, REDACTED } from '../lib/redact.mjs';
import { FAKE } from './helpers.mjs';

const r = (s, env = {}) => redactString(s, { env }).text;

test('known token shapes are removed', () => {
  // clientSecret is a bare value: only recognisable next to its flag or key (tested below).
  for (const [name, secret] of Object.entries(FAKE).filter(([n]) => n !== 'clientSecret')) {
    const out = r(`value: see ${secret} here`);
    assert.ok(!out.includes(secret), `${name} survived: ${out}`);
    assert.ok(out.includes(REDACTED), `${name} not marked`);
  }
});

test('the shape around a secret is kept, so lessons stay readable', () => {
  assert.equal(r(`pac auth create --clientSecret ${FAKE.clientSecret} --tenant t1`), `pac auth create --clientSecret ${REDACTED} --tenant t1`);
  assert.equal(r(`pac auth create -cs "${FAKE.clientSecret}"`), `pac auth create -cs ${REDACTED}`);
  assert.equal(r(`DB_PASSWORD=${FAKE.clientSecret} npm start`), `DB_PASSWORD=${REDACTED} npm start`);
  assert.equal(r(`{"apiKey": "${FAKE.clientSecret}"}`), `{"apiKey": ${REDACTED}}`);
  assert.equal(r(`Server=x;Password=${FAKE.clientSecret};User=y`), `Server=x;Password=${REDACTED};User=y`);
  assert.equal(r(FAKE.urlWithCreds), `https://${REDACTED}@example.com/repo.git`);
  assert.equal(r(`curl -H "Authorization: ${FAKE.bearer}"`), `curl -H "Authorization: Bearer ${REDACTED}"`);
});

test('values of secret environment variables are removed wherever they appear', () => {
  const env = { MY_SERVICE_TOKEN: 'plainlooking-value-123', HOME: '/home/u' };
  assert.equal(r('the value plainlooking-value-123 was used', env), `the value ${REDACTED} was used`);
  assert.equal(r('home is /home/u', env), 'home is /home/u');
});

test('ordinary project text is left alone', () => {
  const keep = [
    'Deploy the portal with `pac pages upload --modelVersion 2`.',
    'commit 3f9a2c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a39 broke the build',
    'session 4a14d862-0570-4942-aa29-b4ac051a7aeb',
    'mkdir -p site/web-templates && npm run build:prod',
    'author: Alice, reviewed by Bob',
    'src/components/VeryLongComponentNameForTesting123/index.tsx',
    'Tokens are refreshed by the auth module; never log them.',
    'pac auth create --environment https://dev.crm.dynamics.com',
  ];
  for (const s of keep) assert.equal(r(s), s);
});

test('redaction is idempotent and containsSecret agrees', () => {
  const once = r(`token=${FAKE.clientSecret} and ${FAKE.github}`);
  assert.equal(r(once), once);
  assert.equal(containsSecret(once, { env: {} }), false);
  assert.equal(containsSecret(`key ${FAKE.anthropic}`, { env: {} }), true);
});

test('redactDeep walks objects and arrays and reports rule names, never values', () => {
  const { value, findings } = redactDeep({ a: [`x ${FAKE.aws}`], b: { c: `password: ${FAKE.clientSecret}` }, n: 3, z: null }, { env: {} });
  assert.deepEqual(value, { a: [`x ${REDACTED}`], b: { c: `password: ${REDACTED}` }, n: 3, z: null });
  assert.ok(findings.includes('aws_access_key'));
  assert.ok(findings.includes('secret_assignment'));
  assert.ok(!JSON.stringify(findings).includes(FAKE.clientSecret));
});
