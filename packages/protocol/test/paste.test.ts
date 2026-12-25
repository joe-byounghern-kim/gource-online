// SPDX-License-Identifier: MIT

// The lines people paste (src/paste.ts), run as pasted: real shells and Git, with a stand-in npx that records
// where it started and what it was given. PowerShell runs where it is installed.
import { expect, test } from '@playwright/test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitLines, saveLines, watchLines } from '../src/paste.js';

const VERSION = '1.2.3-beta.4', NEXT = { say: 'Upload it here:', url: 'https://example.test/account#uploads' };
const top = realpathSync(mkdtempSync(join(tmpdir(), 'gource-lines-')));
test.afterAll(() => rmSync(top, { recursive: true, force: true }));
const bin = join(top, 'bin'), NAME = "it's $HOME `x` (a) \"q\" 한글";
mkdirSync(bin);
for (const [name, body] of Object.entries({
  npx: 'pwd > "$SEEN"; ls -A >> "$SEEN"; for a; do printf "%s\\n" "$a" >> "$SEEN"; done; [ "$3" != --output ] || echo history > "$4"',
  open: 'printf "%s\\n" "$@" > "$SEEN.open"', 'xdg-open': ':' })) { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); }
writeFileSync(join(bin, 'npx.cmd'), readFileSync(join(bin, 'npx'))); chmodSync(join(bin, 'npx.cmd'), 0o755);
const have = (shell: string) => spawnSync(shell, ['-c', 'exit 0']).status === 0;

function project(where: string, name: string) {
  const dir = join(where, name);
  mkdirSync(join(dir, 'deep/er'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"mine"}');
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Ada', '-c', 'user.email=ada@example.test', ...args]);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'one');
  return dir;
}

for (const [shell, args] of [['sh', []], ['bash', ['--norc']], ['zsh', ['-f']], ['fish', []], ['pwsh', ['-NoProfile']]] as const) {
  const lines = (of: { unix: string; windows: string }) => shell === 'pwsh' ? of.windows : of.unix;
  test(`pasted into ${shell}`, () => {
    test.setTimeout(180_000); // PowerShell starts slowly on a busy machine
    test.skip(!have(shell), `${shell} is not installed`);
    const at = join(top, shell), home = join(at, 'home'), seen = join(at, 'seen');
    mkdirSync(home, { recursive: true });
    const dir = project(at, NAME);
    const run = (line: string, cwd = join(dir, 'deep/er')) => {
      const done = spawnSync(shell, [...args, '-c', line], { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, SEEN: seen, PATH: `${bin}:${process.env.PATH}` } });
      const [from, holds, ...given] = existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n') : [];
      rmSync(seen, { force: true });
      return { ...done, from, holds, given };
    };
    const watched = run(lines(watchLines(VERSION)));
    expect(watched.given, watched.stderr).toEqual(['--ignore-scripts', `gource-online@${VERSION}`, dir]);
    expect(watched.from!.startsWith(at), 'npx starts outside the project').toBe(false);
    expect(watched.holds, 'and finds only the empty package of its own folder').toBe('package.json');

    const file = (n = '') => join(home, 'Downloads', `${NAME}${n}.gitlog`);
    const saved = run(lines(saveLines(VERSION, NEXT)));
    expect(saved.given.slice(2), saved.stderr).toEqual(['--output', file(), dir]);
    // The path and the address are each alone on their line, so a terminal can link them.
    expect(saved.stdout.replaceAll('\r', '')).toMatch(/Your file:\n[^\n]+\.gitlog\n\nUpload it here:\nhttps:\/\/example\.test\/account#uploads\n$/);
    expect(saved.stdout).toContain(`\n${file()}\n`);
    writeFileSync(file(), 'mine');
    expect(run(lines(saveLines(VERSION, NEXT))).given[3]).toBe(file(' (2)'));
    const alone = run(lines(gitLines(NEXT)));
    expect(readFileSync(file(' (3)'), 'utf8'), alone.stderr).toMatch(/^user:Ada\n\d+\nm1:/);
    expect(readFileSync(file(), 'utf8'), 'an existing file is never replaced').toBe('mine');

    // A link to nothing is a taken name too: Git would write through it.
    symlinkSync(join(at, 'elsewhere'), file(' (4)'));
    expect(run(lines(gitLines(NEXT))).stdout).toContain(file(' (5)'));
    expect(existsSync(join(at, 'elsewhere'))).toBe(false);

    // Outside a project: one sentence, nothing run, nothing written.
    const out = join(at, 'out'); mkdirSync(out);
    for (const line of [watchLines(VERSION), saveLines(VERSION, NEXT), gitLines(NEXT)]) {
      const lost = run(lines(line), out);
      expect(lost.stdout).toMatch(/^Go to your project folder first, then paste this again\.\r?\n$/);
      expect(lost.from).toBeUndefined();
    }
    expect(readdirSync(out)).toEqual([]);
    expect(readdirSync(join(home, 'Downloads'))).toHaveLength(5);
    expect(readFileSync(join(dir, 'package.json'), 'utf8'), 'the project is left as it was').toBe('{"name":"mine"}');
    expect(execFileSync('git', ['-C', dir, 'status', '--short'], { encoding: 'utf8' })).toBe('');
  });
}

test('no temporary folder means nothing runs in the project', () => {
  const dir = project(join(top, 'full'), 'atlas'), none = join(top, 'none'); mkdirSync(none);
  writeFileSync(join(none, 'mktemp'), '#!/bin/sh\nexit 1\n'); chmodSync(join(none, 'mktemp'), 0o755);
  const seen = join(top, 'never');
  const done = spawnSync('sh', ['-c', watchLines(VERSION).unix], { cwd: dir, env: { ...process.env, SEEN: seen, PATH: `${none}:${bin}:${process.env.PATH}` } });
  expect(done.status).not.toBe(0);
  expect(existsSync(seen)).toBe(false);
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{"name":"mine"}');
});

test('PowerShell: no temporary folder, or one it cannot write, means nothing runs in the project', () => {
  test.setTimeout(120_000);
  test.skip(!have('pwsh') || process.getuid?.() === 0, 'PowerShell is not installed, or root ignores the locked folder');
  const dir = project(join(top, 'psfull'), 'atlas'), seen = join(top, 'psnever');
  const locked = join(top, 'locked'); mkdirSync(locked, { mode: 0o500 });
  for (const [tmp, shadow] of [[locked, ''], [tmpdir(), "function Set-Content { [CmdletBinding()] param([Parameter(ValueFromPipeline)]$v, $p) process { Write-Error 'no space' } }; "]] as const) {
    const done = spawnSync('pwsh', ['-NoProfile', '-c', `${shadow}try { ${watchLines(VERSION).windows} } catch { }; $PWD.ProviderPath`],
      { cwd: dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, SEEN: seen, PATH: `${bin}:${process.env.PATH}` } });
    expect(existsSync(seen), done.stderr).toBe(false);
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{"name":"mine"}');
    expect(done.stdout.trim().endsWith(dir), `back where it started: ${done.stdout}`).toBe(true);
  }
});

test('a line is one line, with nothing to replace and no consent given ahead', () => {
  for (const { unix, windows } of [watchLines(VERSION), saveLines(VERSION, NEXT), gitLines(NEXT)]) {
    expect(unix.split("'"), 'one quoted argument').toHaveLength(3);
    for (const line of [unix, windows]) expect(line).not.toMatch(/[\n\r]|\/path\/|<[a-z-]+>|(?:^| )(?:-y|--yes)\b/);
  }
});

test('both READMEs show the line the code makes, at this version', () => {
  const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');
  const { version } = JSON.parse(read('apps/cli/package.json')) as { version: string };
  for (const readme of ['README.md', 'apps/cli/README.md']) for (const line of Object.values(watchLines(version))) expect(read(readme)).toContain(`\n${line}\n`);
});

test('text a line cannot carry is refused, never written into it', () => {
  for (const bad of ['$(id)', '`id`', '"; id; "', "'; id; '", 'a\\', 'a\nid', '\u2019; id', '']) {
    expect(() => watchLines(`1.2.3${bad || '\n'}`), JSON.stringify(bad)).toThrow(TypeError);
    expect(() => saveLines(`1.2.3${bad || '\n'}`, NEXT), JSON.stringify(bad)).toThrow(TypeError);
    for (const of of [gitLines, (next: typeof NEXT) => saveLines(VERSION, next)]) {
      expect(() => of({ ...NEXT, say: bad }), JSON.stringify(bad)).toThrow(TypeError);
      expect(() => of({ ...NEXT, url: `https://example.test/${bad || '\n'}` }), JSON.stringify(bad)).toThrow(TypeError);
    }
  }
  // A browser allows these in a host name, so a page's own address is checked too.
  expect(() => gitLines({ ...NEXT, url: `${new URL('https://a$(id).example.test/').origin}/` })).toThrow(TypeError);
  expect(() => gitLines({ ...NEXT, url: 'javascript:alert(1)' })).toThrow(TypeError);
});
