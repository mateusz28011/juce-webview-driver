/*
 * docs.test.mjs — docs/api.md covers the whole public API: every name exported
 * from a published declaration file (tools/*.d.mts), and every public method of
 * Page and Locator, appears in it. Adding an export without documenting it
 * fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => fs.readFileSync(ROOT + p, 'utf8');
const declFiles = fs.readdirSync(ROOT + 'tools').filter((f) => f.endsWith('.d.mts'));

/** Exported names of a .d.mts: declarations plus `export { a, b as c }` lists. */
function exportedNames(src) {
  const names = new Set();
  for (const m of src.matchAll(/^export (?:declare )?(?:abstract )?(?:function|const|let|var|class|interface|type|enum) ([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export (?:type )?\{([^}]*)\}/gm))
    for (const part of m[1].split(',')) { const n = part.trim().split(/\s+as\s+/).pop()?.replace(/^type\s+/, ''); if (n) names.add(n); }
  return names;
}

/** Public method and property names declared in `declare class <name> { ... }`. */
function classMembers(src, name) {
  const start = src.indexOf(`export declare class ${name} `);
  assert.ok(start >= 0, `class ${name} not found`);
  const body = src.slice(src.indexOf('{', start) + 1, src.indexOf('\n}', start));
  const members = new Set();
  for (const m of body.matchAll(/^ {4}(?:readonly |static |async )*([A-Za-z][\w$]*)\??[(<:]/gm)) members.add(m[1]);
  members.delete('constructor');
  return members;
}

const api = read('docs/api.md');
const mentioned = (n) => new RegExp(`\\b${n.replace(/\$/g, '\\$')}\\b`).test(api);

test('every exported name in tools/*.d.mts is documented in docs/api.md', () => {
  assert.ok(declFiles.length >= 3, `declaration files: ${declFiles}`);
  const missing = [];
  for (const f of declFiles)
    for (const n of exportedNames(read(`tools/${f}`))) if (!mentioned(n)) missing.push(`${n} (tools/${f})`);
  assert.deepEqual(missing, [], 'add these to docs/api.md');
});

test('every public Page and Locator member is documented in docs/api.md', () => {
  const src = read('tools/e2e.d.mts');
  const missing = [];
  for (const cls of ['Page', 'Locator'])
    for (const n of classMembers(src, cls)) if (!n.startsWith('_') && !mentioned(n)) missing.push(`${cls}.${n}`);
  assert.deepEqual(missing, [], 'add these to docs/api.md');
});

test('the README links the API reference and the testing guide', () => {
  const readme = read('README.md');
  assert.match(readme, /\]\(docs\/api\.md\)/);
  assert.match(readme, /\]\(docs\/testing-guide\.md\)/);
});

test('relative links in the shipped docs stay inside the npm package', () => {
  const files = JSON.parse(read('package.json')).files;
  const shipped = (p) => files.some((f) => (f.endsWith('/') ? p.startsWith(f) : p === f));
  const broken = [];
  for (const doc of files.filter((f) => /^docs\/.*\.md$/.test(f)))
    for (const m of read(doc).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(m[1])) continue;
      const target = new URL(m[1], `file:///${doc}`).pathname.slice(1).replace(/\/$/, '');
      if (!shipped(target)) broken.push(`${doc}: ${m[1]}`);
    }
  assert.deepEqual(broken, [], 'link these with an absolute GitHub URL');
});

// A 0.8.x macOS/Linux host writes `undefined` as a bare word in the reply line;
// the bundled clients reject that request at once (`unparseable bridge line`,
// the line carries its id), so the docs must not say it times out or hangs.
test('the docs say an undefined value from a 0.8.x macOS/Linux host is rejected as an unparseable line', () => {
  for (const p of ['docs/api.md', 'docs/testing-guide.md', 'skills/juce-webview-driver/SKILL.md', 'CHANGELOG.md']) {
    const text = read(p);
    assert.match(text, /unparseable\s+bridge\s+line/, `${p} names the error`);
    assert.doesNotMatch(text, /0\.8\.x[^.]*\b(?:times out|hangs?)\b/, `${p} says it times out`);
    assert.doesNotMatch(text, /older than the fix for this\s+hang/, `${p} says it hangs`);
  }
});
