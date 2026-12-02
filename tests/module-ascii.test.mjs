/*
 * module-ascii.test.mjs — every string literal in the JUCE module is plain ASCII.
 *
 * juce::String (const char*) accepts ASCII only and asserts on anything else in a Debug
 * build (juce_String.cpp), so a `…` in the capture script or an em dash in a DBG message
 * stopped every host app under a debugger (issue #24). Comments may use any character;
 * literals spell a non-ASCII character as an escape (`…` in JS, or
 * juce::String::fromUTF8 in C++). No host app needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE = fileURLToPath(new URL('../juce_webview_driver/', import.meta.url));

const sources = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(h|hpp|cpp|mm)$/.test(e.name) ? [p] : [];
  });

/** The string and character literals of C++ source `src`, with their line numbers. */
export function literals(src) {
  const out = [];
  let i = 0, line = 1;
  const push = (start, end, at) => out.push({ text: src.slice(start, end), line: at });
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (src.startsWith('//', i)) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (src.startsWith('/*', i)) {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      line += (src.slice(i, stop).match(/\n/g) || []).length;
      i = stop;
      continue;
    }
    const raw = /^(?:u8|[uUL])?R"([^(\s\\]{0,16})\(/.exec(src.slice(i, i + 24));
    if (raw && (i === 0 || !/[\w]/.test(src[i - 1]))) {
      const close = `)${raw[1]}"`;
      const start = i + raw[0].length;
      const end = src.indexOf(close, start);
      const stop = end < 0 ? src.length : end;
      push(start, stop, line);
      line += (src.slice(i, stop).match(/\n/g) || []).length;
      i = stop + close.length;
      continue;
    }
    if (c === '"' || (c === "'" && !/[0-9A-Fa-f]/.test(src[i - 1] ?? ''))) {
      const start = ++i;
      while (i < src.length && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
      push(start, i, line);
      i++;
      continue;
    }
    i++;
  }
  return out;
}

test('the literal scanner finds plain, raw and character literals and skips comments', () => {
  const found = literals('// “a”\n/* “b” */ auto s = "x—y"; auto r = R"JS(\nz…\n)JS"; char q = \'"\'; int n = 1\'000;')
    .map((l) => `${l.line}:${l.text}`);
  assert.deepEqual(found, ['2:x—y', '2:\nz…\n', '4:"']);
});

test('no string literal in the module holds a non-ASCII character', () => {
  const offenders = [];
  for (const file of sources(MODULE))
    for (const { text, line } of literals(fs.readFileSync(file, 'utf8'))) {
      const bad = [...text].find((ch) => ch.codePointAt(0) > 0x7f);
      if (bad) offenders.push(`${path.relative(MODULE, file)}:${line} has '${bad}'`);
    }
  assert.deepEqual(offenders, [], 'juce::String asserts on non-ASCII literals; use an escape');
});
