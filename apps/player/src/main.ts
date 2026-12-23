// SPDX-License-Identifier: GPL-3.0-or-later

// The standalone Gource player (issue #122). It plays one log at a time,
// handed over by URL or postMessage (./handoff.ts) or opened from a local
// file, on the viewer screen: playback,
// options, recording and the AI statistics. It has no sign-in, no account
// and no paid features, and reads no cookies. It requests nothing but the
// log it plays, and the avatar data its link names; only the page that opened
// or embeds it hears how playback went (./events.ts).

import { LIVE_DISPLAY_FILE_CAP, PLAYER_AVATARS_LIMIT_MS, PLAYER_AVATARS_NOTICE_MS, playerShareUrl, playerUrl, type PlayerAvatarEntry } from '@gource-online/protocol';
import { EngineMissingError, LiveClock, LogLoader, loadEngine, loadGourceFont, parseStatus, type GourceApp, type LiveLoaderEvent } from '@gource-online/viewer';
import { isDefault } from '@gource-online/viewer/options';
import { ViewerScreen, type LiveView } from './screens/viewer';
import './styles.css';
import { messageHandoff, senderWindow, urlHandoff, type Handoff, type PlayerLog } from './handoff';
import { fetchAvatarData } from './avatar-data';
import { PlaybackEvents, senderEvents } from './events';
import { configurePlayerHost } from './host';
import type { PlayerConfig } from './headers';
import type { PlaybackState } from './playback';
import { downloadRequested } from './record/options';
import { logSource } from './record/source';
import { keepSettingsInMemory } from './saved-settings';
import { linkStyle, type StyleChoice } from './style-presets';
import { hostedSiteUrl, sourceUrl } from './build-info';
import { icon } from './dom';
import { mark, startScreen } from './start';
import { clearTestHook, exposeEngine } from './test-hooks';

declare const __PLAYER_CONFIG__: PlayerConfig;
/** The placeholder engine (`?mock=1`) exists in development and test builds only. */
declare const __PLAYER_MOCK__: boolean;

const CONFIG = __PLAYER_CONFIG__;
const BASE = import.meta.env.BASE_URL;
const MOCK = __PLAYER_MOCK__ && new URLSearchParams(window.location.search).has('mock');
/** Embedded in another page: keyboard focus stays where that page put it. */
const EMBEDDED = window.parent !== window;
const fontReady = loadGourceFont(`${BASE}fonts/FreeSans.ttf`);
/** The page that opened or embeds the player: the only one that may hand it a log, and hear how playback went. */
const sender = senderWindow(window);
const toSender = senderEvents(sender, CONFIG.senders);
configurePlayerHost({ track: toSender.track });

type State = 'idle' | 'waiting' | 'loading' | 'playing' | 'failed';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, string | boolean> = {}, ...children: Array<Node | string>): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** The player is free software: its licence, the exact source of this build and the third-party notices. */
function licenceNote(): HTMLElement {
  const source = sourceUrl();
  return el(
    'p',
    { className: 'player-licence' },
    'Free software under the ',
    el('a', { href: `${BASE}COPYING.txt`, target: '_blank', rel: 'noopener', textContent: 'GPL-3.0-or-later' }),
    '. ',
    ...(source ? [el('a', { href: source, target: '_blank', rel: 'noopener', textContent: 'Source code' }), ' · '] : []),
    el('a', { href: `${BASE}THIRD_PARTY_LICENSES.txt`, target: '_blank', rel: 'noopener', textContent: 'Third-party licences' }),
  );
}

const title = el('h1', { className: 'player-title', textContent: 'Gource player' });
const status = el('p', { className: 'player-status', role: 'status' });
const fileInput = el('input', { type: 'file', className: 'player-file-input', accept: '.log,.gitlog,.txt,text/plain' });
/** While a log loads or a page hands one over, the start screen is hidden: this opens a local file instead. */
const openLabel = el('label', { className: 'player-open btn btn-small' }, icon('upload'), 'Open a log file', fileInput);
const banner = el('p', { className: 'player-banner', role: 'alert', hidden: true });
/**
 * While a log that can already play waits for its avatar data: a reserved slot under the bar, laid out for the
 * whole of the loading state so nothing moves when it appears.
 */
const skipAvatars = el('button', { type: 'button', className: 'btn btn-small player-avatars-skip', textContent: 'Start without avatars' });
const avatarSlot = el('div', { className: 'player-avatars', role: 'status' },
  el('span', { className: 'player-avatars-text', textContent: 'Loading avatars…' }), skipAvatars);
avatarSlot.dataset.shown = 'false';
const start = startScreen({ site: hostedSiteUrl(CONFIG.senders), embedded: EMBEDDED, licence: licenceNote(), open: () => fileInput.click() });
const empty = start.el;
// Shown only once the player knows no log is coming (setState), so a log by link or by a page never flashes it.
empty.hidden = true;
/** The start screen: open a file, wait for a page's log, or say what went wrong. The viewer replaces it while a log plays. */
const main = el(
  'main',
  { className: 'player' },
  el('header', { className: 'player-bar' }, el('div', { className: 'player-brand' }, mark(), title), status, openLabel),
  avatarSlot,
  banner,
  empty,
);
document.getElementById('app')!.replaceWith(main);

interface Run {
  handedOver: boolean;
  viewer: ViewerScreen;
  loader: LogLoader | null;
  cancelled: boolean;
  /** The viewer is on screen. */
  shown: boolean;
  events: PlaybackEvents;
  /** Stops waiting for the log's avatar data, if it still waits. */
  dropAvatars: () => void;
}
let run: Run | null = null;
let pending: { cancel(): void } | null = null;
/** The log by URL that plays, so option changes can keep its link up to date. */
let linked: PlayerLog | null = null;
/** The last link to `linked` the player accepts: the page goes back to it when a refused link replaces it. */
let lastLink = '';
/**
 * The style the page's link names (`?preset=calm`, #183), for the first log the page plays, like `record=1`. An unknown
 * value names none. A log by URL then keeps the style in its own options, and its link drops the parameter.
 */
let pageStyle: StyleChoice | null = linkStyle(window.location.search);

function takePageStyle(): StyleChoice | null {
  const style = pageStyle;
  pageStyle = null;
  return style;
}

function setState(state: State): void {
  main.dataset.state = state;
  main.hidden = state === 'playing';
  // While a log loads, or a page may still hand one over, the bar's button opens a file instead (styles.css).
  empty.hidden = state !== 'idle' && state !== 'failed';
}

function notice(message: string): void {
  banner.textContent = message;
  banner.hidden = false;
}

function stop(): void {
  if (!run) return;
  run.events.end();
  run.cancelled = true;
  run.dropAvatars();
  run.loader?.cancel();
  run.viewer.dispose();
  run.viewer.el.remove();
  clearTestHook();
  run = null;
  linked = null;
  keepSettingsInMemory(false);
}

function reset(): void {
  banner.hidden = true;
  status.textContent = '';
  title.textContent = 'Gource player';
  document.title = 'Gource player';
}

/** The log cannot play: back to the start screen, with the way to open a local file. */
function fail(message: string): void {
  stop();
  reset();
  notice(message);
  setState('failed');
}

/**
 * A log the player's own server on this computer serves (`npx gource-online`: 127.0.0.1, a per-run token): its link
 * works only here, while the command runs.
 */
function onThisComputer(log: PlayerLog): boolean {
  if (log.source.kind !== 'url') return false;
  const url = new URL(log.source.url);
  return url.origin === window.location.origin && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

/** A playback link keeps the view. Its initial style and one-off MP4 request have already been read. */
function page(): string {
  const { origin, pathname, search } = window.location;
  const params = new URLSearchParams(search);
  const download = downloadRequested(params);
  if (!params.has('preset') && !download) return `${origin}${pathname}${search}`;
  params.delete('preset');
  if (download) {
    // The recording dialog owns these now, including any suggested file name.
    for (const key of [...params.keys()]) if (key === 'record' || key.startsWith('record-')) params.delete(key);
  }
  const rest = params.toString();
  return `${origin}${pathname}${rest ? `?${rest}` : ''}`;
}

/** The options a link carries: those that differ from Gource's defaults. */
function linkOptions(values: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries([...values].filter(([name, value]) => !isDefault(name, value)));
}

/**
 * The share link of a log by URL with these option values, built by the handoff protocol, so it is one the
 * player itself accepts; null when the view does not fit the protocol's limits (a value over 1024 characters,
 * more than 64 options, a fragment over 16384 characters).
 */
function linkFor(log: PlayerLog, values: ReadonlyMap<string, string>): string | null {
  if (log.source.kind !== 'url') return null;
  try {
    return playerUrl(page(), {
      src: log.source.url,
      ...(log.title === undefined ? {} : { title: log.title }),
      // The link keeps its avatar data, so whoever opens it sees the same avatars.
      ...(log.avatarData === undefined ? {} : { avatars: log.avatarData }),
      ...(log.share === undefined ? {} : { share: log.share }),
      ...(log.partial ? { partial: true } : {}),
      options: linkOptions(values),
    }, CONFIG.sources);
  } catch {
    return null;
  }
}

/** The length of the link "Copy link" gives, for the style hint, whether or not it fits. */
function linkLength(log: PlayerLog, values: ReadonlyMap<string, string>): number {
  const options = Object.entries(linkOptions(values));
  if (log.share !== undefined) return log.share.length + 1 + new URLSearchParams(options).toString().length;
  const params = new URLSearchParams({ src: log.source.kind === 'url' ? log.source.url : '' });
  if (log.title !== undefined) params.set('title', log.title);
  if (log.avatarData !== undefined) params.set('avatars', log.avatarData);
  if (log.partial) params.set('partial', '1');
  for (const [name, value] of options) params.set(`o.${name}`, value);
  return page().length + 1 + params.toString().length;
}

/** `from`: a log by URL, one a page handed over, or a local file. `style`: the page's `?preset=`, for its first log only. */
function play(log: PlayerLog, from: 'url' | 'message' | 'file', style: StyleChoice | null = takePageStyle()): void {
  pending?.cancel();
  pending = null;
  stop();
  banner.hidden = true;
  // Another log replaces a live event's link: its secret leaves the address.
  if (from !== 'url' && new URLSearchParams(window.location.hash.slice(1)).has('live')) history.replaceState(null, '', page());
  // A live event (viewer#252): its link's secret never goes into another link, a recording, storage or analytics.
  const live = log.source.kind === 'live';
  const name = log.title ?? (log.source.kind === 'file' ? log.source.name : live ? 'Live event' : 'Gource player');
  title.textContent = name;
  // A log a page handed over can be private: its name stays out of the browser's history, and its settings out of storage.
  document.title = from === 'message' || name === 'Gource player' ? 'Gource player' : `${name} · Gource player`;
  keepSettingsInMemory(from === 'message');
  status.textContent = 'Loading…';
  setState('loading');

  const byUrl = from === 'url' && !live;
  // The player's own option in a handoff, never the engine's (docs/features/player-handoff.md).
  const { controls, ...engineOptions } = log.options;
  let tooLong = false;
  /** The options of the last view that fitted a link. */
  let sharedOptions: Record<string, string> = linkOptions(new Map(Object.entries(log.options)));
  const { share } = log;
  const events = new PlaybackEvents(toSender.track, from);
  const viewer = new ViewerScreen({
    onRecordDialog: (open) => events.recordDialog(open),
    display: name,
    host: from === 'file' ? 'local' : 'log',
    // A live event shows each repository in its own area.
    options: { ...(live ? { 'repo-areas': 'true' } : {}), ...engineOptions },
    // Only a page that holds the replay can ask for less around it: on its own the player keeps every control.
    simple: EMBEDDED && from === 'message' && controls === 'simple',
    style,
    // Only a log by URL has a link; a handed-over or local log is on no server. A log on this computer
    // (`npx gource-online`, served on 127.0.0.1 with a per-run token) has a link that works nowhere else.
    shareable: byUrl && !onThisComputer(log),
    backLabel: 'Open another log',
    // A log a page handed over may be private: its recording has no default title, is named `gource` and warns.
    recordSource: {
      ...(log.source.kind === 'url' ? logSource('url', log.source.url)
        // A live event records like a private log: no recipe, no source address, no default title.
        : log.source.kind === 'live' ? { ...logSource('file', 'live-event'), private: true }
        : { ...logSource('file', log.source.name), private: from === 'message' }),
      // A recording's cards state no years or contributors of part of a history.
      ...(log.partial ? { partial: true } : {}),
    },
    mock: MOCK,
    about: licenceNote(),
    ...(byUrl && share !== undefined ? { shareLink: () => playerShareUrl(share, sharedOptions) } : {}),
    ...(byUrl ? { linkLength: (values: ReadonlyMap<string, string>) => linkLength(log, values) } : {}),
    onOptionsChanged: (values) => {
      if (linked !== log) return;
      // Keeps the link equal to the view; replaceState fires no hashchange. A view that no longer fits a link keeps
      // the last one that did, so the page never holds a link the player would refuse.
      const link = linkFor(log, values);
      if (link === null) {
        if (!tooLong) viewer.showBanner('This view does not fit in a link: the link keeps the last view that did.');
        tooLong = true;
        return;
      }
      tooLong = false;
      lastLink = link;
      sharedOptions = linkOptions(values);
      if (link !== window.location.href) history.replaceState(null, '', link);
    },
    onBack: () => {
      // The page's link would play this log again on reload; a live event's would keep its secret in the address.
      if (linked === log || live) history.replaceState(null, '', page());
      stop();
      reset();
      setState('idle');
      start.openButton.focus();
    },
    onRetry: () => play(log, from, style),
    onEnded: toSender.ended,
  });
  const current: Run = { handedOver: from === 'message', viewer, loader: null, cancelled: false, shown: false, events, dropAvatars: () => {} };
  run = current;
  if (byUrl) {
    linked = log;
    lastLink = window.location.href;
  }
  viewer.el.hidden = true;
  document.body.append(viewer.el);

  const state: PlaybackState = {
    display: name,
    host: 'local',
    source: 'local',
    private: false,
    progress: {},
    loading: {
      started: true, bytes: 0, commits: 0, finished: false,
      ...(log.source.kind === 'file' ? { totalBytes: log.source.file.size } : {}),
    },
    ready: false,
  };
  const show = () => {
    if (state.ready) return;
    state.ready = true;
    current.shown = true;
    viewer.el.hidden = false;
    setState('playing');
    viewer.show(!EMBEDDED);
    events.shown(() => viewer.currentStatus(), () => {
      try {
        return target ? parseStatus(target.status())?.completed_passes ?? 0 : 0;
      } catch {
        return 0;
      }
    });
  };

  // Avatar data the sender declared, or the link names, holds playback back once the log can play: a notice with a
  // way to start without it after PLAYER_AVATARS_NOTICE_MS, then a start without it at PLAYER_AVATARS_LIMIT_MS. Data
  // that comes later is ignored: playback never changes looks once it started. A link's data is fetched beside the
  // log the first time it plays and kept with it, so a retry reuses the outcome (none, once the wait was given up)
  // instead of waiting again. With avatars hidden (`hide=avatars`) there is nothing to wait for: a link's data is not
  // fetched and a sender's is not waited for, and showing avatars later shows the log's own and the default faces.
  const avatarsHidden = viewer.hides('avatars');
  if (avatarsHidden) log.avatars?.cancel();
  else if (log.avatars === undefined && log.avatarData !== undefined) log.avatars = fetchAvatarData(log.avatarData);
  const supplement = avatarsHidden ? undefined : log.avatars;
  let gate: 'open' | 'held' = supplement ? 'held' : 'open';
  let playable = false;
  let target: GourceApp | null = null;
  let arrived: readonly PlayerAvatarEntry[] | null = null;
  const timers: number[] = [];
  const release = (entries: readonly PlayerAvatarEntry[] | null) => {
    if (gate === 'open') return;
    gate = 'open';
    for (const timer of timers.splice(0)) window.clearTimeout(timer);
    avatarSlot.dataset.shown = 'false';
    skipAvatars.onclick = null;
    if (entries === null) supplement?.cancel();
    // Applied before the first frame, so every author starts with the look it was given.
    else for (const [author, spec] of entries) target?.set_avatar(author, spec);
    if (playable) show();
  };
  current.dropAvatars = () => {
    for (const timer of timers.splice(0)) window.clearTimeout(timer);
    avatarSlot.dataset.shown = 'false';
    skipAvatars.onclick = null;
    supplement?.cancel();
  };
  void supplement?.list.then((entries) => {
    if (current.cancelled || gate === 'open') return;
    arrived = entries;
    // The engine takes them once the log is under way (begin_log); until then they wait here.
    if (current.loader) release(entries);
  });
  const ready = () => {
    playable = true;
    if (gate === 'open') {
      show();
      return;
    }
    if (timers.length) return;
    timers.push(window.setTimeout(() => {
      if (gate === 'open' || current.cancelled) return;
      avatarSlot.dataset.shown = 'true';
      skipAvatars.onclick = () => release(null);
    }, PLAYER_AVATARS_NOTICE_MS));
    timers.push(window.setTimeout(() => release(null), PLAYER_AVATARS_LIMIT_MS));
  };

  void (async () => {
    let engine: GourceApp;
    try {
      await fontReady;
      const factory = await loadEngine(MOCK);
      if (current.cancelled) return;
      engine = factory.createApp(viewer.canvas);
      exposeEngine(engine);
    } catch (err) {
      if (current.cancelled) return;
      fail(err instanceof EngineMissingError ? err.message : `The visualisation could not start: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    viewer.attach(engine);
    target = engine;
    const liveRun = live ? followLive(engine, viewer, current, () => ready()) : null;
    current.loader = new LogLoader(engine, MOCK, {
      progress: (progress, playable) => {
        state.loading.bytes = progress.bytes;
        state.loading.commits = progress.commits;
        if (playable && !live) ready();
        // A live event's progress is its Live mark, not a download.
        if (!live) viewer.updateLoading(state);
      },
      done: (done) => {
        Object.assign(state.loading, { bytes: done.bytes, commits: done.commits, finished: true, format: done.format });
        events.loaded(done.bytes, done.commits);
        ready();
        viewer.updateLoading(state);
        liveRun?.ended();
      },
      empty: () => {
        // An event that ended without activity: the screen that followed it stays, with nothing to replay.
        if (liveRun && state.ready) liveRun.ended();
        else fail(live ? 'This live event ended without any activity.' : 'No commit could be read from this log.');
      },
      error: (error) => {
        // Before anything plays there is nothing to keep; after, the viewer keeps what arrived and offers a retry.
        if (!state.ready) fail(error.message);
        else {
          state.error = error;
          viewer.updateLoading(state);
          // Polling stopped with the loader: the Live mark says so.
          liveRun?.stopped();
        }
      },
      ...(liveRun ? { live: (event: LiveLoaderEvent) => liveRun.event(event, state.ready) } : {}),
    });
    current.loader.start(log.source);
    if (arrived) release(arrived);
  })();
}

/**
 * A live event's run (viewer#252): its clock, which the engine follows before each frame, and its state on the viewer.
 * The first page shows the viewer, even before any activity arrived.
 */
function followLive(engine: GourceApp, viewer: ViewerScreen, current: Run, show: () => void) {
  const clock = new LiveClock();
  const view: LiveView = { phase: 'catching-up', reconnectingSince: null, unavailable: false, stopped: false, limit: false, gaps: 0 };
  engine.set_file_cap(LIVE_DISPLAY_FILE_CAP);
  // Held until the first page: the engine's own clock must not run ahead of the event.
  engine.set_live_clock(Number.NEGATIVE_INFINITY);
  let shown = false;
  const update = () => {
    if (shown) viewer.setLive(view);
  };
  viewer.view.beforeFrame = () => {
    const now = Date.now();
    engine.set_live_clock(clock.target(now));
    const phase = clock.phase(now);
    if ((phase === 'live' || phase === 'catching-up') && view.phase !== phase && view.phase !== 'ended') {
      view.phase = phase;
      update();
    }
  };
  return {
    event(event: LiveLoaderEvent, ready: boolean): void {
      if (current.cancelled) return;
      switch (event.kind) {
        case 'page':
          clock.page(event.page, Date.now());
          Object.assign(view, { reconnectingSince: null, limit: event.page.limit, gaps: event.page.gaps });
          if (!ready) show();
          shown = true;
          update();
          return;
        case 'reset':
          clock.reset();
          view.phase = 'catching-up';
          update();
          return;
        case 'retry':
          view.reconnectingSince = event.since;
          if (!ready) status.textContent = 'Reconnecting…';
          update();
          return;
        case 'unavailable':
          if (!ready) {
            fail('This live event is unavailable.');
            return;
          }
          view.unavailable = true;
          update();
          return;
      }
    },
    /** The loader failed and polling stopped: the mark says so, and what arrived stays on screen. */
    stopped(): void {
      if (view.phase === 'ended') return;
      view.stopped = true;
      view.reconnectingSince = null;
      update();
    },
    /** The log is closed: an ordinary, seekable replay, keeping the arrival-time and missing-activity notes. */
    ended(): void {
      clock.end();
      engine.set_live_clock(Number.NaN);
      viewer.view.beforeFrame = null;
      view.phase = 'ended';
      view.reconnectingSince = null;
      shown = true;
      viewer.setLive(view);
    },
  };
}

function take(handoff: Handoff, from: 'url' | 'message'): void {
  if (handoff.kind === 'log') {
    // A page handed this log over: only that page's origin hears how it plays.
    if (handoff.origin) toSender.only(handoff.origin);
    play(handoff.log, from);
  }
  else if (handoff.kind === 'failed') fail(handoff.message);
  else setState('idle');
}

function openFile(file: File | undefined): void {
  if (file) play({ source: { kind: 'file', file, name: file.name }, options: {} }, 'file');
}
fileInput.addEventListener('change', () => {
  openFile(fileInput.files?.[0]);
  fileInput.value = '';
});
// A file dragged over the start screen lights up where it can go.
let dragDepth = 0;
const dragEnd = () => {
  dragDepth = 0;
  delete main.dataset.dragging;
};
document.addEventListener('dragenter', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  dragDepth += 1;
  main.dataset.dragging = '';
});
document.addEventListener('dragleave', () => {
  dragDepth -= 1;
  if (dragDepth <= 0) dragEnd();
});
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => {
  // A drop something on the page already took (a recipe on the Record video dialog) opens no log.
  const taken = event.defaultPrevented;
  event.preventDefault();
  dragEnd();
  if (taken) return;
  openFile(event.dataTransfer?.files[0]);
});

// A link to another log on the same page only changes the fragment: play that one.
window.addEventListener('hashchange', () => {
  const next = urlHandoff(window.location, CONFIG);
  // A bad link does not stop a log that is already playing, nor a handoff under way.
  if (next?.kind === 'failed' && (run || pending)) {
    // The page keeps no link the player refuses: back to the log that plays, or to no link while a page hands one over.
    history.replaceState(null, '', linked ? lastLink : page());
    if (run?.shown) run.viewer.showBanner(next.message);
    else notice(next.message);
  } else if (next) take(next, 'url');
});

// A history restore cannot revalidate the sender's account or a one-use
// transfer. Discard even a partial handoff before the page can be cached.
window.addEventListener('pagehide', (event) => {
  if (event.persisted && (pending || run?.handedOver)) {
    pending?.cancel();
    pending = null;
    stop();
    reset();
    setState('idle');
  } else {
    run?.events.end();
  }
});

const byUrl = urlHandoff(window.location, CONFIG);
if (byUrl) {
  // No log comes from the page that opened this window, and no page this window goes to may reach back to it.
  // The player still tells that page how playback went, through `sender`.
  window.opener = null;
  take(byUrl, 'url');
} else if (sender && CONFIG.senders.length) {
  setState('waiting');
  status.textContent = EMBEDDED ? 'Waiting for the log from this page…' : 'Waiting for the log from the page that opened this player…';
  pending = messageHandoff(window, sender, CONFIG, (result) => {
    pending = null;
    status.textContent = '';
    take(result, 'message');
  });
} else {
  setState('idle');
}
