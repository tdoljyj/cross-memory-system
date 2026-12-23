import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { SCOPE_NAMES_MODULE as names } from './scope-names-fixture.mjs';

// ScopeModel v0.1 §1.2, §4.1 and §9 row 9: one source for scope names; pages and worker carry no old name.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['app', 'lib', 'worker'].flatMap(dir => readdirSync(path.join(root, dir), { recursive: true })
  .filter(name => /\.tsx?$/.test(name)).map(name => `${dir}/${name.replaceAll('\\', '/')}`));
const read = file => readFileSync(path.join(root, file), 'utf8');

test('scope names and descriptions are the designed ones', () => {
  assert.equal(names.scopeName('profile'), '个人资料');
  assert.equal(names.scopeName('profile', 'en'), 'Profile');
  assert.equal(names.scopeName('global'), '日常');
  assert.equal(names.scopeName('global', 'en'), 'Everyday');
  assert.deepEqual([...names.PERSONAL_SCOPE_IDS], ['profile', 'global']);
  assert.deepEqual(JSON.parse(JSON.stringify(names.SCOPE_DESCRIPTIONS)), {
    profile: { zh: '你的身份、偏好、长期背景，以及你对 AI 的要求。', en: 'Your identity, preferences, background, and how you want AI to work with you.' },
    global: { zh: '不属于任何项目的待办、想法和决定，以及各项目的先后安排。', en: 'To-dos, ideas and decisions outside any project, plus priorities across projects.' },
    project: { zh: '该项目的目标、任务、决定和进展。', en: "This project's goals, tasks, decisions and progress." },
  });
  assert.equal(names.isNamedScope('project:x'), false);
});

test('no page or worker still uses an old scope name', () => {
  assert.ok(files.length > 50, 'the scan saw the source tree');
  assert.deepEqual(files.filter(file => /个人记录|个人记忆|通用内容|全局视图|Personal records|Personal memor/.test(read(file))), []);
});

test('no page re-types a scope name; every page takes it from lib/scope-names.ts', () => {
  assert.deepEqual(files.filter(file => file !== 'lib/scope-names.ts'
    && /个人资料|["'`>]日常["'`<]|["'`>]Everyday["'`<]/.test(read(file))), []);
});

test('profile_fact reads as a personal fact, never as the profile scope', () => {
  for (const file of ['app/policies/page.tsx', 'app/priority/page.tsx'])
    assert.match(read(file), /profile_fact: PROFILE_FACT_LABEL\.zh/, file);
  assert.equal(names.PROFILE_FACT_LABEL.zh, '个人事实');
});

test('confirm and connections pages explain each record scope with the shared description', async () => {
  const { describeScope, scopeDescription } = await import('../lib/scope-names.ts');
  assert.equal(describeScope('profile'), scopeDescription('profile'));
  assert.equal(describeScope('global'), scopeDescription('global'));
  assert.equal(describeScope('project:*'), scopeDescription('project'));
  assert.equal(describeScope('project:00000000-0000-4000-8000-000000000001'), scopeDescription('project'));
  assert.equal(describeScope('contexts:*'), null);
  const { readFileSync } = await import('node:fs');
  const source = file => readFileSync(new URL('../app/' + file, import.meta.url), 'utf8');
  assert.match(source('confirm/[id]/page.tsx'), /scopeNotes\(authorizationDisplayOrder\(permissions\)\)/);
  assert.match(source('oauth/connections/page.tsx'), /<p className="oauth-copy">\{describeScope\(grant\.resource_id\)\}<\/p>/);
  assert.match(source('policies/page.tsx'), /项目：\{scopeDescription\("project"\)\}/);
});
