// SPDX-License-Identifier: GPL-3.0-or-later

// The supplemental avatar data of a log opened by link: the fragment's `avatars`
// URL (packages/protocol/src/player.ts), fetched beside the log under the same
// rules (no credentials, no referrer, no redirect) and read as the protocol's
// avatar data document. Whatever goes wrong, the log plays without avatars.

import { PLAYER_LOG_FETCH, PLAYER_MAX_AVATAR_DATA_BYTES, parsePlayerAvatarData, type PlayerAvatarEntry } from '@gource-online/protocol';
import type { AvatarSupplement } from './handoff';

/** A JSON response: `application/json`, with or without parameters such as the charset. */
const JSON_TYPE = /^application\/json\s*(?:;|$)/i;

/** The body as text, or null past `PLAYER_MAX_AVATAR_DATA_BYTES` or for bytes that are not UTF-8. */
async function boundedText(response: Response): Promise<string | null> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && Number(declared) > PLAYER_MAX_AVATAR_DATA_BYTES) {
    // Not read, and not left open either.
    void response.body?.cancel();
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > PLAYER_MAX_AVATAR_DATA_BYTES) {
      void reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The pairs `url` serves, or an empty list for a network error, another status or type, too many bytes or a bad document. */
async function readAvatarData(url: string, signal: AbortSignal): Promise<readonly PlayerAvatarEntry[]> {
  try {
    const response = await fetch(url, { ...PLAYER_LOG_FETCH, signal });
    if (response.status !== 200 || !JSON_TYPE.test(response.headers.get('Content-Type') ?? '')) {
      void response.body?.cancel();
      return [];
    }
    const text = await boundedText(response);
    return (text === null ? null : parsePlayerAvatarData(text)) ?? [];
  } catch {
    return [];
  }
}

/** Starts fetching the avatar data at `url`. `cancel` stops the fetch and settles `list` as empty if it had not resolved. */
export function fetchAvatarData(url: string): AvatarSupplement {
  const controller = new AbortController();
  let settle: (entries: readonly PlayerAvatarEntry[]) => void = () => {};
  const list = new Promise<readonly PlayerAvatarEntry[]>((resolve) => { settle = resolve; });
  void readAvatarData(url, controller.signal).then((entries) => settle(controller.signal.aborted ? [] : entries));
  return {
    list,
    cancel: () => {
      controller.abort();
      settle([]);
    },
  };
}
