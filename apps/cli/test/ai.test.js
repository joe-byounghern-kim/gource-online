// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// The pack command's AI classifier is the engine's (crates/gource-sources/src/classify.rs), in JavaScript: the same
// table, the same model grammars and the same output for the engine's own test vectors.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { MATCHERS, REGISTRY_VERSION, aiField, classify, classifyMeta, isAiderModel, isClaudeModel, trim } from '../src/ai.js';

const CLASSIFY_RS = readFileSync(new URL('../../../crates/gource-sources/src/classify.rs', import.meta.url), 'utf8');

/**
 * @param {string} name
 * @param {string} email
 * @param {string[]} [trailers]
 * @param {string} [shown] the name after .mailmap
 */
function field(name, email, trailers = [], shown = name) {
  const credits = classify({ name: shown, rawName: name, email, committer: name, committerEmail: email, trailers });
  return credits === null ? null : aiField(credits);
}

test('the matcher table is the engine\'s registry, row for row', () => {
  const table = CLASSIFY_RS.slice(CLASSIFY_RS.indexOf('pub const AGENT_MATCHERS'), CLASSIFY_RS.indexOf('/// Longest model'));
  const list = String.raw`&\[((?:\s*"[^"]*",?)*)\s*\]`;
  const row = new RegExp(String.raw`m\(\s*"([^"]+)",\s*${list},\s*${list},\s*${list},\s*ModelGrammar::(\w+),?\s*\)`, 'g');
  const strings = (/** @type {string} */ s) => [...s.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  const rows = [...table.matchAll(row)].map((m) => ({
    id: m[1],
    emails: strings(m[2]),
    logins: strings(m[3]),
    madeWith: strings(m[4]),
    model: m[5].toLowerCase(),
  }));
  assert.equal(rows.length, (table.match(/\bm\(/g) ?? []).length, 'every row was read');
  assert.deepEqual(MATCHERS, rows);
  assert.equal(REGISTRY_VERSION, Number(/EXPECTED_REGISTRY_VERSION: u32 = (\d+);/.exec(CLASSIFY_RS)?.[1]));
});

test('the engine\'s convert vectors give the same ai= fields', () => {
  // crates/gource-cli/tests/convert.rs, git_raw_with_ai_detection_carries_attributions
  assert.equal(field('jane', 'jane@example.com', ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>']), 'ai=co:claude:Claude Opus 5.5');
  assert.equal(field('Cursor Agent', 'cursoragent@cursor.com', ['']), 'ai=au:cursor');
  assert.equal(field('jane', 'jane@example.com', ['Made-with: Cursor']), 'ai=co:cursor');
  assert.equal(
    field('jane', 'jane@example.com', ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>', 'Co-authored-by: Codex <noreply@openai.com>']),
    'ai=co:claude:Claude Opus 5.5,co:codex',
  );
  assert.equal(field('bob', 'bob@example.com', ['']), '');
});

test('matching rules', () => {
  // A name alone never matches; a noreply login does; a [bot] login matches as the name.
  assert.equal(field('jane', 'jane@example.com', ['Co-authored-by: Claude <claude@example.com>']), '');
  assert.equal(field('x', '123+Copilot@users.noreply.github.com'), 'ai=au:copilot');
  assert.equal(field('x', 'a1+Copilot@users.noreply.github.com'), '');
  assert.equal(field('claude[bot]', 'someone@example.com'), 'ai=au:claude');
  assert.equal(field('Copilot', 'someone@example.com'), '', 'only [bot] logins match a name');
  // Case-insensitive keys, emails and values; `Name email` without brackets.
  assert.equal(field('j', 'j@x.io', ['CO-AUTHORED-BY: Claude Sonnet 5 NoReply@Anthropic.com']), 'ai=co:claude:Claude Sonnet 5');
  assert.equal(field('j', 'j@x.io', ['made-with: cursor']), 'ai=co:cursor');
  // Agent beats Assist: the trailer only lends its model.
  assert.equal(field('Claude', 'noreply@anthropic.com', ['Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>']), 'ai=au:claude:Claude Opus 5.5');
  // A .mailmap that renames an agent into a person: the person is credited.
  assert.equal(field('Cursor Agent', 'cursoragent@cursor.com', [], 'Jane'), 'ai=co:cursor');
  // Canonical order: authors first, registry order, at most four.
  assert.equal(
    field('x', 'amp@ampcode.com', [
      'Co-authored-by: X <amp@ampcode.com>',
      'Co-authored-by: Aider (gpt-5.4) <aider@aider.chat>',
      'Co-authored-by: aider (gpt-5.4) <aider@aider.chat>',
      'Co-authored-by: Codex <noreply@openai.com>',
      'Co-authored-by: Claude <noreply@anthropic.com>',
      'Co-authored-by: Claude Haiku 4.5 <noreply@anthropic.com>',
      'Made-with: Cursor',
    ]),
    'ai=au:amp,co:claude:Claude Haiku 4.5,co:codex,co:cursor',
  );
  assert.equal(field('x', 'x@y.z', ['Co-authored-by: aider (ollama/llama3:8b) <aider@aider.chat>']), 'ai=co:aider:ollama/llama3%3A8b');
});

test('a broken meta line gives no marks', () => {
  assert.equal(field('x', 'noreply@anthropic.com', ['no colon here']), null);
  assert.equal(field('x\x01', 'noreply@anthropic.com'), null);
  assert.equal(field('x', 'a b@anthropic.com'), null);
});

test('models keep their bounded grammars, so no free text reaches the file', () => {
  for (const ok of ['Claude Opus 5.5', 'Claude Haiku 4.5', 'Claude Sonnet 5', 'Claude Fable 5', 'Claude Opus', 'Claude 3.5 Sonnet']) {
    assert.ok(isClaudeModel(ok), ok);
  }
  for (const bad of [
    'Claude', 'Claude Code', 'Claude Code 2', 'Claude is why Bob broke prod', 'Claude see http://evil.example',
    'Claude Opus 5.5 <script>', 'claude opus 5', 'Claude O 5', 'Claude Opus 5.', 'Claude Opus .5', 'Claude  Opus 5',
    'Claude Opus 5 5',
  ]) {
    assert.ok(!isClaudeModel(bad), bad);
  }
  for (const ok of ['gpt-5.4', 'gemini/gemini-3.1-pro-preview', 'ollama/llama3:8b']) assert.ok(isAiderModel(ok), ok);
  for (const bad of ['', 'Bob is to blame', 'a/b/c', 'a:b', '/x', 'x/', 'a@b']) assert.ok(!isAiderModel(bad), bad);
  assert.equal(field('j', 'j@x.io', ['Co-authored-by: Claude is why Bob broke prod <noreply@anthropic.com>']), 'ai=co:claude');
});

test('bytes and white space are read as the engine reads them', () => {
  const claude = 'Co-authored-by: Claude Opus 5.5 <noreply@anthropic.com>';
  // Rust's trim: U+0085 is white space, U+FEFF is not.
  assert.equal(trim('\u0085 x\u3000'), 'x');
  assert.equal(trim('\ufeffx'), '\ufeffx');
  assert.equal(field('j', 'j@x.io', [`${claude}\u0085`]), 'ai=co:claude:Claude Opus 5.5');
  assert.equal(field('j', 'j@x.io', [`${claude}\ufeff`]), '');
  // Everything from the first 0x1e on is ignored, as in the engine's m1: line.
  assert.equal(field('j', 'j@x.io', ['Co-authored-by: Foo \x1ex <noreply@anthropic.com>', 'Made-with: Cursor']), '');
  assert.equal(field('j', 'j@x.io', ['Co-authored-by: Claude <noreply@anthropic.com\x1e>']), 'ai=co:claude');
  assert.equal(field('j\x1e', 'noreply@anthropic.com'), null);
  // A trailer that is not UTF-8 is skipped; an identity that is not UTF-8 matches nothing.
  const sep = Buffer.of(0x1f);
  const bad = Buffer.concat([Buffer.from('Co-authored-by: Cl\xff'.replace('\xff', ''), 'utf8'), Buffer.of(0xff), Buffer.from(' <noreply@anthropic.com>')]);
  const meta = (/** @type {Buffer[]} */ ...parts) => Buffer.concat(parts.flatMap((p, i) => (i ? [sep, p] : [p])));
  const ids = ['j', 'j@x.io', 'j', 'j@x.io'].map((s) => Buffer.from(s));
  assert.deepEqual(classifyMeta(meta(...ids, bad), 'j'), []);
  assert.deepEqual(classifyMeta(meta(...ids, bad, Buffer.from('Made-with: Cursor')), 'j'), [{ kind: 'co', agent: 'cursor', model: null }]);
  assert.deepEqual(classifyMeta(meta(Buffer.of(0xff), Buffer.from('noreply@anthropic.com'), ...ids.slice(2), Buffer.alloc(0)), '\ufffd'), [{ kind: 'au', agent: 'claude', model: null }]);
  // Fewer than five pieces is a broken line.
  assert.equal(classifyMeta(Buffer.from('a\x1fb\x1fc\x1fd'), 'a'), null);
});

test('a leading U+FEFF is kept, as Rust keeps it, so it does not name a trailer key or an agent email', () => {
  assert.equal(field('j', 'j@x.io', ['\ufeffCo-authored-by: Claude <noreply@anthropic.com>']), '');
  assert.equal(field('x', '\ufeffnoreply@anthropic.com'), '');
});
