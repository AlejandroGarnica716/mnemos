// What review treats as a possible duplicate or contradiction: the behaviour asked for, not shared
// keywords or a shared folder.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameConcern, lineConcerns } from '../lib/similar.mjs';

const m = (statement, scope = {}) => ({ statement, scope: { global: false, paths: [], commands: [], tasks: [], ...scope } });
const at = (...paths) => ({ paths });
const cmd = (...commands) => ({ commands });
const global = { global: true };
const both = (a, b) => [sameConcern(a, b), sameConcern(b, a)];
const independent = (a, b) => assert.deepEqual(both(a, b), [null, null], `${a.statement} / ${b.statement}`);
const related = (a, b) => assert.ok(both(a, b).every(Boolean), `${a.statement} / ${b.statement}`);

test('independent: different concerns, even with a shared folder, command or keywords', () => {
  independent(m('Use tabs for indentation in web templates and web pages.', at('site/web-templates/**', 'site/web-pages/**')), m('Name new web pages in kebab-case.', at('site/web-pages/**')));
  independent(m('Never run `pac solution import` with --force-overwrite.', cmd('pac solution import')), m('Run `pac solution import` with --publish-changes.', cmd('pac solution import')));
  independent(m('Never edit generated files in .portalconfig.', at('.portalconfig/**')), m('Commit the generated files in .portalconfig.', at('.portalconfig/**')));
  independent(m('Include the header web template with Liquid includes.', at('site/**')), m('Keep web templates under 200 lines.', at('site/**')));
  independent(m('Write commit messages in English.', global), m('Write web page copy in Spanish.', global));
  independent(m('Deploy the portal to TEST before PROD.', { tasks: ['deploy'] }), m('Deploy the portal with a solution backup.', { tasks: ['deploy'] }));
});

test('independent: rules for folders that never meet', () => {
  independent(m('Indent with tabs.', at('site/web-templates/**')), m('Indent with spaces.', at('flows/**')));
  independent(m('Name files in kebab-case.', at('site/web-pages/**')), m('Name files in camelCase.', at('scripts/**')));
});

test('related: duplicates in other words', () => {
  related(m('Never edit generated files in .portalconfig.', at('.portalconfig/**')), m('Do not hand-edit the generated .portalconfig files.', at('.portalconfig/**')));
  related(m('Include the header web template with Liquid includes, never copy its markup.', global), m('Always include the header template using Liquid includes.', at('site/**')));
  related(m('Never edit .portalconfig.', at('.portalconfig/**')), m('Do not edit anything in .portalconfig/.', at('.portalconfig/**')));
});

test('related: contradictions — another choice or another value for the same thing', () => {
  related(m('Use tabs for indentation in web templates.', at('site/**')), m('Indent with four spaces.', global));
  related(m('Use npm.', global), m('Use yarn.', global));
  related(m('Install dependencies with npm.', cmd('npm install')), m('Use yarn to install dependencies.', cmd('yarn add')));
  related(m('Upload with --modelVersion 2.', cmd('pac pages upload')), m('Upload with --modelVersion 1.', cmd('pac pages upload')));
  related(m('Always edit generated files by hand.', at('.portalconfig/**')), m('Never edit generated files by hand.', at('.portalconfig/**')));
});

test('hand-written lines: same behaviour, not just the same words', () => {
  const header = m('Include the header web template with Liquid includes.', global);
  assert.ok(lineConcerns(header, '- Always include the header web template with Liquid includes.'));
  assert.equal(lineConcerns(header, '- Web templates are reviewed by the design team.'), null);
  assert.equal(lineConcerns(m('Name new web pages in kebab-case.', at('site/web-pages/**')), 'New web pages need a title and a page template.'), null);
});
