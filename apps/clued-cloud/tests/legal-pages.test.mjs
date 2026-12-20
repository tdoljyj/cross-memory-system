// Public legal pages (/privacy, /terms): static source checks, no browser or network.
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const files = { privacy: '../app/privacy/page.tsx', terms: '../app/terms/page.tsx', shell: '../app/privacy/LegalShell.tsx' };

test('both legal pages exist and export a default component', () => {
  for (const key of ['privacy', 'terms', 'shell']) assert.ok(existsSync(new URL(files[key], import.meta.url)), files[key]);
  assert.match(read(files.privacy), /export default function PrivacyPage\(/);
  assert.match(read(files.terms), /export default function TermsPage\(/);
  assert.match(read(files.shell), /export default function LegalShell\(/);
});

test('privacy page carries the Google Limited Use statement in both languages', () => {
  const source = read(files.privacy);
  for (const word of ['Limited Use', 'Google API Services User Data Policy', 'generalized AI or machine-learning models',
    'Google API 服务用户数据政策', '不用于投放广告', '不出售', '训练通用人工智能']) assert.ok(source.includes(word), word);
});

test('terms page shows the last-updated date and both languages', () => {
  const source = read(files.terms);
  assert.ok(source.includes('最后更新：2026-12-20') && source.includes('Last updated: 2026-12-20'));
});

test('pages need no sign-in: no session or network code', () => {
  for (const key of ['privacy', 'terms', 'shell']) {
    const source = read(files[key]);
    assert.doesNotMatch(source, /supabase|fetch\(|Authorization|getSession/, key);
  }
});

test('home page footer links to /privacy and /terms', () => {
  const home = read('../app/page.tsx');
  assert.match(home, /<Link href="\/privacy">/);
  assert.match(home, /<Link href="\/terms">/);
});

test('the only e-mail address in the legal pages is support@whimwren.com', () => {
  for (const key of ['privacy', 'terms', 'shell']) {
    const found = read(files[key]).match(/[\w.+-]+@[\w-]+\.[\w.-]*\w/g) ?? [];
    for (const address of found) assert.equal(address, 'support@whimwren.com', `${key}: ${address}`);
  }
});

test('both pages name the operator and the contact address, and never BeamingFace or Clued', () => {
  for (const key of ['privacy', 'terms']) {
    const source = read(files[key]);
    assert.ok(source.includes('Chase Chan'), key);
    assert.ok(source.includes('support@whimwren.com'), key);
    assert.ok(source.includes('本服务由 Chase Chan 运营') && source.includes('Whimwren is operated by Chase Chan'), key);
    assert.ok(!source.includes('BeamingFace'), key);
    assert.doesNotMatch(source, /Clued/, key);
  }
});
