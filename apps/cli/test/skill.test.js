// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { USAGE, version } from '../src/args.js';

const skill = readFileSync(new URL('../../../skills/gource-online/SKILL.md', import.meta.url), 'utf8');

test('an agent runs the pinned CLI offline from outside the checkout', () => {
  assert.ok(skill.includes(`npx --offline -y gource-online@${version()} --no-open "<repository>"`));
  assert.match(skill, /trusted neutral folder/i);
  assert.doesNotMatch(skill, /cd .*(?:repository|repo).*&& .*npx|npx -y gource-online/);
});

// The line itself is checked against the code, and run, in packages/protocol/test/paste.test.ts.
test('what a person reads has nothing to replace before it runs', () => {
  const readmes = ['../README.md', '../../../README.md'].map(p => readFileSync(new URL(p, import.meta.url), 'utf8'));
  for (const doc of [USAGE, ...readmes]) assert.doesNotMatch(doc, /\/path\/to|npx (?:--offline )?-y gource-online/);
  for (const doc of readmes) assert.ok(doc.includes(`npx --ignore-scripts gource-online@${version()} "$r"`));
});

test('public period examples use enclosing UTC dates and exact local instants through DST', () => {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  for (const { source, agent } of [{ source: skill, agent: true }, { source: readme, agent: false }]) {
    const link = source.match(/https:\/\/gource\.online\/github\/[^\s`]+#start-date=[^\s`]+/)?.[0];
    assert.ok(link, 'missing public period example');
    const url = new URL(link);
    assert.equal(url.searchParams.get('via'), agent ? 'agent' : null);
    const period = new URLSearchParams(url.hash.slice(1));
    assert.equal(period.get('tz'), 'Australia/Melbourne');
    assert.ok(url.hash.includes('tz=Australia%2FMelbourne'));
    const start = new Date(period.get('start-date') ?? '');
    const stop = new Date(period.get('stop-date') ?? '');
    assert.equal(url.searchParams.get('since'), start.toISOString().slice(0, 10));
    assert.equal(url.searchParams.get('until'), stop.toISOString().slice(0, 10));
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Australia/Melbourne', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
    });
    for (const at of [start, stop]) {
      const values = local.formatToParts(at).filter(part => part.type !== 'literal').map(part => part.value);
      assert.deepEqual(values, ['06', '10', '2024', ...(at === start ? ['00', '00', '00'] : ['23', '59', '59'])]);
    }
    assert.equal(stop.getTime() - start.getTime() + 1000, 23 * 3600 * 1000);
  }
  assert.match(skill, /https:\/\/gource\.online\/gitlab\/GROUP\/PROJECT\?via=agent/);
  assert.doesNotMatch(skill, /gource\.online\/\?repo=/);
});

test('watch and recording prompts include access and verification guidance', () => {
  for (const prompt of ['Show me this repository in Gource Online.', 'Record this repository as a 30-second MP4 with Gource Online.']) {
    const paragraph = skill.split('\n\n').find(p => p.startsWith(prompt));
    assert.ok(paragraph, prompt);
    for (const term of ['trusted', 'offline', 'ask', 'isolated', 'public', 'verify']) {
      assert.ok(paragraph.toLowerCase().includes(term), term);
    }
  }
  for (const term of ['Copy link', 'seconds-per-day', '4/4', 'next day', 'without a fragment']) {
    assert.ok(skill.includes(term), term);
  }
});

test('the agent guide separates access, playback, recording and delivery', () => {
  assert.match(skill, /^description: .*local.*public.*MP4/im);
  assert.doesNotMatch(skill, /--disable-|--no-sandbox|Start-Process|xdg-open|\b20\d\d preset/i);
  const instructions = skill.toLowerCase().replace(/\s+/g, ' ');
  for (const term of ['Browser access', 'personal profile', 'before downloading', 'via=agent', 'IANA', 'DST',
    'since', 'until', 'tz', 'o.start-date', 'o.stop-date', 'partial', 'decode', 'duration', 'caption', 'never publish']) {
    assert.ok(instructions.includes(term.toLowerCase()), term);
  }
  for (const cmd of skill.matchAll(/\bnpx [^\n]*gource-online[^\n]*/g)) {
    assert.ok(cmd[0].startsWith(`npx --offline -y gource-online@${version()} `), cmd[0]);
  }
});
