// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

// AI credits of one commit, for `gource-online pack`: the classifier of
// crates/gource-sources/src/classify.rs (registry v1) and the `ai=` field that
// crates/gource-sources/src/meta.rs writes, in JavaScript, because the packed
// file carries the marks and not the emails they are read from.
//
// The classifier reads the author identity and the `Co-authored-by` and
// `Made-with` trailers, and returns agent ids and models only. A name alone
// never matches (a person called "Claude" is a person), and a model is kept
// only in the bounded grammar of its agent, so no free text from a trailer
// reaches the file. test/ai.test.js holds the engine's own vectors and the
// registry table, so a change on either side fails a test.

/**
 * @typedef {'au' | 'co'} Kind  `au`: the agent is the author; `co`: it assisted
 * @typedef {{ kind: Kind, agent: string, model: string | null }} Credit
 * @typedef {{ id: string, emails: string[], logins: string[], madeWith: string[], model: 'none' | 'claude' | 'aider' }} Matcher
 */

/** Registry v1 (`AGENT_MATCHERS`), in registry order. */
export const REGISTRY_VERSION = 1;

/** @type {readonly Matcher[]} */
export const MATCHERS = [
  { id: 'claude', emails: ['noreply@anthropic.com'], logins: ['claude[bot]'], madeWith: [], model: 'claude' },
  { id: 'codex', emails: ['noreply@openai.com'], logins: ['chatgpt-codex-connector[bot]'], madeWith: [], model: 'none' },
  { id: 'copilot', emails: ['copilot@github.com'], logins: ['copilot-swe-agent[bot]', 'Copilot'], madeWith: [], model: 'none' },
  { id: 'cursor', emails: ['cursoragent@cursor.com'], logins: [], madeWith: ['Cursor'], model: 'none' },
  { id: 'aider', emails: ['aider@aider.chat'], logins: [], madeWith: [], model: 'aider' },
  { id: 'jules', emails: [], logins: ['google-labs-jules[bot]'], madeWith: [], model: 'none' },
  { id: 'devin', emails: ['devin@cognition.ai'], logins: ['devin-ai-integration[bot]'], madeWith: [], model: 'none' },
  { id: 'amp', emails: ['amp@ampcode.com'], logins: [], madeWith: [], model: 'none' },
  { id: 'openhands', emails: ['openhands@all-hands.dev'], logins: [], madeWith: [], model: 'none' },
  { id: 'amazon-q', emails: [], logins: ['amazon-q-developer[bot]'], madeWith: [], model: 'none' },
];

/** At most this many credits per commit (`MAX_SET_ENTRIES`). */
const MAX_CREDITS = 4;
/** Longest model kept (`MAX_MODEL`). */
const MAX_MODEL = 64;
/** Longest `ai=` field (`MAX_META_BYTES`). */
const MAX_FIELD = 512;

/** ASCII-only case folding, as Rust's `eq_ignore_ascii_case`. */
const fold = (/** @type {string} */ s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const same = (/** @type {string} */ a, /** @type {string} */ b) => fold(a) === fold(b);
/** Rust's `str::trim`: the Unicode White_Space property, which differs from JavaScript's `trim` (U+0085, U+FEFF). */
const TRIM = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
export const trim = (/** @type {string} */ s) => s.replace(TRIM, '');

/**
 * The login of `<digits>+<login>@users.noreply.github.com`.
 * @param {string} email
 */
function noreplyLogin(email) {
  const domain = '@users.noreply.github.com';
  if (email.length < domain.length || !same(email.slice(email.length - domain.length), domain)) return null;
  const local = email.slice(0, email.length - domain.length);
  const plus = local.indexOf('+');
  if (plus < 0) return null;
  const digits = local.slice(0, plus);
  const login = local.slice(plus + 1);
  return /^[0-9]+$/.test(digits) && login !== '' ? login : null;
}

/**
 * The matcher an identity belongs to: an exact email, a login in a noreply email, or a `[bot]` login as the name.
 * @param {string} name
 * @param {string} email
 */
function matchIdentity(name, email) {
  email = trim(email);
  name = trim(name);
  if (email !== '') {
    const m = MATCHERS.find((m) => m.emails.some((e) => same(e, email)));
    if (m) return m;
  }
  const login = noreplyLogin(email);
  if (login !== null) {
    const m = MATCHERS.find((m) => m.logins.some((l) => same(l, login)));
    if (m) return m;
  }
  return MATCHERS.find((m) => m.logins.some((l) => l.endsWith('[bot]') && same(l, name))) ?? null;
}

/**
 * `Name <email>`, or `Name email@host` without brackets.
 * @param {string} value
 */
function splitNameEmail(value) {
  const lt = value.lastIndexOf('<');
  if (lt >= 0) {
    let email = trim(value.slice(lt + 1));
    if (email.endsWith('>')) email = trim(email.slice(0, -1));
    return { name: trim(value.slice(0, lt)), email };
  }
  const space = value.lastIndexOf(' ');
  if (space >= 0 && value.slice(space + 1).includes('@')) {
    return { name: trim(value.slice(0, space)), email: value.slice(space + 1) };
  }
  return { name: value, email: '' };
}

/** `[A-Z][a-z]{1,15}`, except `Code`. @param {string} word */
const isFamily = (word) => /^[A-Z][a-z]{1,15}$/.test(word) && word !== 'Code';
/** `[0-9]+(\.[0-9]+)*` @param {string} word */
const isVersion = (word) => /^[0-9]+(?:\.[0-9]+)*$/.test(word);

/** @param {string} name */
export function isClaudeModel(name) {
  if (!name.startsWith('Claude ')) return false;
  const words = name.slice('Claude '.length).split(' ');
  if (words.length === 1) return isFamily(words[0]);
  if (words.length === 2) return (isFamily(words[0]) && isVersion(words[1])) || (isVersion(words[0]) && isFamily(words[1]));
  return false;
}

/** @param {string} model */
export function isAiderModel(model) {
  return /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:-]+)?$/.test(model);
}

/**
 * @param {Matcher['model']} grammar
 * @param {string} name
 */
function extractModel(grammar, name) {
  name = trim(name);
  if (name.length > MAX_MODEL || !/^[\x00-\x7f]*$/.test(name)) return null;
  if (grammar === 'claude') return isClaudeModel(name) ? name : null;
  if (grammar === 'aider') {
    if (!same(name.slice(0, 7), 'aider (') || !name.endsWith(')') || name.length < 8) return null;
    const inner = name.slice(7, -1);
    return isAiderModel(inner) ? inner : null;
  }
  return null;
}

/** @param {Credit} a @param {Credit} b */
function canonicalOrder(a, b) {
  const rank = (/** @type {Credit} */ c) => (c.kind === 'au' ? 0 : 1);
  const index = (/** @type {Credit} */ c) => MATCHERS.findIndex((m) => m.id === c.agent);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (index(a) !== index(b)) return index(a) - index(b);
  if (a.model === b.model) return 0;
  if (a.model === null) return -1;
  if (b.model === null) return 1;
  return a.model < b.model ? -1 : 1;
}

/**
 * Unique, a bare entry dropped beside the same kind and agent with a model, agent authors first, in registry order,
 * then by model; at most 4.
 * @param {Credit[]} credits
 */
function canonicalize(credits) {
  const sorted = [...credits].sort(canonicalOrder);
  /** @type {Credit[]} */
  const out = [];
  for (const c of sorted) {
    const last = out.at(-1);
    if (last && last.kind === c.kind && last.agent === c.agent && last.model === c.model) continue;
    out.push(c);
  }
  for (let i = 0; i + 1 < out.length; ) {
    if (out[i].model === null && out[i].kind === out[i + 1].kind && out[i].agent === out[i + 1].agent) out.splice(i, 1);
    else i++;
  }
  return out.slice(0, MAX_CREDITS);
}

/**
 * What the classifier reads about one commit, as strings (tests and callers without bytes). Nothing of it is written:
 * only the credits it yields.
 * @typedef {object} Signals
 * @property {string} name      the author's name as shown (`%aN`, after .mailmap)
 * @property {string} rawName   the author's name as recorded (`%an`)
 * @property {string} email     the author's email as recorded (`%ae`)
 * @property {string} committer       the committer's name (`%cn`), only checked for a broken line
 * @property {string} committerEmail  the committer's email (`%ce`), only checked for a broken line
 * @property {string[]} trailers `Key: value` pieces (`Co-authored-by`, `Made-with`)
 */

/**
 * @param {Signals} signals
 * @returns {Credit[] | null}
 */
export function classify({ name, rawName, email, committer, committerEmail, trailers }) {
  const meta = Buffer.from([rawName, email, committer, committerEmail, trailers.join('\x1f')].join('\x1f'), 'utf8');
  return classifyMeta(meta, name);
}

// ignoreBOM: a leading U+FEFF stays, as in Rust's from_utf8.
const strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const lossy = new TextDecoder('utf-8', { ignoreBOM: true });

/** @param {Uint8Array} bytes */
function text(bytes) {
  try {
    return strict.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Splits `bytes` at every `byte`.
 * @param {Uint8Array} bytes
 * @param {number} byte
 */
function split(bytes, byte) {
  /** @type {Uint8Array[]} */
  const out = [];
  let start = 0;
  for (let i = bytes.indexOf(byte); i >= 0; i = bytes.indexOf(byte, start)) {
    out.push(bytes.subarray(start, i));
    start = i + 1;
  }
  out.push(bytes.subarray(start));
  return out;
}

/**
 * The credits of one commit, canonical, from its meta bytes: author name, author email, committer name, committer
 * email and the trailers, joined by 0x1f, as the engine's `m1:` line holds them before its 0x1e (`classify_meta` in
 * crates/gource-sources/src/git.rs). Like the engine, everything from the first 0x1e on is ignored, a trailer that is
 * not UTF-8 is skipped, and null means a broken line (fewer than five pieces, an identity with a control character, an
 * email with white space, a trailer without `:`): the commit then carries no marks.
 * @param {Uint8Array} meta
 * @param {string} name  the author's name as shown (`%aN`), for the .mailmap rule
 * @returns {Credit[] | null}
 */
export function classifyMeta(meta, name) {
  const rs = meta.indexOf(0x1e);
  const pieces = split(rs >= 0 ? meta.subarray(0, rs) : meta, 0x1f);
  if (pieces.length < 5) return null;
  const [an, ae, cn, ce, ...trailers] = pieces;
  const control = (/** @type {Uint8Array} */ b) => b.some((x) => x < 0x20);
  const space = (/** @type {Uint8Array} */ b) => b.some((x) => x === 0x20 || x === 0x09 || x === 0x0a || x === 0x0c || x === 0x0d);
  if ([an, ae, cn, ce].some(control) || space(ae) || space(ce)) return null;
  /** @type {{ key: string, value: string }[]} */
  const parsed = [];
  for (const piece of trailers) {
    if (piece.length === 0) continue;
    const colon = piece.indexOf(0x3a);
    if (colon < 0) return null;
    const key = text(piece.subarray(0, colon));
    const value = text(piece.subarray(colon + 1));
    if (key !== null && value !== null) parsed.push({ key, value });
  }
  /** @type {Credit[]} */
  const credits = [];
  const author = matchIdentity(text(an) ?? '', text(ae) ?? '');
  if (author) credits.push({ kind: 'au', agent: author.id, model: null });
  for (const trailer of parsed) {
    const key = trim(trailer.key);
    const value = trim(trailer.value);
    /** @type {Matcher | null} */
    let matcher = null;
    /** @type {string | null} */
    let model = null;
    if (same(key, 'co-authored-by')) {
      const identity = splitNameEmail(value);
      matcher = matchIdentity(identity.name, identity.email);
      if (matcher) model = extractModel(matcher.model, identity.name);
    } else if (same(key, 'made-with')) {
      matcher = MATCHERS.find((m) => m.madeWith.some((v) => same(v, value))) ?? null;
    }
    if (!matcher) continue;
    if (author && author.id === matcher.id) {
      // Agent beats Assist: the trailer only lends its model.
      const agent = credits[0];
      if (model !== null && (agent.model === null || model < agent.model)) agent.model = model;
      continue;
    }
    credits.push({ kind: 'co', agent: matcher.id, model });
  }
  let out = canonicalize(credits);
  // An agent identity that a .mailmap renamed into a person: the person is credited, not replaced.
  if (lossy.decode(an) !== name && out.some((c) => c.kind === 'au')) {
    out = canonicalize(out.map((c) => ({ ...c, kind: /** @type {Kind} */ ('co') })));
  }
  return out;
}

/**
 * Percent-encodes what an `ai` component may not hold: `%`, `;`, `|`, `=`, `:`, `,` and control characters.
 * @param {string} s
 */
function escape(s) {
  let out = '';
  for (const c of s) {
    const code = /** @type {number} */ (c.codePointAt(0));
    if ('%;|=:,'.includes(c) || code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      for (const byte of Buffer.from(c, 'utf8')) out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * The `ai=` field for `credits` (canonical), or '' without any: `ai=co:claude:Claude Opus 5.5,au:cursor`. Trailing
 * credits are left out until it fits 512 bytes.
 * @param {Credit[]} credits
 */
export function aiField(credits) {
  let out = '';
  for (const c of credits.slice(0, MAX_CREDITS)) {
    const next = `${out === '' ? 'ai=' : ','}${c.kind}:${escape(c.agent)}${c.model ? `:${escape(c.model)}` : ''}`;
    if (Buffer.byteLength(out + next) > MAX_FIELD) break;
    out += next;
  }
  return out;
}
