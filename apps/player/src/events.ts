// SPDX-License-Identifier: GPL-3.0-or-later

// How playback went, for the page that opened or embeds the player (the protocol's `event` message):
// a log opened, playback started and ended, a recording started, finished or failed. Counts and sizes
// only, never a name, a path or the log. Only a page at one of the build's sender origins hears it,
// and that page decides whether to count it. With no such page (a link opened on its own,
// `npx gource-online`) nothing goes anywhere. The player makes no request for it.

import { parsePlayerMessage, playerMessage, sizeBucket, type AnalyticsEvent, type PlayerMessage, type PropValue } from '@gource-online/protocol';
import type { EngineStatus } from '@gource-online/viewer';

export type Track = (event: AnalyticsEvent, props?: Record<string, PropValue>) => void;

/** How long `playback_started` samples the frame rate, and how often. */
export const FPS_SAMPLE_MS = 5000;
const FPS_EVERY_MS = 500;

export interface SenderEvents {
  track: Track;
  /** The replay on screen reached its end (`replay-ended`). */
  ended(): void;
  /** From now on only `origin`, one of the allowed ones, hears the events: the origin a handoff came from. */
  only(origin: string): void;
}

/**
 * Posts each event to `sender`, with each allowed origin in turn as `targetOrigin`: the browser delivers it only
 * at the sender's own, so a page at any other origin never hears it. No sender or no allowed origin: nothing.
 * An event the protocol would refuse is never sent.
 */
export function senderEvents(sender: Window | null, senders: readonly string[]): SenderEvents {
  let targets = sender ? senders : [];
  const post = (message: PlayerMessage) => {
    const parsed = parsePlayerMessage(message);
    if (!sender || !parsed || !('message' in parsed)) return;
    for (const origin of targets) {
      try {
        sender.postMessage(message, origin);
      } catch {
        // A page that is gone hears nothing; playback goes on.
      }
    }
  };
  return {
    track: (event, props = {}) => post(playerMessage({ type: 'event', event, props })),
    ended: () => post(playerMessage({ type: 'replay-ended' })),
    only: (origin) => {
      if (targets.includes(origin)) targets = [origin];
    },
  };
}

/** A count to two significant figures (1234 → 1200), so an exact commit count never identifies a log. */
export function roughCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (count < 100) return Math.round(count);
  const unit = 10 ** (Math.floor(Math.log10(count)) - 1);
  return Math.round(count / unit) * unit;
}

/** A failure's code as an event may carry it: a short snake_case code, else `internal`. */
export function failureCode(code: unknown): string {
  return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'internal';
}

/** The events of one log, each at most once. `from`: by link, handed over by a page, or a local file. */
export class PlaybackEvents {
  private readonly startedAt = performance.now();
  private opened = false;
  private ended = false;
  private passes: () => number = () => 0;
  private covered = false;
  private ignoredPasses = 0;
  private completed = false;
  private shownAt: number | null = null;
  private sampler: number | undefined;
  private readonly fps: number[] = [];

  constructor(
    private readonly track: Track,
    private readonly from: 'url' | 'message' | 'file',
  ) {}

  /** The whole log is read. */
  loaded(bytes: number, commits: number): void {
    if (this.opened || this.ended) return;
    this.opened = true;
    this.track('log_opened', { source: this.from, log_size: sizeBucket(bytes), commits: roughCount(commits) });
  }

  /** The viewer is on screen: the time it took, then the median frame rate over its first seconds. */
  shown(status: () => EngineStatus | null, passes: () => number): void {
    if (this.shownAt !== null || this.ended) return;
    this.passes = passes;
    const shownAt = performance.now();
    this.shownAt = shownAt;
    this.sampler = window.setInterval(() => {
      const fps = status()?.fps;
      if (typeof fps === 'number' && Number.isFinite(fps)) this.fps.push(fps);
      if (performance.now() - shownAt >= FPS_SAMPLE_MS) this.started(shownAt);
    }, FPS_EVERY_MS);
  }

  /** The live canvas may keep advancing behind the recording dialog. Read
   * directly at each boundary so neither short logs nor loops depend on polling. */
  recordDialog(open: boolean): void {
    if (this.ended || this.covered === open) return;
    const passes = this.passes();
    if (open) this.completed ||= passes > this.ignoredPasses;
    else this.ignoredPasses = passes;
    this.covered = open;
  }

  /** The log stops playing: another log, back to the start screen, or the page goes away. */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    const shownAt = this.shownAt;
    if (shownAt === null) return;
    this.shownAt = null;
    if (this.sampler !== undefined) this.started(shownAt);
    const completed = this.opened && (this.completed || (!this.covered && this.passes() > this.ignoredPasses));
    this.track('playback_ended', { watched_s: Math.round((performance.now() - shownAt) / 1000), completed });
  }

  private started(shownAt: number): void {
    window.clearInterval(this.sampler);
    this.sampler = undefined;
    const props: Record<string, number> = { first_frame_ms: Math.round(shownAt - this.startedAt) };
    const sorted = [...this.fps].sort((a, b) => a - b);
    if (sorted.length) props.fps_p50_5s = sorted[Math.floor(sorted.length / 2)]!;
    this.track('playback_started', props);
  }
}
