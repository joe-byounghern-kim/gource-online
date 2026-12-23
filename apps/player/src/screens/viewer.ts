// SPDX-License-Identifier: GPL-3.0-or-later

// Viewer screen: full-viewport canvas driven by the engine, playback bar,
// status line, loading indicator, control panel and debug overlay.

import '../styles/theme.css';
import '../styles/viewer.css';
import { LIVE_RECONNECT_CAUTION_MS } from '@gource-online/protocol';
import { append, h, icon } from '../dom';
import { parseStatus, type EngineStatus, type GourceApp, type GourceViewerElement } from '@gource-online/viewer';
import { formatBytes, formatClock, formatCount } from '../format';
import { OPTION_DEFS, OPTIONS_BY_NAME, RESTART_OPTIONS, isDefault, normaliseValue } from '@gource-online/viewer/options';
import { prRecordingLocked } from '../pr-mode';
import { hostLabel, loadingFraction, type PlaybackState } from '../playback';
import { ControlPanel } from '../ui/panel';
import { installTooltips, setTip, type Tooltips } from '../ui/tooltip';
import { createHelp } from '../ui/help';
import type { Modal } from '../ui/modal';
import { AiSection } from '../ai/section';
import { BackgroundsSection } from '../backgrounds';
import { aiStartOptions, loadStoredAi, prefersReducedMotion } from '../ai/stored';
import {
  STYLE_OPTIONS,
  loadStoredStyle,
  storeStyle,
  styleStartOptions,
  styleValue,
  chosenStyleHide,
  type StyleChoice,
  type StylePreset,
} from '../style-presets';
// F3 recording (./record/).
import { RecordFeature } from '../record/feature';
import type { RecordUrlParams } from '../record/options';
import type { RecordSource } from '../record/types';

/**
 * The speeds offered. Normal plays the whole history in 20 seconds to 2 minutes, by its number of commits
 * (`seconds-per-day=auto`); the others are Gource's time scale on that, so people and beams speed up with the dates.
 * Any other speed (a link's, the panel's, the keys') shows as a fourth choice.
 */
const SPEEDS = [
  { id: 'slow', label: 'Slow', timeScale: '0.5' },
  { id: 'normal', label: 'Normal', timeScale: '1' },
  { id: 'fast', label: 'Fast', timeScale: '2' },
] as const;
const STATUS_INTERVAL_MS = 250;
/** How long the canvas hint stays when playback starts or the keyboard comes back to the canvas. */
const HINT_MS = 5000;
const SEEK_STEPS = 10000;
/** The width of its thumb (viewer.css). */
const SEEK_THUMB_PX = 14;
/** A seek that takes longer than this waits for the end of a drag, which then shows only the date. */
const SLOW_SEEK_MS = 50;
/** Seconds of playback an arrow key moves the seek bar. */
const SEEK_KEY_SECONDS = 5;
const RECORDING_LOCKED = 'Recording in progress: the live view is paused; this changes nothing in the video.';

/** Options Gource's keys change inside the engine (`Gource::keyPress`); read back after a key press. */
const KEY_OPTIONS = [
  'seconds-per-day',
  'time-scale',
  'camera-mode',
  'key',
  'hide',
  'highlight-users',
  'highlight-dirs',
  'file-extensions',
  'hash-seed',
];

/** `0.33333334` → `0.333`: speed labels stay short whatever the engine computed. */
function short(n: number): string {
  return String(Number(n.toPrecision(3)));
}

/** A live event as the viewer shows it (viewer#252). */
export interface LiveView {
  /**
   * `catching-up`: the event so far replays (its pages may still be arriving); `live`: real time; `ended`: the log is
   * closed and the run is an ordinary, seekable replay.
   */
  phase: 'catching-up' | 'live' | 'ended';
  /** Polls have been failing since this local time (unix ms); null while they work. */
  reconnectingSince: number | null;
  /** The event is unavailable (`404`): what is shown stays. */
  unavailable: boolean;
  /** Following stopped on an error (the banner offers a retry): what is shown stays. */
  stopped: boolean;
  /** The event stopped taking activity at its limit. */
  limit: boolean;
  /** Recorded gaps: some activity may be missing. */
  gaps: number;
}

export interface ViewerOptions {
  display: string;
  host: string;
  /** Option values from the page URL (Gource names). */
  options: Record<string, string>;
  /** The style the page's link names (`?preset=`): it wins over the viewer's remembered one (#183). */
  style?: StyleChoice | null;
  /** Frozen recording settings use F3, never the live engine option API. */
  recordParams?: RecordUrlParams;
  onRecordDialog?(open: boolean): void;
  /** Whether "Copy link" is offered (unset: yes). */
  shareable?: boolean;
  /** The link "Copy link" gives (absent: the page's own address). */
  shareLink?(): string;
  /** The recording's first source identity (gource-player/record/source). */
  recordSource: RecordSource;
  /** The placeholder engine runs (`?mock=1`): the recording uses its mock encoder. */
  mock: boolean;
  /** Shown at the end of the settings panel: the licence and the source, for a person who only ever sees the viewer. */
  about?: HTMLElement;
  /** The length of the link to this view with these option values; absent where there is no such link. */
  linkLength?(values: ReadonlyMap<string, string>): number | null;
  /** Called when the set of option values changed (for the page URL). */
  onOptionsChanged(values: Map<string, string>): void;
  onBack(): void;
  /** The back button's label. */
  backLabel?: string;
  /** Starts the run again (after the history failed to load completely). */
  onRetry(): void;
  /** A page that embeds the replay asked for play and seek alone (`controls=simple`), under the picture instead of over it. */
  simple?: boolean;
  /** The replay reached its end: "Replay ended" and Play again now show. */
  onEnded?(): void;
}

export class ViewerScreen {
  readonly el: HTMLElement;
  /** The canvas, the engine on it, its input and the render loop. */
  readonly view: GourceViewerElement;
  readonly canvas: HTMLCanvasElement;
  private engine: GourceApp | null = null;
  private readonly opts: ViewerOptions;
  private readonly values = new Map<string, string>();
  private readonly panel: ControlPanel;
  /** F1: panel section "Contributors & AI" and its URL notices. */
  private readonly ai: AiSection;
  /** viewer#232: panel section "Background images". */
  private readonly backgrounds: BackgroundsSection;
  private readonly panelToggle: HTMLButtonElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly again = h('button.btn.play-again', {
    type: 'button', hidden: true, onclick: () => this.replay(),
  }, icon('refresh'), 'Play again');
  private readonly ending = h('span', { role: 'status' });
  private readonly seek: HTMLInputElement;
  private readonly seekTip: HTMLElement;
  private readonly seekWrap: HTMLElement;
  private readonly speed: HTMLSelectElement;
  /** A live event's mark, in the seek bar's place while it is live. */
  private readonly liveMark: HTMLElement;
  private live: LiveView | null = null;
  private readonly statusLine: HTMLElement;
  private readonly loadingBox: HTMLElement;
  private readonly loadingFill: HTMLElement;
  private readonly loadingText: HTMLElement;
  private readonly incompleteNote: HTMLElement;
  private readonly debugBox: HTMLElement;
  private readonly debugBtn: HTMLButtonElement;
  private readonly banner: HTMLElement;
  private readonly repoName: HTMLElement;
  private readonly tools: HTMLElement;
  private readonly shareBtn: HTMLButtonElement;
  /** The toolbar's and the playback bar's tooltips, and the "Link copied" confirmation (cloud #334). */
  private readonly tips: Tooltips;
  /** The help (cloud #332): what the viewer and each toolbar button do. */
  private readonly help: Modal;
  private readonly helpBtn: HTMLButtonElement;
  private readonly cleanups: Array<() => void> = [];
  /**
   * The viewer chose `decor-motion` (the link, a stored choice or the switch). Until then it follows the OS's
   * reduced-motion setting, also when that changes during playback (AI-77).
   */
  private motionChosen: boolean;
  private statusTimer: number | undefined;
  private copiedTimer: number | undefined;
  /** The seek bar is being dragged. */
  private seeking = false;
  /** A drag holds playback: whether it was paused before. */
  private pausedBeforeDrag: boolean | null = null;
  /** Where a drag is, while the seek there waits for its end. */
  private pendingSeek: number | null = null;
  private lastSeekMs = 0;
  private lastStatus: EngineStatus | null = null;
  private disposed = false;
  /** The history stopped loading part-way (the session failed after the viewer appeared). */
  private incomplete = false;
  // F3 recording: the Record button, and the live view's pause while a recording runs (REC-20).
  private readonly record: RecordFeature;

  private recording = false;
  private pausedBeforeRecording = false;

  constructor(opts: ViewerOptions) {
    this.opts = opts;
    // F1: stored AI options fill in what the URL leaves out (the URL wins). Under them, a style (#183): the link's, or
    // the viewer's last choice when the URL sets no style option.
    const stored = loadStoredAi();
    const aiStart = aiStartOptions(opts.options, stored, prefersReducedMotion());
    this.motionChosen = opts.options['decor-motion'] !== undefined || (stored.options['decor-motion'] ?? '') !== '';
    const start = styleStartOptions(aiStart.options, opts.style ?? null, loadStoredStyle());
    for (const [k, v] of Object.entries(start)) this.values.set(k, v);
    this.ai = new AiSection({
      setOption: (name, value) => this.setOption(name, value),
      ...(opts.linkLength ? { linkLength: opts.linkLength } : {}),
    }, this.values, aiStart);

    this.backgrounds = new BackgroundsSection({ engine: () => this.engine });

    this.view = document.createElement('gource-viewer');
    this.canvas = this.view.canvas;
    this.canvas.setAttribute('aria-label', `Gource visualisation of ${opts.display}`);
    this.canvas.setAttribute('aria-describedby', 'canvas-keys');
    // Shown while the canvas has keyboard focus: Tab belongs to Gource there. A touch screen has no such keys, so it
    // shows what a finger does instead (viewer.css picks one by the pointer; cloud #334).
    const keysHint = h(
      'p.canvas-keys#canvas-keys',
      {},
      h(
        'span.canvas-keys-keyboard',
        {},
        h('kbd', {}, 'Tab'),
        ' next user · ',
        h('kbd', {}, 'Esc'),
        ' or ',
        h('kbd', {}, 'Shift+Tab'),
        ' leave the visualisation',
      ),
      h('span.canvas-keys-touch', {}, 'Tap a user to follow them · drag to move · pinch to zoom'),
    );

    this.panel = new ControlPanel(
      {
        setOption: (name, value) => this.setOption(name, value),
        applyFilters: (values) => this.applyFilters(values),
        applyStyle: (preset) => this.applyStyle(preset),
        section: (id) => (id === 'style' ? this.ai.el : id === 'backgrounds' ? this.backgrounds.el : null),
      },
      this.values,
      () => this.togglePanel(false),
    );

    this.playBtn = h('button.icon-btn.play-btn', { type: 'button', 'aria-label': 'Pause', onclick: () => this.togglePause() }, icon('pause'));
    this.seek = h('input.seek', {
      type: 'range',
      min: 0,
      max: SEEK_STEPS,
      step: 1,
      value: 0,
      disabled: true,
      'aria-label': 'Position in history',
    });
    setTip(this.seek, 'Seeking unlocks once the whole history has loaded');
    this.seekTip = h('span.seek-tip', { hidden: true, role: 'tooltip' });
    this.speed = h(
      'select.speed',
      { 'aria-label': 'Speed', 'data-tip': 'Speed' },
      ...SPEEDS.map((s) => h('option', { value: s.id }, s.label)),
    );
    this.liveMark = h('span.live-mark', { role: 'status', hidden: true });
    this.statusLine = h('div.status-line', { 'aria-live': 'off' });
    this.loadingFill = h('span.mini-progress-fill');
    this.loadingText = h('span.mini-progress-text');
    this.loadingBox = h(
      'div.mini-progress',
      { role: 'status' },
      h('span.mini-progress-bar', {}, this.loadingFill),
      this.loadingText,
    );
    this.incompleteNote = h('span.history-incomplete', { hidden: true });
    this.debugBox = h('pre.debug-overlay', { hidden: true, 'aria-label': 'Performance' });
    // An expert tool: in the settings panel, not the toolbar (one entry for everything beyond watching).
    this.debugBtn = h(
      'button.panel-tool',
      { type: 'button', 'aria-label': 'Toggle performance overlay', 'aria-pressed': 'false', onclick: () => this.toggleDebug() },
      icon('gauge'),
      h('span', {}, 'Performance'),
      h('span.panel-tool-state', { 'aria-hidden': 'true' }),
    );
    this.panelToggle = h(
      'button.icon-btn',
      { type: 'button', 'aria-label': 'Settings', 'aria-controls': 'control-panel', 'aria-expanded': 'false', onclick: () => this.togglePanel() },
      icon('sliders'),
    );
    this.banner = h('div.viewer-banner', { role: 'alert', hidden: true });

    this.seekWrap = h('div.seek-wrap', { 'data-tip': 'Seeking unlocks once the whole history has loaded' }, this.seek, this.seekTip);
    const viewer = this;
    this.record = new RecordFeature({
      engine: () => this.engine,
      values: () => this.values,
      status: () => this.lastStatus,
      setRecording: (active) => this.setRecording(active),
      // Information, not a success: neutral, and long enough to read.
      explain: (button, reason) => this.tips.flash(button, reason, { tone: 'info', ms: 4000 }),
      note: (message) => this.showNote(message),
      dialogChanged: (open) => opts.onRecordDialog?.(open),
      get root() {
        return viewer.el;
      },
      display: opts.display,
      source: opts.recordSource,
      mock: opts.mock,
    }, opts.recordParams);
    const shareBtn = h('button.icon-btn', { type: 'button', 'aria-label': 'Copy link to this view', 'data-tip': 'Copy link', onclick: () => this.copyLink(shareBtn) }, icon('share'));
    this.shareBtn = shareBtn;
    shareBtn.hidden = opts.shareable === false;
    this.repoName = h('span.viewer-name', {}, opts.display);
    this.help = createHelp({ recordAvailable: () => this.record.offeredHere, shareAvailable: () => !this.shareBtn.hidden });
    // The help sits in the settings panel's head: the toolbar keeps the actions a beginner uses (share, record, settings).
    this.helpBtn = h(
      'button.icon-btn.help-btn',
      { type: 'button', 'aria-label': 'Help', 'aria-haspopup': 'dialog', 'aria-controls': 'viewer-help', onclick: () => this.showHelp() },
      icon('help'),
    );
    this.panel.addHeadButton(this.helpBtn);
    this.panel.appendTools(this.debugBtn);
    this.tools = h('div.viewer-tools', {}, shareBtn, this.record.button, this.panelToggle);

    const repo = h('div.viewer-repo', {}, h('span.viewer-host', {}, hostLabel(opts.host)), this.repoName);
    const row = h('div.playback-row', {}, this.playBtn, this.seekWrap, this.liveMark, this.speed);
    const playback = h(
      'div.playback',
      {},
      row,
      this.statusLine,
      h('div.playback-end', {}, this.ending, this.again),
    );
    this.el = h(
      'main.screen.screen-viewer',
      { 'data-screen': 'viewer', ...(opts.simple ? { 'data-controls': 'simple' } : {}) },
      h(
        'div.viewer-top',
        {},
        h(
          'div.viewer-title',
          {},
          h('button.icon-btn', { type: 'button', 'aria-label': opts.backLabel ?? 'Back to repository selection', onclick: () => opts.onBack() }, icon('back')),
          repo,
          this.loadingBox,
          this.incompleteNote,
        ),
        this.tools,
      ),
      // After the top bar in the tab order, so Shift+Tab from the canvas
      // reaches the toolbar and Esc moves on to the playback bar.
      h('div.stage-area', {}, this.view, keysHint),
      this.debugBox,
      this.banner,
      this.ai.notices,
      this.record.banner,
      playback,
      this.panel.el,
      this.help.el,
    );
    this.compactEmbed(repo, row);
    this.followPlaybackHeight(playback);
    this.tips = installTooltips(this.el, '.viewer-top, .playback, .panel-head');
    this.cleanups.push(() => this.tips.dispose(), () => this.help.dispose());

    if (opts.about) this.panel.el.append(opts.about);

    this.speed.addEventListener('change', () => this.chooseSpeed(this.speed.value));
    this.syncSpeed();
    this.bindSeek();
    this.bindInput();
    this.view.keyScope = this.el;
  }

  // --- engine ---

  /** Capture the current F3 settings without changing live playback. */
  captureSnapshotSettings() { return this.record.captureSnapshotSettings(); }

  /** Creates the engine on the canvas and applies the URL options. */
  attach(engine: GourceApp): void {
    this.engine = engine;
    this.view.attach(engine);
    for (const def of OPTION_DEFS) {
      // An option whose player default is not the engine's (avatar-faces) is set even when the URL leaves it out.
      const value = this.values.get(def.name) ?? (def.engineDefault !== undefined ? def.default : undefined);
      if (value === undefined) continue;
      try {
        // The engine takes any `date-format`: a link gets only the choices listed.
        if (def.kind === 'select' && !def.choices.some((c) => c.value === value)) throw new Error('unknown choice');
        engine.set_option(def.name, value);
      } catch (err) {
        console.warn(`Ignoring option ${def.name}=${value}:`, err);
        this.values.delete(def.name);
        if (def.engineDefault !== undefined) engine.set_option(def.name, def.default);
        this.panel.setValue(def.name, def.default);
        this.ai.setValue(def.name, def.default);
      }
    }
    this.ai.attach(engine);
    this.syncSpeed();
    this.applyHide();
    this.notifyOptions();
    this.followReducedMotion(engine);
  }

  /** While the viewer has not chosen `decor-motion`, a change of the OS's reduced-motion setting holds or frees the glow. */
  private followReducedMotion(engine: GourceApp): void {
    let media: MediaQueryList;
    try {
      media = window.matchMedia('(prefers-reduced-motion: reduce)');
    } catch {
      return;
    }
    const change = () => {
      // A running recording keeps the snapshot it started from.
      if (this.motionChosen || this.engine !== engine || this.recording) return;
      const value = media.matches ? 'off' : 'full';
      try {
        engine.set_option('decor-motion', value);
      } catch {
        return;
      }
      // Not through setOption: the OS's setting is not the viewer's choice, so it is not stored.
      this.values.set('decor-motion', value);
      this.ai.setValue('decor-motion', value);
      this.notifyOptions();
    };
    media.addEventListener?.('change', change);
    this.cleanups.push(() => media.removeEventListener?.('change', change));
  }

  get attached(): GourceApp | null {
    return this.engine;
  }

  /** Whether the view starts, or is now, with `element` in `hide` (from the link, a style or the viewer's choice). */
  hides(element: string): boolean {
    return (this.values.get('hide') ?? '').split(',').includes(element);
  }

  private setOption(name: string, value: string): string | null {
    const engine = this.engine;
    if (!engine) return 'The engine is not running yet.';
    if (this.recording && (RESTART_OPTIONS.has(name)
      || prRecordingLocked(name, value, engine.get_option('hide') ?? ''))) return RECORDING_LOCKED;
    let effect: string;
    try {
      effect = engine.set_option(name, value);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    this.values.set(name, value);
    if (name === 'decor-motion') this.motionChosen = true;
    if (effect === 'restart' && OPTIONS_BY_NAME.get(name)?.section !== 'filters') engine.restart();
    if (this.recording) engine.set_paused(true);
    if (name === 'seconds-per-day' || name === 'time-scale') this.syncSpeed();
    if (name === 'hide' || name === 'hide-pull-requests') {
      const hide = engine.get_option('hide') ?? '';
      const hidden = engine.get_option('hide-pull-requests') ?? 'false';
      this.values.set('hide', hide);
      this.values.set('hide-pull-requests', hidden);
      this.applyHide();
      this.panel.setValue('hide', hide);
      this.panel.setValue('hide-pull-requests', hidden);
    }
    this.ai.optionApplied(name, value);
    this.notifyOptions();
    return null;
  }

  /**
   * Gource's keys (+/-, ./, v, k, u, d, f, t, g, r, m, s) change settings in
   * the engine; mirror them into the panel, the speed menu and the page URL
   * (from every status poll, and right after a handled key).
   */
  private syncFromEngine(): void {
    const engine = this.engine;
    if (!engine) return;
    let changed = false;
    for (const name of KEY_OPTIONS) {
      let value: string | undefined;
      try {
        value = engine.get_option(name);
      } catch {
        continue;
      }
      if (value === undefined) continue;
      const current = this.values.get(name) ?? OPTIONS_BY_NAME.get(name)?.default ?? '';
      if (normaliseValue(name, value) === normaliseValue(name, current)) continue;
      this.values.set(name, value);
      this.panel.setValue(name, value);
      this.ai.setValue(name, value);
      changed = true;
    }
    if (!changed) return;
    this.syncSpeed();
    this.applyHide();
    this.notifyOptions();
  }

  /**
   * Gource's progress slider is the page's seek bar here: `hide=progress`
   * (also implied by `mouse`) hides it, and `hide=mouse` hides the cursor
   * over the canvas.
   */
  private applyHide(): void {
    let hide = '';
    try {
      hide = this.engine?.get_option('hide') ?? this.values.get('hide') ?? '';
    } catch {
      hide = this.values.get('hide') ?? '';
    }
    const items = new Set(hide.split(','));
    const prHidden = String(items.has('pull-requests'));
    this.values.set('hide-pull-requests', prHidden);
    this.panel.setValue('hide-pull-requests', prHidden);
    this.seekWrap.classList.toggle('is-concealed', items.has('progress') || items.has('mouse'));
    // The date is on the visualisation: the bar repeats it only when the visualisation hides it.
    this.el.classList.toggle('date-hidden', items.has('date'));
    this.canvas.classList.toggle('hide-cursor', items.has('mouse'));
  }

  private applyFilters(values: Array<[string, string]>): { name: string; message: string } | null {
    const engine = this.engine;
    if (!engine) return { name: values[0]?.[0] ?? '', message: 'The engine is not running yet.' };
    if (this.recording) return { name: values[0]?.[0] ?? '', message: RECORDING_LOCKED };
    // All or nothing: a rejected filter puts back the ones set before it, so
    // the engine, the panel and the page URL keep agreeing.
    const applied: Array<[string, string]> = [];
    for (const [name, value] of values) {
      let previous: string | undefined;
      try {
        previous = engine.get_option(name);
      } catch {
        previous = undefined;
      }
      try {
        engine.set_option(name, value);
      } catch (err) {
        for (const [n, v] of applied.reverse()) {
          try {
            engine.set_option(n, v);
          } catch (restoreErr) {
            console.warn(`Could not restore ${n}:`, restoreErr);
          }
        }
        return { name, message: err instanceof Error ? err.message : String(err) };
      }
      applied.push([name, previous ?? this.values.get(name) ?? OPTIONS_BY_NAME.get(name)?.default ?? '']);
    }
    for (const [name, value] of values) this.values.set(name, value);
    engine.restart();
    this.notifyOptions();
    return null;
  }

  /**
   * A style chosen in the panel (#183): every style option takes the style's value, else Gource's default, and
   * `hide` keeps every element a style does not set. All or nothing, as the filters. The choice is remembered.
   */
  private applyStyle(preset: StylePreset | null): string | null {
    const engine = this.engine;
    if (!engine) return 'The engine is not running yet.';
    const current = (name: string) => this.values.get(name) ?? OPTIONS_BY_NAME.get(name)?.default ?? '';
    // What the engine has now, to put back exactly: an option the values leave out is at its default, and the font
    // scale then Gource's automatic one (an explicit 1 stays 1).
    const before = (name: string) => this.values.get(name) ?? (name === 'font-scale' ? '' : current(name));
    const changes: Array<[string, string]> = [];
    for (const name of STYLE_OPTIONS) {
      const value = name === 'hide' ? chosenStyleHide(current(name), styleValue(preset, name)) : styleValue(preset, name);
      if (normaliseValue(name, value) !== normaliseValue(name, current(name))) changes.push([name, value]);
    }
    if (this.recording && changes.some(([name, value]) => RESTART_OPTIONS.has(name) || prRecordingLocked(name, value, engine.get_option('hide') ?? ''))) {
      return RECORDING_LOCKED;
    }
    // At its default the font scale is Gource's automatic one, which only an empty value brings back.
    const engineValue = (name: string, value: string) => (name === 'font-scale' && isDefault(name, value) ? '' : value);
    const applied: string[] = [];
    for (const [name, value] of changes) {
      try {
        engine.set_option(name, engineValue(name, value));
      } catch (err) {
        for (const n of applied.reverse()) {
          try {
            engine.set_option(n, before(n));
          } catch (restoreErr) {
            console.warn(`Could not restore ${n}:`, restoreErr);
          }
        }
        return err instanceof Error ? err.message : String(err);
      }
      applied.push(name);
    }
    for (const [name, value] of changes) this.panel.setValue(name, value);
    if (applied.includes('hide')) {
      // Gource hides the progress bar with the mouse: the engine's value is the one shown.
      const hide = engine.get_option('hide') ?? current('hide');
      this.panel.setValue('hide', hide);
      this.ai.setValue('hide', hide);
    }
    // A default stays out of the values, as it does before anything is set (the font scale stays automatic).
    for (const name of STYLE_OPTIONS) {
      const value = this.values.get(name);
      if (value !== undefined && isDefault(name, value)) this.values.delete(name);
    }
    if (this.recording) engine.set_paused(true);
    this.syncSpeed();
    this.applyHide();
    storeStyle(preset?.id ?? 'default');
    this.notifyOptions();
    return null;
  }

  private notifyOptions(): void {
    this.panel.syncStyle();
    this.opts.onOptionsChanged(new Map(this.values));
  }

  // --- lifecycle ---

  /** Starts playing; `focus` moves keyboard focus to the canvas (not when the page is embedded in another). */
  show(focus = true): void {
    if (this.view.playing || this.disposed) return;
    this.statusTimer = window.setInterval(() => this.pollStatus(), STATUS_INTERVAL_MS);
    if (prefersReducedMotion()) this.engine?.set_paused(true);
    this.view.start(focus);
    this.pollStatus();
    this.settleHint();
  }

  /**
   * The canvas hint (gestures or keys) shows for a few seconds when playback starts, then gets out of the way of the
   * visualisation. It comes back whenever the keyboard moves onto the canvas again.
   */
  private settleHint(): void {
    let timer = window.setTimeout(() => this.el.setAttribute('data-hint', 'done'), HINT_MS);
    const again = () => {
      window.clearTimeout(timer);
      this.el.removeAttribute('data-hint');
      timer = window.setTimeout(() => this.el.setAttribute('data-hint', 'done'), HINT_MS);
    };
    this.canvas.addEventListener('focus', again);
    this.cleanups.push(() => {
      window.clearTimeout(timer);
      this.canvas.removeEventListener('focus', again);
    });
  }

  /** Fit the clock under the name between Back and Settings. Move only the non-interactive status line so
   * resizing the frame (including fullscreen) leaves focus and tab order intact. */
  private compactEmbed(repo: HTMLElement, row: HTMLElement): void {
    if (window.parent === window) return;
    const short = window.matchMedia('(max-width: 640px) and (max-height: 500px)');
    const layout = () => {
      this.el.classList.toggle('compact-embed', short.matches);
      if (short.matches) repo.append(this.statusLine);
      else row.after(this.statusLine);
    };
    layout();
    short.addEventListener('change', layout);
    this.cleanups.push(() => short.removeEventListener('change', layout));
  }

  /**
   * On a narrow screen the title bar and toolbar, and the canvas's keys hint everywhere, sit just above the playback
   * bar (viewer.css), whose height grows when a large history's status line wraps: its border-box height, as
   * `--playback-height`, keeps them clear of it (cloud #327).
   */
  private followPlaybackHeight(playback: HTMLElement): void {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      this.el.style.setProperty('--playback-height', `${Math.ceil(playback.getBoundingClientRect().height)}px`);
    });
    observer.observe(playback, { box: 'border-box' });
    this.cleanups.push(() => observer.disconnect());
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.statusTimer);
    this.record.dispose();
    for (const fn of this.cleanups) fn();
    this.panel.dispose();
    this.ai.dispose();
    this.backgrounds.dispose();
    this.view.dispose();
    this.engine = null;
  }

  // --- loading / errors ---

  updateLoading(state: PlaybackState): void {
    this.record.updateLoading(state);
    const l = state.loading;
    // Before the viewer is ready an error belongs to the analysis screen.
    if (state.error && !state.ready) return;
    if (state.error && !l.finished) {
      this.failLoading(state);
      return;
    }
    this.ai.setSource({ aiDetect: state.aiDetect, finished: l.finished });
    const frac = loadingFraction(state);
    this.loadingBox.hidden = l.finished;
    this.loadingBox.classList.toggle('is-indeterminate', frac === null);
    this.loadingFill.style.width = `${((frac ?? 0) * 100).toFixed(1)}%`;
    const size = state.done?.bytes ?? l.totalBytes;
    this.loadingText.textContent =
      `Loading history · ${formatCount(l.commits)} commits · ` +
      (size ? `${formatBytes(l.bytes)} of ${formatBytes(size)}` : formatBytes(l.bytes));
    if (state.error) this.showBanner(state.error.message || 'Something went wrong.');
  }

  /**
   * The download or the job failed after the viewer appeared: the engine
   * keeps playing what arrived, the loading indicator gives way to a
   * persistent "incomplete" note, and the banner offers a retry.
   */
  private failLoading(state: PlaybackState): void {
    if (this.incomplete) return;
    this.incomplete = true;
    this.loadingBox.hidden = true;
    // The speed that suits what arrived: the engine chooses by itself only once a log is complete.
    if (this.value('seconds-per-day') === 'auto') this.engine?.set_option('seconds-per-day', 'auto');
    const commits = formatCount(state.loading.commits);
    this.incompleteNote.replaceChildren(
      `History incomplete · ${commits} commits loaded`,
      h('button.link-btn', { type: 'button', onclick: () => this.opts.onRetry() }, 'Retry'),
    );
    this.incompleteNote.hidden = false;
    this.showBanner(
      `The history stopped loading after ${commits} commits: ${state.error?.message || 'the download failed.'}`,
      { label: 'Retry', run: () => this.opts.onRetry() },
    );
    this.pollStatus();
  }

  // --- live event (viewer#252) ---

  /**
   * Shows a live event's state. While it is live a Live mark stands in the seek bar's place; once it ended the run is
   * an ordinary replay with the seek bar, and the notes about arrival times and missing activity stay.
   */
  setLive(view: LiveView): void {
    this.live = { ...view };
    this.loadingBox.hidden = true;
    this.renderLive();
    this.pollStatus();
  }

  private renderLive(): void {
    const live = this.live;
    if (!live) return;
    const active = live.phase !== 'ended';
    this.seekWrap.hidden = active;
    this.liveMark.hidden = !active;
    this.el.dataset.live = live.unavailable ? 'unavailable' : live.phase;
    if (!active) return;
    let tone: 'live' | 'neutral' | 'caution';
    let text: string;
    if (live.unavailable) {
      tone = 'caution';
      text = 'Unavailable';
    } else if (live.stopped) {
      tone = 'caution';
      text = 'Stopped';
    } else if (live.reconnectingSince !== null) {
      // Neutral at first: a short outage is normal. A caution once it lasts.
      tone = Date.now() - live.reconnectingSince >= LIVE_RECONNECT_CAUTION_MS ? 'caution' : 'neutral';
      text = 'Reconnecting…';
    } else if (live.phase === 'catching-up') {
      tone = 'neutral';
      text = 'Catching up';
    } else {
      tone = 'live';
      text = 'Live';
    }
    if (this.liveMark.dataset.tone !== tone || this.liveMark.textContent !== text) {
      this.liveMark.dataset.tone = tone;
      this.liveMark.replaceChildren(h('span.live-dot', { 'aria-hidden': 'true' }), text);
    }
  }

  /** The live event's notes beside the date. */
  private liveNotes(): HTMLElement[] {
    const live = this.live;
    if (!live) return [];
    const note = (kind: string, text: string, caution = false) =>
      h(`span.status-note${caution ? '.is-caution' : ''}`, { 'data-live-note': kind }, text);
    const notes = [note('arrival', 'Times show when pushes arrived')];
    if (live.unavailable) notes.push(note('unavailable', 'This live event is unavailable', true));
    else if (live.limit && live.phase !== 'ended') notes.push(note('limit', 'Limit reached: new activity is not shown', true));
    // An event that ended at its limit may have missed what came after.
    if (live.gaps > 0 || (live.limit && live.phase === 'ended')) notes.push(note('gaps', 'Some activity may be missing', true));
    return notes;
  }

  /** One neutral line over the viewer, dismissible: information, not an error. */
  showNote(message: string): void {
    this.banner.hidden = false;
    this.banner.classList.add('is-info');
    this.banner.setAttribute('role', 'status');
    this.banner.replaceChildren(
      h('span.viewer-banner-text', {}, message),
      h('button.icon-btn', { type: 'button', 'aria-label': 'Dismiss', onclick: () => (this.banner.hidden = true) }, icon('close')),
    );
  }

  showBanner(message: string, action?: { label: string; run: () => void }): void {
    this.banner.hidden = false;
    this.banner.classList.remove('is-info');
    this.banner.setAttribute('role', 'alert');
    this.banner.replaceChildren();
    append(
      this.banner,
      icon('alert'),
      h('span.viewer-banner-text', {}, message),
      action && h('button.btn.btn-small.btn-primary', { type: 'button', onclick: () => action.run() }, icon('refresh'), action.label),
      h('button.icon-btn', { type: 'button', 'aria-label': 'Dismiss', onclick: () => (this.banner.hidden = true) }, icon('close')),
    );
  }

  // --- status / playback ---

  /** The engine's status at the last poll, or null before the first. */
  currentStatus(): EngineStatus | null {
    return this.lastStatus;
  }

  private pollStatus(): void {
    const engine = this.engine;
    if (!engine) return;
    let status: EngineStatus | null;
    try {
      status = parseStatus(engine.status());
    } catch {
      status = null;
    }
    if (!status) return;
    this.updatePrHoverTitle(engine);
    if (this.backgrounds.el.open) this.backgrounds.refresh();
    this.lastStatus = status;
    this.renderLive();
    if (this.recording && !status.paused) this.engine?.set_paused(true);
    // Some key effects land on the next tick (the `s` recolour picks a new seed then).
    this.syncFromEngine();
    const ended = status.finished && status.commits_loaded > 0 && !this.incomplete &&
      (!this.live || this.live.phase === 'ended') && this.value('loop') !== 'true';
    const offerReplay = ended && !this.recording && !this.seeking;
    if (this.again.hidden === offerReplay) {
      this.again.hidden = !offerReplay;
      this.ending.textContent = offerReplay ? 'Replay ended' : '';
      if (offerReplay) this.opts.onEnded?.();
    }
    const paused = ended || (this.pausedBeforeDrag ?? status.paused);
    this.playBtn.replaceChildren(icon(paused ? 'play' : 'pause'));
    this.playBtn.setAttribute('aria-label', paused ? 'Play' : 'Pause');
    this.playBtn.dataset.paused = String(paused);
    this.seek.disabled = !status.seekable || this.recording;
    const seekTip = this.recording
      ? RECORDING_LOCKED
      : status.seekable
      ? ''
      : this.incomplete
        ? 'Seeking is unavailable: the history did not load completely'
        : 'Seeking unlocks once the whole history has loaded';
    setTip(this.seek, seekTip);
    // A disabled bar takes no pointer (viewer.css): the tooltip comes from around it, as Safari sends nothing to a
    // disabled control.
    if (!seekTip) this.seekWrap.removeAttribute('data-tip');
    else if (this.seekWrap.getAttribute('data-tip') !== seekTip) this.seekWrap.setAttribute('data-tip', seekTip);
    if (!this.seeking) {
      this.seek.value = String(Math.round(status.fraction * SEEK_STEPS));
      this.seek.style.setProperty('--fill', `${(status.fraction * 100).toFixed(2)}%`);
    }
    const time = status.length ? [formatClock(status.position ?? 0), formatClock(status.length)] : null;
    if (time) this.seek.setAttribute('aria-valuetext', time.join(' of '));
    else this.seek.removeAttribute('aria-valuetext');

    const played = status.commits_loaded > 0 ? `${formatCount(status.commits_played)} / ${formatCount(status.commits_loaded)} commits` : 'No commits yet';
    this.statusLine.replaceChildren(
      ...(time ? [h('span.status-time', { 'data-stat': 'time' }, time.join(' / '))] : []),
      h('span.status-date', {}, status.date || '—'),
      ...this.liveNotes(),
      h('span.status-sep', { 'aria-hidden': 'true' }),
      h('span', { 'data-stat': 'commits' }, played),
      // Detail for a wide window only (viewer.css): a phone's bar keeps one line.
      h('span.status-extra', { 'data-stat': 'files' }, `${formatCount(status.files)} files`),
      h('span.status-extra', { 'data-stat': 'users' }, `${formatCount(status.users)} users`),
    );

    if (!this.debugBox.hidden) {
      const ms = (v: number) => v.toFixed(2).padStart(6);
      this.debugBox.textContent = [
        `fps        ${status.fps.toFixed(1)}`,
        `frame   ${ms(status.frame_ms)} ms`,
        `sim     ${ms(status.sim_ms)} ms`,
        `build   ${ms(status.build_ms)} ms`,
        `gpu     ${ms(status.gpu_ms)} ms`,
        `draws      ${status.draw_calls}`,
        `vertices   ${formatCount(status.vertices)}`,
        `dirs       ${formatCount(status.dirs)}`,
      ].join('\n');
    }
  }

  private updatePrHoverTitle(engine: GourceApp): void {
    let title = '';
    try {
      const value: unknown = engine.pr_hover ? JSON.parse(engine.pr_hover()) : null;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const hover = value as Record<string, unknown>;
        if (['title', 'owner', 'actor', 'action', 'age_days'].every((key) => typeof hover[key] === 'string')) {
          title = `${hover.title}\nOwner: ${hover.owner}\nState: ${hover.action}\nLast actor: ${hover.actor}\nAge: ${hover.age_days} days`;
          if (typeof hover.target === 'string') title += `\nRequested: ${hover.target}`;
        }
      }
    } catch {
      // Optional read-only fallback must never interrupt playback.
    }
    // Property assignment is text, not HTML. Non-Latin and markup-like titles
    // remain complete and escaped without a remote font or DOM insertion.
    if (this.canvas.title !== title) this.canvas.title = title;
  }

  /** Reuse the current log and filters, even when the progress bar is hidden. */
  private replay(): void {
    if (!this.engine || this.recording || this.again.hidden) return;
    if (document.activeElement === this.again) this.playBtn.focus({ preventScroll: true });
    this.engine.restart();
    this.engine.set_paused(false);
    this.pollStatus();
  }

  private togglePause(): void {
    const engine = this.engine;
    if (!engine || this.recording) return;
    if (!this.again.hidden) return this.replay();
    const paused = !(this.lastStatus?.paused ?? false);
    engine.set_paused(paused);
    this.pollStatus();
  }

  /** A value the options have now, in a form that compares. */
  private value(name: string): string {
    return normaliseValue(name, this.values.get(name) ?? OPTIONS_BY_NAME.get(name)?.default ?? '');
  }

  private chooseSpeed(id: string): void {
    const speed = SPEEDS.find((s) => s.id === id);
    if (speed) {
      for (const [name, value] of [['seconds-per-day', 'auto'], ['time-scale', speed.timeScale]] as const) {
        if (this.value(name) !== value && this.setOption(name, value) === null) this.panel.setValue(name, value);
      }
    }
    this.syncSpeed();
  }

  private syncSpeed(): void {
    const perDay = this.value('seconds-per-day');
    const scale = this.value('time-scale');
    const speed = SPEEDS.find((s) => perDay === 'auto' && s.timeScale === scale);
    this.speed.querySelector('[data-custom]')?.remove();
    if (!speed) {
      const label = [perDay === 'auto' ? '' : `${short(Number(perDay))} s/day`, scale === '1' ? '' : `${short(Number(scale))}×`];
      this.speed.append(h('option', { value: 'custom', 'data-custom': 'true' }, label.filter((part) => part !== '').join(' · ')));
    }
    this.speed.value = speed?.id ?? 'custom';
  }

  private bindSeek(): void {
    const seek = this.seek;
    const fractionAt = (clientX: number) => {
      // The middle of the thumb is the position: it stops half its width from either end.
      const rect = seek.getBoundingClientRect();
      return Math.min(1, Math.max(0, (clientX - rect.left - SEEK_THUMB_PX / 2) / Math.max(1, rect.width - SEEK_THUMB_PX)));
    };
    seek.addEventListener('pointerdown', () => (this.seeking = !seek.disabled));
    const end = () => this.endDrag();
    seek.addEventListener('pointerup', end);
    seek.addEventListener('pointercancel', end);
    seek.addEventListener('change', end);
    seek.addEventListener('input', () => {
      if (!this.engine || seek.disabled || this.recording) return;
      const fraction = Number(seek.value) / SEEK_STEPS;
      seek.style.setProperty('--fill', `${(fraction * 100).toFixed(2)}%`);
      if (this.seeking && this.pausedBeforeDrag === null) {
        // Playback holds while the bar is dragged: it would run on from under the pointer.
        this.pausedBeforeDrag = this.lastStatus?.paused ?? false;
        this.engine.set_paused(true);
      }
      if (this.seeking && this.lastSeekMs > SLOW_SEEK_MS) this.pendingSeek = fraction;
      else this.seekTo(fraction);
    });
    seek.addEventListener('keydown', (e) => {
      const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
      const length = this.lastStatus?.length;
      if (!direction || !length || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      seek.value = String(Number(seek.value) + (direction * SEEK_KEY_SECONDS * SEEK_STEPS) / length);
      seek.dispatchEvent(new Event('input'));
    });
    const wrap = seek.parentElement ?? seek;
    seek.addEventListener('pointermove', (e) => {
      // A disabled bar's tooltip says why it is disabled; the position tip would cover it.
      if (seek.disabled) {
        this.seekTip.hidden = true;
        return;
      }
      if (!this.engine || !this.lastStatus || this.lastStatus.commits_loaded === 0) return;
      const f = fractionAt(e.clientX);
      const date = this.engine.date_at(f);
      if (!date) return;
      const length = this.lastStatus.length;
      this.seekTip.textContent = length ? `${formatClock(f * length)} · ${date}` : date;
      this.seekTip.hidden = false;
      const rect = seek.getBoundingClientRect();
      const wrapRect = wrap instanceof HTMLElement ? wrap.getBoundingClientRect() : rect;
      this.seekTip.style.left = `${e.clientX - wrapRect.left}px`;
    });
    seek.addEventListener('pointerleave', () => (this.seekTip.hidden = true));
  }

  private seekTo(fraction: number): void {
    const started = performance.now();
    this.engine?.seek(fraction);
    this.lastSeekMs = performance.now() - started;
    this.pollStatus();
  }

  /** The seek bar is let go: what the drag held back happens. */
  private endDrag(): void {
    this.seeking = false;
    const { pendingSeek, pausedBeforeDrag } = this;
    this.pendingSeek = null;
    this.pausedBeforeDrag = null;
    if (pausedBeforeDrag !== null && !this.recording) this.engine?.set_paused(pausedBeforeDrag);
    if (pendingSeek !== null) this.seekTo(pendingSeek);
    else if (pausedBeforeDrag !== null) this.pollStatus();
  }

  // --- input ---

  /**
   * The element forwards pointers and keys to the engine. Here: re-read the
   * options after a key Gource handled, show a render failure, and Escape,
   * which closes the panel or leaves the canvas for the playback bar.
   */
  private bindInput(): void {
    const on = <K extends keyof HTMLElementEventMap>(target: HTMLElement | Window, type: K, fn: (e: HTMLElementEventMap[K]) => void) => {
      target.addEventListener(type, fn as EventListener);
      this.cleanups.push(() => target.removeEventListener(type, fn as EventListener));
    };
    this.view.addEventListener('gource-key', (e) => {
      if (e.detail.key === ' ' && !this.again.hidden) this.replay();
      else this.pollStatus();
    });
    this.view.addEventListener('gource-render-error', (e) => this.showBanner(`Rendering stopped: ${e.detail.message}`));
    on(window, 'keydown', (e) => {
      if (e.key !== 'Escape' || !this.view.playing || !this.engine || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const panelOpen = this.panel.el.classList.contains('is-open');
      // Esc inside the open panel closes it and goes back to the button that opened it.
      if (panelOpen && target instanceof Node && this.panel.el.contains(target)) {
        this.togglePanel(false, false);
        this.panelToggle.focus();
        e.preventDefault();
        return;
      }
      if (target !== this.canvas && target !== document.body && target !== this.el) return;
      if (panelOpen) this.togglePanel(false);
      else if (target === this.canvas) this.playBtn.focus();
      else return;
      e.preventDefault();
    });
  }

  /**
   * F3 recording (REC-20): pause the live simulation while a recording runs
   * and restore the previous state afterwards; restart-class options and
   * seeking are locked meanwhile, because a restart would end the pause.
   */
  private setRecording(active: boolean): void {
    const engine = this.engine;
    if (active === this.recording) return;
    this.recording = active;
    if (active) {
      this.pausedBeforeRecording = this.lastStatus?.paused ?? false;
      engine?.set_paused(true);
    } else {
      engine?.set_paused(this.pausedBeforeRecording);
    }
    this.playBtn.disabled = active;
    this.pollStatus();
  }

  // --- chrome ---

  /**
   * Opens or closes the settings panel. Opening it moves focus to its heading, so Tab goes on to Help and the
   * options (the panel comes after the canvas, whose Tab is Gource's); closing it gives the canvas focus unless
   * `focusCanvas` is false.
   */
  togglePanel(open?: boolean, focusCanvas = true): void {
    const wasOpen = this.panel.el.classList.contains('is-open');
    const next = open ?? !wasOpen;
    this.panel.el.classList.toggle('is-open', next);
    this.el.classList.toggle('panel-open', next);
    this.panelToggle.setAttribute('aria-expanded', String(next));
    if (next && !wasOpen) this.panel.focusHeading();
    if (!next && focusCanvas) this.canvas.focus({ preventScroll: true });
  }

  /** Opens the help over the settings panel; closing it goes back to the panel. */
  private showHelp(): void {
    this.help.show(this.helpBtn);
  }

  private toggleDebug(): void {
    const show = this.debugBox.hidden;
    this.debugBox.hidden = !show;
    this.debugBtn.setAttribute('aria-pressed', String(show));
    this.pollStatus();
  }

  // --- private repository (F2 section 4.6) ---

  /** Puts the lock badge after the repository name and `controls` (Sign out) first in the toolbar. */
  setPrivate(badge: HTMLElement, controls: HTMLElement[]): void {
    const row = h('span.viewer-name-row');
    this.repoName.replaceWith(row);
    row.append(this.repoName, badge);
    this.tools.prepend(...controls);
  }

  /** Tooltip of "Copy link" (F2 PR-91). */
  setLinkTitle(title: string): void {
    setTip(this.shareBtn, title);
  }

  /** Copies the link; the button turns green and says "Link copied" (announced too; cloud #334). */
  private async copyLink(btn: HTMLElement): Promise<void> {
    const link = this.opts.shareLink?.() ?? window.location.href;
    try {
      await navigator.clipboard.writeText(link);
      btn.classList.add('is-done');
      this.tips.flash(btn, 'Link copied');
      window.clearTimeout(this.copiedTimer);
      this.copiedTimer = window.setTimeout(() => btn.classList.remove('is-done'), 2000);
    } catch {
      window.prompt('Copy this link', link);
    }
  }
}
