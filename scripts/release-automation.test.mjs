// SPDX-License-Identifier: GPL-3.0-or-later
// The release's automated steps: a merged release pull request tags itself (tag-release.sh), the release workflow
// publishes only from a v tag, and latest follows a pre-release only once the registry serves it (promote-npm.sh).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const NAME = 'joe-byounghern-kim';
const EMAIL = '9066602+joe-byounghern-kim@users.noreply.github.com';
const REPO = 'joe-byounghern-kim/gource-online';

const scratch = () => mkdtempSync(join(process.env.JCODE_SCRATCH_DIR ?? tmpdir(), 'gource-release-auto-'));
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const as = (name, email) => ['-c', `user.name=${name}`, '-c', `user.email=${email}`];

function writeVersion(dir, version) {
  const files = {
    'Cargo.toml': `[workspace.package]\nversion = "${version}"\n`,
    'apps/player/package.json': JSON.stringify({ version }),
    'apps/cli/package.json': JSON.stringify({ version }),
    'packages/protocol/package.json': JSON.stringify({ name: '@gource-online/protocol', version }),
    'skills/gource-online/SKILL.md': `Run \`npx -y gource-online@${version}\`.\n`,
  };
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}

function fakeBin(dir, name, body) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
}

/**
 * A public repository with v0.1.0 tagged and a release pull request for 0.2.0 merged into main. `release` overrides
 * the release commit's author, subject or branch; `drift` adds a file to main after the merge's tree was taken.
 */
function fixture({ author = [NAME, EMAIL], subject = 'Gource Online 0.2.0', branch = 'release/v0.2.0', drift = false, headRepo = REPO } = {}) {
  const dir = scratch();
  const origin = join(dir, 'origin.git');
  const work = join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', work);
  mkdirSync(join(work, 'scripts'));
  copyFileSync(join(root, 'scripts/check-versions.mjs'), join(work, 'scripts/check-versions.mjs'));
  copyFileSync(join(root, 'scripts/tag-release.sh'), join(work, 'scripts/tag-release.sh'));
  writeVersion(work, '0.1.0');
  git(work, 'add', '-A');
  git(work, ...as(NAME, EMAIL), 'commit', '-q', '-m', 'Gource Online 0.1.0');
  git(work, ...as(NAME, EMAIL), 'tag', '-a', 'v0.1.0', '-m', 'Gource Online 0.1.0');
  git(work, 'switch', '-q', '-c', branch);
  writeVersion(work, '0.2.0');
  git(work, 'add', '-A');
  git(work, ...as(...author), 'commit', '-q', '-m', subject);
  const head = git(work, 'rev-parse', 'HEAD');
  git(work, 'switch', '-q', 'main');
  git(work, ...as('GitHub', 'noreply@github.com'), 'merge', '-q', '--no-ff', '-m', 'Merge pull request #7', branch);
  if (drift) {
    writeFileSync(join(work, 'extra.txt'), 'not reviewed\n');
    git(work, 'add', '-A');
    git(work, ...as('GitHub', 'noreply@github.com'), 'commit', '-q', '--amend', '--no-edit');
  }
  const merge = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '-q', origin, 'main', branch, 'refs/tags/v0.1.0');
  const checkout = join(dir, 'checkout');
  git(dir, 'clone', '-q', '--branch', 'main', origin, checkout);
  const pulls = [{ number: 7, merged_at: '2026-12-07T00:00:00Z', merge_commit_sha: merge, base: { ref: 'main' }, head: { ref: branch, sha: head, repo: { full_name: headRepo } } }];
  writeFileSync(join(dir, 'pulls.json'), JSON.stringify(pulls));
  // release.yml's runs on a tag: the fake answers the count the script's --jq asks for.
  writeFileSync(join(dir, 'runs.txt'), '1\n');
  fakeBin(join(dir, 'bin'), 'gh', `echo "$*" >> "${join(dir, 'gh.log')}"
case "$1 $2" in
  "api repos/${REPO}/actions/workflows/release.yml/runs?head_sha="*) cat "${join(dir, 'runs.txt')}" ;;
  "api repos/${REPO}/commits/"*) cat "${join(dir, 'pulls.json')}" ;;
  "workflow run") [ ! -f "${join(dir, 'dispatch-fails')}" ] || exit 1 ;;
  *) exit 9 ;;
esac`);
  return { dir, origin, checkout, merge, head };
}

function tagRelease(f, sha = f.merge) {
  return spawnSync('bash', ['scripts/tag-release.sh', sha], {
    cwd: f.checkout,
    encoding: 'utf8',
    env: { ...gitEnv, PATH: `${join(f.dir, 'bin')}:${process.env.PATH}`, GITHUB_REPOSITORY: REPO, TAG_RELEASE_WAIT: '0' },
  });
}
const ghLog = (f) => { try { return readFileSync(join(f.dir, 'gh.log'), 'utf8'); } catch { return ''; } };
const remoteTag = (f, tag) => spawnSync('git', ['--git-dir', f.origin, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { encoding: 'utf8', env: gitEnv }).stdout.trim();

test('a merged release pull request is tagged once, as the maintainer, and its release is started on the tag', () => {
  const f = fixture();
  try {
    const run = tagRelease(f);
    assert.equal(run.status, 0, run.stderr);
    const tag = remoteTag(f, 'v0.2.0');
    assert.ok(tag, 'the tag reached the repository');
    assert.equal(git(f.checkout, '--git-dir', f.origin, 'cat-file', '-t', tag), 'tag', 'an annotated tag');
    assert.equal(git(f.checkout, '--git-dir', f.origin, 'rev-parse', 'v0.2.0^{commit}'), f.merge);
    assert.match(git(f.checkout, '--git-dir', f.origin, 'cat-file', '-p', tag), new RegExp(`^tagger ${NAME} <${EMAIL.replace(/[+.]/g, '\\$&')}>`, 'm'));
    assert.match(ghLog(f), /^workflow run release\.yml --repo joe-byounghern-kim\/gource-online --ref v0\.2\.0 -f dry_run=false$/m);
    // A re-run on the same commit, release.yml having run on the tag: nothing more.
    const again = tagRelease(f);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /release\.yml has run on it/);
    assert.equal(ghLog(f).match(/workflow run/g).length, 1, 'the release is started once');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('a re-run after the tag was pushed but release.yml was not started starts it, once', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'dispatch-fails'), '');
    const first = tagRelease(f);
    assert.notEqual(first.status, 0, 'the dispatch failed');
    assert.ok(remoteTag(f, 'v0.2.0'), 'but the tag was pushed');
    rmSync(join(f.dir, 'dispatch-fails'));
    writeFileSync(join(f.dir, 'runs.txt'), '0\n');
    const rerun = tagRelease(f);
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(rerun.stdout, /never ran on it: starting it/);
    assert.equal(ghLog(f).match(/^workflow run release\.yml --repo joe-byounghern-kim\/gource-online --ref v0\.2\.0 -f dry_run=false$/gm).length, 2);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('a later push whose version is already tagged elsewhere is not a release', () => {
  const f = fixture();
  try {
    assert.equal(tagRelease(f).status, 0);
    writeFileSync(join(f.checkout, 'NOTES.md'), 'a later change\n');
    git(f.checkout, 'add', '-A');
    git(f.checkout, ...as(NAME, EMAIL), 'commit', '-q', '-m', 'docs: a later change');
    git(f.checkout, 'push', '-q', 'origin', 'main');
    const before = ghLog(f);
    const run = tagRelease(f, git(f.checkout, 'rev-parse', 'HEAD'));
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /v0\.2\.0 already exists: [0-9a-f]{40} is not a release/);
    assert.equal(ghLog(f), before, 'no API call, no dispatch');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

for (const [what, options, reason] of [
  ['a branch other than release/v<version>', { branch: 'fix/release-0.2.0' }, /not joe-byounghern-kim\/gource-online:release\/v0\.2\.0/],
  ['a pull request from a fork, even from release/v<version>', { headRepo: 'someone/gource-online' }, /is someone\/gource-online:release\/v0\.2\.0, not/],
  ['another author', { author: ['Someone', 'someone@example.com'] }, /maintainer's identity/],
  ['another title', { subject: 'Bump the version' }, /release title/],
  ['a main whose tree is not the pull request\'s', { drift: true }, /tree differs/],
]) {
  test(`nothing is tagged for ${what}`, () => {
    const f = fixture(options);
    try {
      const run = tagRelease(f);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, reason);
      assert.equal(remoteTag(f, 'v0.2.0'), '', 'no tag');
      assert.doesNotMatch(ghLog(f), /workflow run/, 'no release started');
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
}

test('nothing is tagged when the push merged no pull request', () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, 'pulls.json'), '[]');
    const run = tagRelease(f);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /not the merge of one pull request/);
    assert.equal(remoteTag(f, 'v0.2.0'), '');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

function npmFixture(version, { served, provenance = 'https://slsa.dev/provenance/v1', latest = '0.2.0-beta.5' } = {}) {
  const dir = scratch();
  mkdirSync(join(dir, 'out/apps/cli'), { recursive: true });
  const protocol = join(dir, `out/gource-online-protocol-${version}.tgz`);
  const cli = join(dir, `out/apps/cli/gource-online-${version}.tgz`);
  writeFileSync(protocol, 'protocol tarball');
  writeFileSync(cli, 'cli tarball');
  const integrity = (p) => `sha512-${createHash('sha512').update(readFileSync(p)).digest('base64')}`;
  const views = served ?? { '@gource-online/protocol': integrity(protocol), 'gource-online': integrity(cli) };
  for (const [name, value] of Object.entries(views)) {
    writeFileSync(join(dir, `${name.replace('/', '_')}.json`), JSON.stringify({ 'dist.integrity': value, 'dist.attestations.provenance.predicateType': provenance }));
  }
  fakeBin(join(dir, 'bin'), 'npm', `echo "$*" >> "${join(dir, 'npm.log')}"
case "$1" in
  view) if [ "$3" = dist-tags.latest ]; then echo "${latest}"; else pkg="\${2%@*}"; cat "${dir}/\${pkg/\\//_}.json"; fi ;;
  dist-tag) ;;
  *) exit 9 ;;
esac`);
  const run = () => spawnSync('bash', [join(root, 'scripts/promote-npm.sh'), join(dir, 'out'), version], {
    encoding: 'utf8', env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, PROMOTE_WAIT: '0' },
  });
  const log = () => { try { return readFileSync(join(dir, 'npm.log'), 'utf8'); } catch { return ''; } };
  return { dir, run, log };
}

test('latest follows a pre-release, the protocol first, once the registry serves both tarballs with provenance', () => {
  const f = npmFixture('0.2.0-beta.6');
  try {
    const run = f.run();
    assert.equal(run.status, 0, run.stderr);
    const tags = f.log().split('\n').filter((l) => l.startsWith('dist-tag add'));
    assert.deepEqual(tags, ['dist-tag add @gource-online/protocol@0.2.0-beta.6 latest', 'dist-tag add gource-online@0.2.0-beta.6 latest']);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('latest does not move when the registry serves another tarball', () => {
  const f = npmFixture('0.2.0-beta.6', { served: { '@gource-online/protocol': 'sha512-other', 'gource-online': 'sha512-other' } });
  try {
    const run = f.run();
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /another tarball/);
    assert.doesNotMatch(f.log(), /dist-tag add/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('latest does not move without provenance, and the manual commands are printed', () => {
  const f = npmFixture('0.2.0-beta.6', { provenance: null });
  try {
    const run = f.run();
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /no provenance/);
    assert.match(run.stderr, /npm dist-tag add @gource-online\/protocol@0\.2\.0-beta\.6 latest\n {2}npm dist-tag add gource-online@0\.2\.0-beta\.6 latest/);
    assert.doesNotMatch(f.log(), /dist-tag add/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

for (const [latest, why] of [['1.0.0', 'a stable version is latest'], ['0.1.0', 'a stable version is latest, even a lower one'], ['0.2.0-beta.7', 'latest is a later pre-release'], ['0.2.0-beta.6', 'latest is this version']]) {
  test(`a pre-release does not take latest when ${why}`, () => {
    const f = npmFixture('0.2.0-beta.6', { latest });
    try {
      const run = f.run();
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, new RegExp(`latest stays ${latest.replace(/\./g, '\\.')}`));
      assert.doesNotMatch(f.log(), /dist-tag add/);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
}

test('a version without a pre-release part is left as publish-npm.sh tagged it', () => {
  const f = npmFixture('0.2.0');
  try {
    const run = f.run();
    assert.equal(run.status, 0, run.stderr);
    assert.equal(f.log(), '');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('the release workflow publishes only from a v tag, and moves latest last', () => {
  const workflow = read('.github/workflows/release.yml');
  const publish = workflow.slice(workflow.indexOf('\n  publish:\n'));
  assert.match(publish, /^ {4}if: \$\{\{ github\.ref_type == 'tag' && startsWith\(github\.ref_name, 'v'\) && \(github\.event_name == 'push' \|\| !inputs\.dry_run\) \}\}$/m);
  assert.match(publish, /^ {4}environment: release$/m);
  assert.match(workflow, /- name: The tag matches every package\n\s+if: \$\{\{ github\.ref_type == 'tag' \}\}\n\s+run: node scripts\/check-versions\.mjs --expect "\$GITHUB_REF_NAME"/);
  // npm trusted publishing manages dist-tags from npm 11.21.
  assert.equal(workflow.match(/npm install -g npm@\^11\.21\.0/g)?.length, 2);
  assert.ok(publish.indexOf('gh release create') < publish.indexOf('scripts/promote-npm.sh out'), 'latest moves after the release exists');
  // Immutable releases: every asset goes on a draft, which is then published.
  const create = publish.indexOf('gh release create "v$VERSION" $pre --draft ');
  assert.ok(create >= 0, 'the release is created as a draft');
  assert.ok(create < publish.indexOf('gh release edit "v$VERSION" --draft=false'));
  assert.ok(publish.trimEnd().endsWith('run: scripts/promote-npm.sh out "$VERSION"'), 'and is the last step');
  // The job that holds the credentials: every action pinned by commit, and no step output inside a run: script.
  for (const [, ref] of publish.matchAll(/uses: (\S+)/g)) assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `publish pins ${ref}`);
  for (const line of workflow.split('\n').filter((l) => /^\s+(- )?run: /.test(l))) assert.doesNotMatch(line, /\$\{\{\s*(needs|steps)\./, line);
  assert.match(publish, /^ {4}env:\n {6}VERSION: \$\{\{ needs\.player\.outputs\.version \}\}$/m);
});

test('the tag workflow runs on the public repository only, with the least it needs', () => {
  const workflow = read('.github/workflows/tag-release.yml');
  assert.match(workflow, /on:\n {2}push:\n {4}branches: \[main\]\n/);
  assert.match(workflow, /if: \$\{\{ github\.repository == 'joe-byounghern-kim\/gource-online' \}\}/);
  assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(workflow, /pull_request_target|secrets\./);
  assert.match(workflow, /run: scripts\/tag-release\.sh "\$GITHUB_SHA"/);
  for (const [, ref] of workflow.matchAll(/uses: (\S+)/g)) assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `tag-release pins ${ref}`);
  assert.match(read('scripts/tag-release.sh'), /gh workflow run release\.yml --repo "\$repo" --ref "\$tag" -f dry_run=false/);
});
