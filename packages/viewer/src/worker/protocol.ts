// SPDX-License-Identifier: GPL-3.0-or-later

// Messages between the page and parser.worker.ts.

import type { LiveRequestForm } from '@gource-online/protocol';
import type { LivePageStatus } from './live-source';

export type { LivePageStatus } from './live-source';

/** Where the log (a custom log, or git log output) comes from. */
export type LogSource =
  /**
   * Absolute URL (`/api/jobs/:id/log`, a `?log=` deep link), or `mock:` for a fabricated log.
   * `fetch` narrows the request: the player passes the handoff protocol's `PLAYER_LOG_FETCH`.
   */
  | { kind: 'url'; url: string; fetch?: LogFetch }
  /** A file the user opened or dropped on the page. */
  | { kind: 'file'; file: Blob; name: string }
  /**
   * A live event's log (viewer#252), polled from the live API `url` with the secret `key`, in the request body by
   * default. The key goes to that URL only, in each poll, and never into a link, a message to another page or a log.
   */
  | { kind: 'live'; url: string; key: string; form?: LiveRequestForm };

/** The request settings a page may set for a log URL (structured-cloneable, unlike `RequestInit`). */
export interface LogFetch {
  credentials?: RequestCredentials;
  referrerPolicy?: ReferrerPolicy;
  redirect?: RequestRedirect;
}

export type ToWorker =
  | {
      type: 'start';
      source: LogSource;
      /** Mock mode: no wasm; batches are whole custom-log lines. */
      mock: boolean;
    }
  | { type: 'cancel' };

export type FromWorker =
  /** An encoded batch for GourceApp.append_batch; `batch` is transferred. */
  | { type: 'batch'; batch: ArrayBuffer; commits: number; bytes: number }
  /** Bytes arrived without completing a batch. */
  | { type: 'progress'; commits: number; bytes: number }
  | {
      type: 'done';
      commits: number;
      bytes: number;
      skipped: number;
      /** `git`: the output of Gource's git log command; `custom`: a custom log. */
      format: 'custom' | 'git';
    }
  | { type: 'error'; code: 'engine_missing' | 'log_failed' | 'parse_failed'; message: string }
  | { type: 'cancelled' }
  // A live event's source only:
  /** A page was taken; its batch (if it had items) came just before. */
  | { type: 'live-page'; page: LivePageStatus }
  /** Start over: the page drops the log (`begin_log`), batches of the new epoch follow. */
  | { type: 'live-reset'; epoch: number; reason: 'epoch' | 'gap' }
  /** A poll failed; the next goes after `waitMs`. `since` (unix ms): when the run of errors began. */
  | { type: 'live-retry'; attempt: number; waitMs: number; since: number; status: number | null }
  /** `404`: the event is unavailable; polling stopped for good. */
  | { type: 'live-unavailable' };
