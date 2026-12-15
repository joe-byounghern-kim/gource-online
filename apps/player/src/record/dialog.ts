// SPDX-License-Identifier: GPL-3.0-or-later

// The Record dialog (recording.md section 4): one modal with a screen per
// controller state. `configuring` edits a copy of the live settings (REC-5)
// and shows the plan, the encoder ladder result, a preview and the exact
// dry run; Record picks the file in the click handler (REC-15) and starts
// the export loop (controller.ts); `running` shows progress and the cancel
// choice; `done`, `failed` and `cancelled` end it.

import { SNAPSHOT_OPTION_KEYS, SNAPSHOT_RECORD_KEYS } from '@gource-online/protocol';
import { h, icon } from '../dom';
import { failureCode } from '../events';
import { playerHost } from '../host';
import type { GourceApp } from '@gource-online/viewer';
import { ApiError, parseWasmError, type WasmError } from '../errors';
import { formatBytes, formatClock as clock, formatCount, formatElapsed } from '../format';
import { HIDE_ELEMENTS, isDefault } from '@gource-online/viewer/options';
import { STYLE_HIDE_ELEMENTS, STYLE_OPTIONS, STYLE_PRESETS, stylePreset, styleValue, type StyleChoice, type StylePreset } from '../style-presets';
import { Recording, type Progress, type RunResult } from './controller';
import { chooseCandidate, hardwareWords, profileName, type LadderChoice } from './encoder';
import { loadRecordFactory } from './factory';
import type { RecordHost } from './feature';
import { recordIcon } from './feature';
import { hooksActive, testConfig } from './hooks';
import {
  BLOB_CAP,
  DOWNLOAD_KEY,
  FRAME_RATES,
  LENGTH_KEY,
  RECORD_OPTIONS_BY_NAME,
  RECORD_OPTION_DEFS,
  SIZE_PRESETS,
  fileStem,
  loadPresets,
  loadRemembered,
  onOff,
  repoCardName,
  saveRemembered,
  savePresets,
  type RecordUrlParams,
} from './options';
import { FileSink, MemorySink, sinkError, type FileHandleLike, type Sink } from './sink';
import { validSnapshotSetting } from './snapshot';
import { parsePlan, type PlannerResult, type RecordFactory, type RecordPlan, type RecorderLike, type SnapshotRecordSettings } from './types';

/** Build identity written into the recipe and the file (REC-70). */
const BUILD = (import.meta.env.VITE_BUILD_ID as string | undefined) || 'dev';
/** Preview: the run this many simulated seconds after the start (REC-7). */
const PREVIEW_SECONDS = 5;
const PREVIEW_DELAY_MS = 400;
const PLAN_DELAY_MS = 120;
const SLICE_MS = 8;
/** REC-124 thresholds. */
const CONFIRM_BYTES = 2e9;
const CONFIRM_SECONDS = 3600;

const HIDE_LABELS: Record<string, string> = {
  date: 'Date',
  users: 'Users',
  tree: 'Tree',
  files: 'Files',
  usernames: 'User names',
  filenames: 'File names',
  dirnames: 'Directory names',
  bloom: 'Bloom',
  root: 'Root directory',
  decorations: 'AI decorations',
  avatars: 'Custom avatars',
  'pull-requests': 'Pull requests',
};

/** Hide elements the recording never shows anyway (REC-11). */
const NOT_OFFERED = new Set(['mouse', 'progress']);

/** Options that can change the WebCodecs encoder support ladder (REC-13, REC-52). */
const LADDER_KEYS = new Set(['record-viewport', 'record-framerate', 'record-quality', 'record-bitrate', 'record-hardware']);

/** Style options (#183) the dialog has a field for. */
const STYLE_FIELDS = new Set(['seconds-per-day', 'time-scale', 'auto-skip-seconds', 'key', 'hide']);

/**
 * Reusable keys stored in browser setups (`localStorage['gource.record.presets']`).
 * Strictly allowlisted so run-specific options (repository title, dates, positions,
 * user/file filters, output file name, card name, history completeness) never persist.
 */
const REUSABLE_PRESET_KEYS = new Set<string>([
  'seconds-per-day',
  'time-scale',
  'auto-skip-seconds',
  'hide',
  'key',
  'agent-key',
  'loop',
  'record-framerate',
  'record-viewport',
  'record-quality',
  'record-tail-seconds',
  'record-max-seconds',
  'record-metadata',
  'record-hardware',
  'record-bitrate',
  'record-keyframe-seconds',
  'record-layout',
  'record-branding',
  'record-title-card',
  'record-ui-scale',
  'record-format',
  ...STYLE_OPTIONS,
]);

const WARNINGS: Record<string, string> = {
  long_render: 'The video can be over an hour long; rendering it can take about as long.',
  crash_loses_file: 'A crash or closing the tab loses the whole file.',
  speed_very_fast: 'The speed is very fast (under 0.05 seconds per day).',
  speed_very_slow: 'The speed is very slow (over 30 seconds per day).',
  software_encoder_slow: 'Software encoders may be slow at this size and frame rate.',
  tail_may_cut_users: 'Below time scale 1 a fixed tail may cut fading users off; use a longer tail or "until every user has left".',
};

const ERROR_TEXT: Record<string, string> = {
  record_unsupported_browser: 'This browser cannot encode video here. Chrome and Edge, opened over https or localhost, are tested.',
  record_empty_run: 'No activity in this range',
  record_log_incomplete: 'The full history has not arrived yet.',
  record_unbounded: 'A looping recording needs a maximum length.',
  record_no_encoder: 'This browser cannot encode video at any size we tried. Try Chrome or Edge, or lower the resolution.',
  record_gl_failed: 'The graphics context was lost; the recording stopped.',
  record_mux_failed: 'The video file could not be assembled.',
  record_mux_reorder: 'The video file could not be assembled (the encoder reordered frames).',
};

function errorText(e: WasmError): string {
  if (e.code === 'record_invalid_option' || e.code === 'record_size_unsupported' || e.code === 'record_encoder_failed') return e.text;
  if (e.code === 'record_disk_full' || e.code === 'record_sink_failed') return e.text;
  return ERROR_TEXT[e.code] ?? e.text;
}

type Screen = 'config' | 'confirm' | 'progress' | 'done' | 'failed' | 'cancelled';
type Range = 'all' | 'current' | 'dates';
type Ends = 'tail' | 'until-left' | 'loop';

/** Video lengths offered by quick formats, in seconds. */
const QUICK_LENGTHS = ['15', '30'] as const;
const MAX_LENGTH = 14_400;
/** What sets the speed: the live view's, a quick format's length, a custom length, or the speed fields themselves. */
type Length = 'screen' | (typeof QUICK_LENGTHS)[number] | 'custom' | 'speed';

interface QuickFormat {
  id: 'match' | 'quick' | 'vertical';
  label: string;
  meta: string;
  icon: 'landscape' | 'portrait';
  length: Length;
  size: string;
  fps: string;
}

/** Single-row quick formats built strictly on real product defaults and option combinations. */
const QUICK_FORMATS: readonly QuickFormat[] = [
  { id: 'match', label: 'Match my view', meta: 'Screen · 16:9', icon: 'landscape', length: 'screen', size: '1920x1080', fps: '60' },
  { id: 'quick', label: 'Quick share', meta: '30 s · 16:9', icon: 'landscape', length: '30', size: '1920x1080', fps: '30' },
  { id: 'vertical', label: 'Vertical clip', meta: '15 s · 9:16', icon: 'portrait', length: '15', size: '1080x1920', fps: '30' },
];

function normalizeLength(raw: string | undefined, size: string, fps: string): { length: Length; seconds: string } {
  if (raw === undefined || raw === 'screen') return { length: 'screen', seconds: '30' };
  if (raw === '30' && size === '1920x1080' && fps === '30') return { length: '30', seconds: '30' };
  if (raw === '15' && size === '1080x1920' && fps === '30') return { length: '15', seconds: '15' };
  return { length: 'custom', seconds: raw };
}

function aspectSummary(width: number, height: number): { label: string; shape: 'shape-landscape' | 'shape-portrait' | 'shape-square' | 'shape-custom' } {
  if (width <= 0 || height <= 0) return { label: '16:9', shape: 'shape-landscape' };
  const ratio = width / height;
  if (Math.abs(ratio - 16 / 9) < 0.04) return { label: '16:9', shape: 'shape-landscape' };
  if (Math.abs(ratio - 9 / 16) < 0.04) return { label: '9:16', shape: 'shape-portrait' };
  if (Math.abs(ratio - 1) < 0.04) return { label: '1:1', shape: 'shape-square' };
  if (height > width) return { label: `${width}:${height}`, shape: 'shape-portrait' };
  return { label: `${width}:${height}`, shape: 'shape-custom' };
}

/** Everything the configuration screen edits. */
interface Form {
  download: boolean;
  size: string;
  custom: string;
  fps: string;
  quality: string;
  length: Length;
  /** Seconds, for a `custom` length. */
  seconds: string;
  /** A number, whatever sets it. */
  spd: string;
  timeScale: string;
  autoSkip: string;
  range: Range;
  startDate: string;
  stopDate: string;
  ends: Ends;
  tail: string;
  max: string;
  hidden: Set<string>;
  key: boolean;
  agentKey: boolean;
  titleOn: boolean;
  title: string;
  /** `record-branding`: the gource.online mark and the end card, on by default and free to turn off. */
  branding: boolean;
  /** `record-title-card`: one second naming the repository, its years and the video's length. */
  titleCard: boolean;
  /** `record-card-name`: the name on the cards; empty names nothing. */
  cardName: string;
  /** An on/off option given a value that is neither (sent as given, so the engine refuses it) until its box changes. */
  invalid: Partial<Record<'record-branding' | 'record-title-card', string>>;
  name: string;
  metadata: string;
  hardware: string;
  bitrate: string;
  keyframe: string;
  layout: string;
  /** Gource options from an imported recipe that the dialog has no field for. */
  extra: Record<string, string>;
}

interface DialogCallbacks {
  head(): string;
  returnFocus(): void;
  runningChanged(running: boolean): void;
}

interface FieldRefs {
  [key: string]: HTMLInputElement | HTMLSelectElement;
}

export class RecordDialog {
  readonly el: HTMLElement;
  private readonly host: RecordHost;
  private readonly cb: DialogCallbacks;
  private readonly panel: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly body: HTMLElement;
  private readonly foot: HTMLElement;
  private readonly live: HTMLElement;
  private factory: RecordFactory | null = null;
  private recorder: RecorderLike | null = null;
  private recorderJson = '';
  private form!: Form;
  private refs: FieldRefs = {};
  private plan: RecordPlan | null = null;
  private planJson = '';
  private planError: WasmError | null = null;
  private choice: LadderChoice | null = null;
  private choicePromise: Promise<LadderChoice | null> | null = null;
  private choiceKey = '';
  private choiceDone = false;
  /** The last length fitted, with the options it was fitted to, and the speed for it. */
  private fitKey = '';
  private fitSpeed = '';
  private exact: { json: string; result: PlannerResult } | null = null;
  private dryRunToken = 0;
  private previewToken = 0;
  private startToken = 0;
  private starting = false;
  private planTimer: number | undefined;
  private previewTimer: number | undefined;
  /** Options that came from the URL or a recipe and were not typed (REC-124). */
  private supplied = new Set<string>();
  private confirmed = false;
  /** Exact plan + resolved encoder candidate authorized by the last Confirm click. */
  private confirmedKey = '';
  private screen: Screen = 'config';
  private recording: Recording | null = null;
  private progressEls: Record<string, HTMLElement> = {};
  private thumbCtx: CanvasRenderingContext2D | null = null;
  private lastAnnounced = -1;
  private result: RunResult | null = null;
  private sink: Sink | null = null;
  private runError: WasmError | null = null;
  private outputUrl = '';
  private wakeLock: { release(): Promise<void> } | null = null;
  private titleBefore = '';
  private preview: HTMLCanvasElement | null = null;
  private opener: Element | null = null;
  private disposed = false;
  /** `stopAndSaveNow` callers waiting for the run to end. */
  private readonly runEndWaiters: Array<() => void> = [];
  private sourceConfirmed = false;
  private recipeNote = '';
  private finishedBlob: Blob | null = null;
  /** Progressive disclosure states kept across in-dialog redraws and reset on fresh open. */
  private rangeExpanded = false;
  private openMore = false;
  private openReuse = false;
  private openDetails = false;
  /** The header's state mark: what the dialog's title says, in colour and shape, so an ending is not read as a recording. */
  private readonly stateEl: HTMLElement;

  constructor(host: RecordHost, cb: DialogCallbacks) {
    this.host = host;
    this.cb = cb;
    this.titleEl = h('h2.rec-title#rec-title', {}, 'Record video');
    this.stateEl = h('span.rec-state', { 'data-state': 'record' }, recordIcon());
    this.body = h('div.rec-body');
    this.foot = h('div.rec-foot');
    this.live = h('div.rec-live', { 'aria-live': 'polite', role: 'status' });
    const close = h('button.icon-btn.rec-close', { type: 'button', 'aria-label': 'Close', onclick: () => this.escape() }, closeIcon());
    this.panel = h(
      'section.rec-dialog',
      { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'rec-title', tabindex: -1 },
      h('header.rec-head', {}, this.stateEl, this.titleEl, close),
      hooksActive() ? h('p.rec-testmode', {}, 'Test mode: nothing will be saved.') : null,
      this.body,
      this.foot,
      this.live,
    );
    this.el = h('div.rec-backdrop', { hidden: true }, this.panel);
    this.panel.addEventListener('keydown', (e) => this.keyDown(e));
    this.panel.addEventListener('dragover', (e) => {
      if (this.screen !== 'config') return;
      e.preventDefault();
      this.panel.classList.add('is-dropping');
    });
    this.panel.addEventListener('dragleave', () => this.panel.classList.remove('is-dropping'));
    this.panel.addEventListener('drop', (e) => {
      this.panel.classList.remove('is-dropping');
      if (this.screen !== 'config') return;
      e.preventDefault();
      const file = e.dataTransfer?.files[0];
      if (file) void this.importRecipe(file);
    });
    if (hooksActive()) this.installHook();
  }

  get running(): boolean {
    return this.recording !== null && (this.screen === 'progress' || this.screen === 'failed');
  }

  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** The same effective form, validator and plan used by F3, with no recorder or encoder. */
  async captureSnapshotSettings(params?: RecordUrlParams): Promise<SnapshotRecordSettings> {
    this.factory ??= await loadRecordFactory(this.host.mock);
    if (this.disposed) throw new DOMException('Cancelled', 'AbortError');
    if (!this.form) this.form = this.initialForm(params);
    const live: Record<string, string> = {};
    for (const name of SNAPSHOT_OPTION_KEYS) live[name] = this.live_(name);
    const request: Record<string, string> = {
      ...Object.fromEntries(RECORD_OPTION_DEFS.map((def) => [def.name, def.default])),
      ...live, ...this.options(), 'record-name': '', 'record-metadata': 'none',
    };
    if (this.form.range === 'current' || request['start-position'] || request['stop-position']) {
      throw new ApiError('invalid_option', 'Snapshots cannot freeze position ranges. Choose Whole history or Dates in Record video before saving.');
    }
    const normalized = JSON.parse(this.factory.parseOptions(JSON.stringify(request))) as Record<string, string>;
    const plan = parsePlan(this.factory.plan(this.engine(), JSON.stringify(normalized)));
    if (![plan.fps, plan.width, plan.height].every(Number.isSafeInteger) ||
      plan.fps <= 0 || plan.fps > 60 || plan.width <= 0 || plan.width > 7680 || plan.height <= 0 || plan.height > 4320 ||
      !Number.isFinite(plan.ui_scale) || plan.ui_scale <= 0 || plan.ui_scale > 4) throw new Error('The recording settings exceed snapshot bounds.');
    normalized['record-viewport'] = `${plan.width}x${plan.height}`;
    normalized['record-ui-scale'] = String(plan.ui_scale);
    normalized['record-framerate'] = String(plan.fps);
    const project = (keys: readonly string[]) => {
      const result: Record<string, string> = {};
      for (const name of keys) {
        const value = normalized[name];
        if (value === undefined || value === '') continue;
        if (!validSnapshotSetting(value)) throw new Error('The snapshot settings are invalid.');
        result[name] = value;
      }
      return result;
    };
    const settings = { options: project(SNAPSHOT_OPTION_KEYS), record: project(SNAPSHOT_RECORD_KEYS),
      plan: { fps: plan.fps, width: plan.width, height: plan.height, ui_scale: plan.ui_scale } };
    // Reserve one KiB for build identity and the server-injected snapshot reference
    // within the service's 16 KiB immutable recipe cap.
    if (new TextEncoder().encode(JSON.stringify(settings)).byteLength > 15 * 1024) throw new Error('The snapshot settings are too large.');
    return settings;
  }

  // --- open / close ---

  async open(params?: RecordUrlParams): Promise<void> {
    if (this.isOpen) {
      this.panel.focus();
      return;
    }
    this.opener = document.activeElement;
    this.factory = await loadRecordFactory(this.host.mock);
    this.form = this.initialForm(params);
    // The form starts from the live view again: a style or preset chosen last time is not in it.
    this.chosenStyle = '';
    this.chosenPreset = '';
    this.currentView = true;
    this.rangeExpanded = false;
    this.openMore = false;
    this.openReuse = false;
    this.openDetails = false;
    this.recipeNote = '';
    this.planJson = '';
    this.exact = null;
    this.confirmed = false;
    this.confirmedKey = '';
    this.choice = null;
    this.choicePromise = null;
    this.choiceKey = '';
    this.choiceDone = false;
    this.sourceConfirmed = false;
    this.startToken++;
    this.starting = false;
    this.result = null;
    this.runError = null;
    this.el.hidden = false;
    this.showConfig();
    this.panel.focus();
    this.schedulePlan(0, true);
  }

  focusProgress(): void {
    this.el.hidden = false;
    this.panel.focus();
  }

  /** Esc and the close button (REC-94). */
  private escape(): void {
    switch (this.screen) {
      case 'progress':
        if (this.body.querySelector('.rec-cancel-choice')) this.keepRecording();
        else this.askCancel();
        return;
      case 'failed':
        if (this.recording) return;
        this.close();
        return;
      case 'confirm':
        this.showConfig();
        return;
      default:
        this.close();
    }
  }

  close(): void {
    if (this.recording) return;
    this.startToken++;
    this.starting = false;
    this.confirmed = false;
    this.confirmedKey = '';
    this.choice = null;
    this.choicePromise = null;
    this.choiceKey = '';
    this.choiceDone = false;
    this.sourceConfirmed = false;
    this.dryRunToken++;
    this.previewToken++;
    window.clearTimeout(this.planTimer);
    window.clearTimeout(this.previewTimer);
    this.releaseRecorder();
    if (this.outputUrl) URL.revokeObjectURL(this.outputUrl);
    this.outputUrl = '';
    this.finishedBlob = null;
    this.el.hidden = true;
    this.body.replaceChildren(...kids());
    this.foot.replaceChildren(...kids());
    this.screen = 'config';
    if (this.opener instanceof HTMLElement && this.opener.isConnected) this.opener.focus({ preventScroll: true });
    else this.cb.returnFocus();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.startToken++;
    this.starting = false;
    this.sourceConfirmed = false;
    if (this.recording) {
      this.recording.requestStop('discard');
      void this.recording.discard();
      this.endRun();
    }
    // A file saved just before (a private run ended by sign-out stops and
    // saves first, F2 PR-121) may still be downloading: revoke its URL later.
    const url = this.outputUrl;
    const blob = this.finishedBlob;
    this.outputUrl = '';
    if (url) window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    this.close();
    if (hooksActive()) this.finishedBlob = blob;
    this.el.remove();
  }

  /** REC-118: free, lose the context, drop the drawing buffer. */
  private releaseRecorder(): void {
    const rec = this.recorder;
    this.recorder = null;
    this.recorderJson = '';
    if (!rec) return;
    let canvas: HTMLCanvasElement | null = null;
    try {
      canvas = rec.canvas;
    } catch {
      canvas = null;
    }
    try {
      rec.free();
    } catch {
      // Already freed.
    }
    if (canvas) {
      try {
        (canvas.getContext('webgl2') as WebGL2RenderingContext | null)?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {
        // A 2D (mock) canvas.
      }
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  private keyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      this.escape();
      return;
    }
    if (e.key !== 'Tab') return;
    // Focus trap (REC-94).
    const focusable = [...this.panel.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], summary, [tabindex="0"]')].filter(
      (el) => !el.hasAttribute('disabled') && el.offsetParent !== null,
    );
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (e.shiftKey && (document.activeElement === first || document.activeElement === this.panel)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  private announce(text: string): void {
    this.live.textContent = text;
  }

  // --- the form ---

  private engine(): GourceApp {
    const e = this.host.engine();
    if (!e) throw new Error('record_log_incomplete: The engine is not running.');
    return e;
  }

  private live_(name: string): string {
    try {
      return this.host.engine()?.get_option(name) ?? this.host.values().get(name) ?? '';
    } catch {
      return this.host.values().get(name) ?? '';
    }
  }

  /** A speed in seconds: what `auto` stands for in this history. */
  private secondsPerDay(value: string): string {
    if (value !== 'auto') return value || '10';
    return String(this.host.engine()?.suited_seconds_per_day() ?? 10);
  }

  private liveSpeed(): Pick<Form, 'spd' | 'timeScale' | 'autoSkip'> {
    return {
      spd: this.secondsPerDay(this.live_('seconds-per-day')),
      timeScale: this.live_('time-scale') || '1',
      autoSkip: this.live_('auto-skip-seconds') || '3',
    };
  }

  /** After a style or preset has set the speed fields: they are still the live view's, or a speed of their own. A length asked for stays. */
  private speedSet(): void {
    const f = this.form;
    if (f.length !== 'screen' && f.length !== 'speed') return;
    const live = this.liveSpeed();
    f.length = f.spd === live.spd && f.timeScale === live.timeScale && f.autoSkip === live.autoSkip ? 'screen' : 'speed';
  }

  /** The length asked for, in seconds; null when the speed decides. Throws for one that is no length. */
  private targetSeconds(): number | null {
    const { length, seconds } = this.form;
    if (length === 'screen' || length === 'speed') return null;
    const target = Number(length === 'custom' ? seconds.trim() || NaN : length);
    if (target >= 1 && target <= MAX_LENGTH) return target;
    throw new Error(`record_invalid_option: the 'length' must be 1 to ${MAX_LENGTH} seconds`);
  }

  /** Sets the speed for the length asked for. */
  private fitLength(): void {
    const target = this.targetSeconds();
    if (target === null) return;
    const options = this.options();
    delete options['seconds-per-day'];
    const json = JSON.stringify(options);
    const key = `${target} ${json}`;
    if (key !== this.fitKey) {
      const speed = this.factory!.secondsPerDay(this.engine(), json, target);
      this.fitKey = key;
      this.fitSpeed = speed === undefined ? this.liveSpeed().spd : String(speed);
    }
    this.form.spd = this.fitSpeed;
    this.showSpeed();
  }

  private showSpeed(): void {
    for (const key of ['spd', 'timeScale', 'autoSkip'] as const) {
      const input = this.refs[key];
      if (input && input.value !== this.form[key]) input.value = this.form[key];
    }
  }

  private publicSource(): boolean {
    return this.host.source.kind === 'repo' && !this.host.source.private;
  }

  private initialForm(params?: RecordUrlParams): Form {
    const url = params?.options ?? {};
    const download = url[DOWNLOAD_KEY] === '1';
    const remembered = download ? {} : loadRemembered();
    const length = url[LENGTH_KEY];
    const rec = (name: string) => url[name] ?? remembered[name] ?? RECORD_OPTIONS_BY_NAME.get(name)!.default;
    this.supplied = new Set(Object.keys(url));
    const viewport = rec('record-viewport');
    const presets = SIZE_PRESETS.map((p) => p.value);
    const size = viewport === '' ? 'match' : presets.includes(viewport) ? viewport : 'custom';
    const tail = rec('record-tail-seconds');
    const max = rec('record-max-seconds');
    const loop = this.live_('loop') === 'true';
    const start = this.live_('start-date');
    const stop = this.live_('stop-date');
    const liveTitle = this.live_('title');
    const hidden = new Set(this.live_('hide').split(',').filter((s) => s !== '' && !NOT_OFFERED.has(s)));
    const fps = rec('record-framerate');
    const normalized = normalizeLength(length, size, fps);
    return {
      download,
      size,
      custom: size === 'custom' ? viewport : '',
      fps,
      quality: rec('record-quality'),
      length: normalized.length,
      seconds: normalized.seconds,
      ...this.liveSpeed(),
      range: start || stop ? 'dates' : 'all',
      startDate: start,
      stopDate: stop,
      ends: loop ? 'loop' : tail === '-1' ? 'until-left' : 'tail',
      tail: tail === '-1' ? '5' : tail,
      max: max === '0' && loop ? '60' : max === '0' ? '' : max,
      hidden,
      key: this.live_('key') === 'true',
      agentKey: this.live_('agent-key') === 'true',
      titleOn: true,
      title: liveTitle || (this.publicSource() ? this.host.display : ''),
      branding: onOff(rec('record-branding')) ?? true,
      titleCard: onOff(rec('record-title-card')) ?? true,
      invalid: Object.fromEntries(
        (['record-branding', 'record-title-card'] as const).flatMap((k) => (onOff(rec(k)) === null ? [[k, rec(k)]] : [])),
      ),
      cardName: url['record-card-name'] ?? (liveTitle || repoCardName(this.host.display, this.host.source.kind !== 'file' && !this.host.source.private)),
      name: url['record-name'] ?? '',
      metadata: url['record-metadata'] ?? (this.publicSource() ? 'embed' : 'none'),
      hardware: rec('record-hardware'),
      bitrate: rec('record-bitrate'),
      keyframe: rec('record-keyframe-seconds'),
      layout: rec('record-layout'),
      extra: { 'record-ui-scale': rec('record-ui-scale'), 'record-format': rec('record-format') },
    };
  }

  /** The hide elements the engine accepts, in Gource's order, plus F1's `decorations`. */
  private hideElements(): string[] {
    const candidates = [...new Set<string>([...HIDE_ELEMENTS, 'decorations'])].filter((e) => !NOT_OFFERED.has(e));
    const f = this.factory!;
    return candidates.filter((e) => {
      try {
        f.parseOptions(JSON.stringify({ hide: e }));
        return true;
      } catch {
        return false;
      }
    });
  }

  private supportsAgentKey(): boolean {
    try {
      return this.host.engine()?.get_option('agent-key') !== undefined;
    } catch {
      return false;
    }
  }

  /** Viewport value of the form: `''` for match window. */
  private viewport(): string {
    const f = this.form;
    if (f.size === 'match') return '';
    if (f.size === 'custom') return f.custom.trim();
    return f.size;
  }

  /** The live view's position as `start-position` takes it. */
  private logFraction(): number {
    const status = this.host.status();
    return status?.log_fraction ?? status?.fraction ?? 0;
  }

  /** The dialog's request: Gource overrides plus `record-*` options (recording.md section 5.2). */
  private options(): Record<string, string> {
    const f = this.form;
    const o: Record<string, string> = { ...f.extra };
    o['seconds-per-day'] = f.spd.trim();
    o['time-scale'] = f.timeScale.trim();
    o['auto-skip-seconds'] = f.autoSkip.trim();
    o['hide'] = [...f.hidden].join(',');
    o['title'] = f.titleOn ? f.title : '';
    o['key'] = String(f.key);
    if (this.supportsAgentKey()) o['agent-key'] = String(f.agentKey);
    o['start-position'] = '';
    o['start-date'] = '';
    o['stop-date'] = '';
    if (f.range === 'current') {
      const fraction = this.logFraction();
      if (fraction > 0 && fraction < 1) o['start-position'] = String(Math.round(fraction * 1e6) / 1e6);
    } else if (f.range === 'dates') {
      o['start-date'] = f.startDate.trim();
      o['stop-date'] = f.stopDate.trim();
    }
    o['loop'] = String(f.ends === 'loop');
    o['record-framerate'] = f.fps;
    o['record-viewport'] = this.viewport();
    o['record-quality'] = f.quality;
    o['record-tail-seconds'] = f.ends === 'until-left' ? '-1' : f.tail.trim() || '5';
    o['record-max-seconds'] = f.max.trim() || '0';
    o['record-metadata'] = f.metadata;
    o['record-name'] = f.name.trim();
    o['record-hardware'] = f.hardware;
    o['record-bitrate'] = f.bitrate.trim() || '0';
    o['record-keyframe-seconds'] = f.keyframe.trim() || '2';
    o['record-layout'] = f.layout;
    o['record-branding'] = f.invalid['record-branding'] ?? (f.branding ? 'on' : 'off');
    o['record-title-card'] = f.invalid['record-title-card'] ?? (f.titleCard ? 'on' : 'off');
    o['record-card-name'] = f.cardName.trim();
    o['record-history'] = this.host.source.partial ? 'partial' : 'complete';
    return o;
  }

  private optionsJson(): string {
    return JSON.stringify(this.options());
  }

  /** The record-* subset as the dialog would put it in a link or remember it. */
  private recordOptions(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.options())) if (k.startsWith('record-')) out[k] = v;
    return out;
  }

  // --- configuration screen ---

  private matchedFormatId(): QuickFormat['id'] | '' {
    const f = this.form;
    for (const fmt of QUICK_FORMATS) {
      const sameLength =
        (fmt.length === 'screen' && f.length === 'screen') ||
        (fmt.length === '30' && (f.length === '30' || (f.length === 'custom' && f.seconds.trim() === '30'))) ||
        (fmt.length === '15' && (f.length === '15' || (f.length === 'custom' && f.seconds.trim() === '15')));
      if (sameLength && f.size === fmt.size && f.fps === fmt.fps) return fmt.id;
    }
    return '';
  }

  private styleDisplayLabel(): string {
    if (this.currentView) return 'Current view';
    if (this.chosenStyle === 'default') return 'Default';
    const found = STYLE_PRESETS.find((p) => p.id === this.chosenStyle);
    if (found) return found.label;
    if (this.chosenPreset) return this.chosenPreset;
    return 'Custom look';
  }

  private rangeDisplayLabel(): string {
    const f = this.form;
    if (f.range === 'current') return 'From current position';
    if (f.range === 'dates') {
      const a = f.startDate.trim();
      const b = f.stopDate.trim();
      return a || b ? `Dates (${a || 'start'} to ${b || 'end'})` : 'Dates';
    }
    return 'Whole history';
  }

  private cardsSummaryLabel(): string {
    const f = this.form;
    if (f.branding && f.titleCard) return 'Title & end cards on';
    if (f.branding) return 'End card on';
    if (f.titleCard) return 'Title card on';
    return 'No cards';
  }

  private previewDimensions(): { width: number; height: number } {
    const p = this.plan;
    if (p && p.width > 0 && p.height > 0) return { width: p.width, height: p.height };
    const vp = this.viewport();
    const m = /^(\d+)x(\d+)$/.exec(vp);
    if (m) return { width: Number(m[1]), height: Number(m[2]) };
    const s = this.host.status();
    if (s?.width && s?.height) return { width: s.width - (s.width % 2), height: s.height - (s.height % 2) };
    return { width: 1920, height: 1080 };
  }

  private syncPreviewShape(): void {
    const canvas = this.preview;
    if (!canvas) return;
    const { width, height } = this.previewDimensions();
    const { shape } = aspectSummary(width, height);
    canvas.classList.remove('shape-landscape', 'shape-portrait', 'shape-square', 'shape-custom');
    canvas.classList.add(shape);
  }

  private syncFormatButtons(): void {
    const active = this.matchedFormatId();
    for (const btn of this.body.querySelectorAll<HTMLButtonElement>('[data-format]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.format === active));
    }
  }

  private syncSummaryLines(): void {
    const { width: reqW, height: reqH } = this.previewDimensions();
    const cand = this.resolvedChoice(this.plan)?.candidate;
    const downgraded = cand !== undefined && (cand.width !== reqW || cand.height !== reqH);
    const width = cand?.width ?? reqW;
    const height = cand?.height ?? reqH;
    const { label: aspect } = aspectSummary(width, height);
    const fps = this.plan?.fps ?? (Number(this.form.fps) || 60);
    const q = this.form.quality;
    const qLabel = q ? q[0]!.toUpperCase() + q.slice(1) : 'High';
    const subline = this.body.querySelector<HTMLElement>('.rec-summary-subline');
    if (subline) {
      subline.textContent = downgraded
        ? `${width}x${height} (${aspect}; reduced from ${reqW}x${reqH}) · ${fps} fps · ${qLabel}`
        : `${width}x${height} (${aspect}) · ${fps} fps · ${qLabel}`;
    }
    const muted = this.body.querySelector<HTMLElement>('.rec-summary-muted');
    if (muted) muted.textContent = `${this.styleDisplayLabel()} · ${this.cardsSummaryLabel()}`;
    const moreVal = this.body.querySelector<HTMLElement>('.rec-fold-more .rec-fold-value');
    if (moreVal) moreVal.textContent = `${width}x${height} · ${fps} fps · ${this.styleDisplayLabel()}`;
  }

  /** Applies one of the three quick formats while preserving Range, browser-download choice and overlays. */
  private applyQuickFormat(fmt: QuickFormat): void {
    const f = this.form;
    f.length = fmt.length;
    if (fmt.length === '30' || fmt.length === '15') f.seconds = fmt.length;
    if (fmt.length === 'screen') {
      Object.assign(f, this.liveSpeed());
      this.showSpeed();
    }
    f.size = fmt.size;
    f.fps = fmt.fps;
    for (const k of ['record-viewport', 'record-framerate', 'seconds-per-day', LENGTH_KEY]) this.supplied.delete(k);
    // Sync DOM radio controls in-place without destroying focus.
    const sizeRadio = this.refs[`size:${fmt.size}`] as HTMLInputElement | undefined;
    if (sizeRadio) sizeRadio.checked = true;
    const fpsRadio = this.refs[`fps:${fmt.fps}`] as HTMLInputElement | undefined;
    if (fpsRadio) fpsRadio.checked = true;
    for (const v of ['screen', 'custom', 'speed'] as const) {
      const r = this.refs[`length:${v}`] as HTMLInputElement | undefined;
      if (r) r.checked = f.length === v;
    }
    const secInput = this.refs['seconds'] as HTMLInputElement | undefined;
    if (secInput) secInput.value = f.seconds;
    this.confirmed = false;
    this.confirmedKey = '';
    this.exact = null;
    this.syncFormatButtons();
    this.syncVisibility();
    this.syncPreviewShape();
    this.syncSummaryLines();
    this.announce(`Selected ${fmt.label}: ${fmt.size}, ${fmt.fps} fps.`);
    this.previewImmediate = true;
    this.flushPlan();
  }

  private showConfig(): void {
    this.screen = 'config';
    this.setHead('Record video', 'record');
    const f = this.form;
    this.refs = {};
    const changed = (key: string, immediate = false) => {
      this.supplied.delete(key);
      if (key === 'seconds-per-day') this.supplied.delete(LENGTH_KEY);
      this.confirmed = false;
      this.confirmedKey = '';
      this.syncFormatButtons();
      this.syncPreviewShape();
      this.syncSummaryLines();
      if (immediate && LADDER_KEYS.has(key)) {
        this.flushPlan();
        return;
      }
      if (LADDER_KEYS.has(key)) {
        this.choice = null;
        this.choicePromise = null;
        this.choiceKey = '';
        this.choiceDone = false;
        this.renderPlan();
      }
      this.schedulePlan(PLAN_DELAY_MS);
    };
    /** If a user manually edits size/fps while Quick share or Vertical clip was active, expose that length as Custom length so nothing stays hidden. */
    const detachQuickLength = () => {
      if (f.length !== '30' && f.length !== '15') return;
      if (this.matchedFormatId() !== '') return;
      f.seconds = f.length;
      const secInput = this.refs['seconds'] as HTMLInputElement | undefined;
      if (secInput) secInput.value = f.seconds;
      this.setLength('custom');
    };
    const pillRadios = <T extends string>(
      name: string,
      items: Array<{ value: T; label: string; note?: string; disabled?: boolean }>,
      get: () => T,
      set: (v: T) => void,
      key: string,
      ariaLabel?: string,
    ) =>
      h(
        'div.rec-pill-list',
        ariaLabel ? { role: 'group', 'aria-label': ariaLabel } : {},
        ...items.map((it) => {
          const input = h('input', { type: 'radio', name: `rec-${name}`, value: it.value, checked: get() === it.value, disabled: it.disabled === true });
          input.addEventListener('change', () => {
            if (!input.checked) return;
            if (name === 'length' && it.value === 'custom' && (f.length === '30' || f.length === '15')) {
              f.seconds = f.length;
              const secInput = this.refs['seconds'] as HTMLInputElement | undefined;
              if (secInput) secInput.value = f.seconds;
            }
            set(it.value);
            if (name === 'size' || name === 'fps') detachQuickLength();
            if (name === 'length') this.lengthChosen();
            if (name === 'size' || name === 'length' || name === 'range' || name === 'ends') this.syncVisibility();
            changed(key, true);
          });
          this.refs[`${name}:${it.value}`] = input;
          return h('label.rec-pill-radio', {}, input, h('span', {}, it.label), it.note ? h('small', {}, it.note) : null);
        }),
      );
    const text = (key: keyof Form & string, label: string, attrs: Record<string, string | number | boolean> = {}, optKey: string = key) => {
      const id = `rec-in-${key}`;
      const input = h('input.rec-input', { id, type: 'text', value: String(f[key] ?? ''), autocomplete: 'off', spellcheck: 'false', ...attrs });
      input.addEventListener('input', () => {
        (f as unknown as Record<string, string>)[key] = input.value;
        // A speed typed is a speed of one's own; the other two also go with a length.
        if (key === 'spd' || ((key === 'timeScale' || key === 'autoSkip') && f.length === 'screen')) this.setLength('speed');
        if (key === 'custom') detachQuickLength();
        changed(optKey);
      });
      this.refs[key] = input;
      return h('label.rec-inline', { for: id }, h('span', {}, label), input);
    };

    // --- 1. Preview + Estimate hero (fixed stage height -> 0px jump) ---
    this.preview = h('canvas.rec-preview', { width: 320, height: 180, 'aria-label': 'Preview of the recording' });
    const previewStage = h('div.rec-preview-stage', {}, this.preview, h('span.rec-preview-state', {}));
    const summary = h(
      'div.rec-summary',
      {},
      h('p.rec-estimate', { 'aria-live': 'polite' }),
      h('p.rec-summary-subline', {}),
      h('p.rec-summary-muted', {}),
      h('button.btn.btn-small.rec-widen', { type: 'button', hidden: true, onclick: () => this.useEntireHistory() }, 'Use entire history'),
      h('p.rec-dry-state', {}),
      h('p.rec-encoder-notice', { hidden: true }),
      h('ul.rec-warnings', {}),
    );
    const hero = h('div.rec-hero', {}, previewStage, summary);

    // --- 2. Single-row Quick Format buttons ---
    const activeFmt = this.matchedFormatId();
    const formatRow = h(
      'div.rec-format-row',
      { role: 'group', 'aria-label': 'Quick video format' },
      ...QUICK_FORMATS.map((fmt) =>
        h(
          'button.rec-format-btn',
          {
            type: 'button',
            'data-format': fmt.id,
            'aria-pressed': String(activeFmt === fmt.id),
            onclick: () => this.applyQuickFormat(fmt),
          },
          h('span.rec-format-top', {}, aspectIcon(fmt.icon), h('span.rec-format-name', {}, fmt.label)),
          h('span.rec-format-meta', {}, fmt.meta),
        ),
      ),
    );

    // --- 3. Compact Length fieldset (no duplicate duration shortcuts) ---
    const lengthChoices = pillRadios<Length>(
      'length',
      [
        { value: 'screen', label: 'Same as on screen' },
        { value: 'custom', label: 'Custom length' },
        { value: 'speed', label: 'Custom speed' },
      ],
      () => f.length,
      (v) => (f.length = v),
      'seconds-per-day',
    );
    const seconds = text('seconds', 'Seconds', { inputmode: 'decimal' }, 'seconds-per-day');
    seconds.classList.add('rec-seconds');
    const speedDetails = h(
      'details.rec-speed',
      { open: f.length === 'speed', hidden: f.length !== 'custom' && f.length !== 'speed' },
      h('summary', {}, 'Speed'),
      h(
        'div.rec-row',
        {},
        text('spd', 'Seconds per day', { inputmode: 'decimal' }, 'seconds-per-day'),
        text('timeScale', 'Time scale', { inputmode: 'decimal' }, 'time-scale'),
        text('autoSkip', 'Auto-skip after (s)', { inputmode: 'decimal' }, 'auto-skip-seconds'),
      ),
    );
    const lengthField = h(
      'fieldset.rec-card-box.rec-length-box',
      {},
      h('legend', {}, 'Length'),
      lengthChoices,
      seconds,
      h('p.rec-error', { 'data-for': 'length' }),
      speedDetails,
      h('p.rec-error', { 'data-for': 'seconds-per-day time-scale auto-skip-seconds' }),
    );

    // --- 4. Compact Range box (Whole history visible; Change… reveals current/dates) ---
    const fraction = this.logFraction();
    const showAllRanges = this.rangeExpanded || f.range !== 'all';
    const rangeRadio = (value: Range, label: string, disabled = false, extraClass?: string) => {
      const input = h('input', { type: 'radio', name: 'rec-range', value, checked: f.range === value, disabled });
      input.addEventListener('change', () => {
        if (!input.checked) return;
        f.range = value;
        if (value !== 'all') this.rangeExpanded = true;
        this.syncVisibility();
        changed('start-date');
      });
      this.refs[`range:${value}`] = input;
      const lbl = h('label.rec-pill-radio', extraClass ? { class: extraClass } : {}, input, h('span', {}, label));
      if (extraClass && !showAllRanges) lbl.hidden = true;
      return lbl;
    };
    const changeRangeBtn = h(
      'button.btn.btn-small.btn-ghost.rec-range-change',
      {
        type: 'button',
        hidden: showAllRanges,
        onclick: () => {
          this.rangeExpanded = true;
          this.syncVisibility();
          const cur = this.refs['range:current'] as HTMLInputElement | undefined;
          const dates = this.refs['range:dates'] as HTMLInputElement | undefined;
          (cur && !cur.disabled ? cur : dates)?.focus();
        },
      },
      'Change…',
    );
    const datesRow = h('div.rec-row.rec-dates', {}, text('startDate', 'From', { placeholder: 'YYYY-MM-DD' }, 'start-date'), text('stopDate', 'To', { placeholder: 'YYYY-MM-DD' }, 'stop-date'));
    const rangeBox = h(
      'div.rec-card-box.rec-range-box',
      {},
      h(
        'div.rec-range-row',
        {},
        h(
          'div.rec-range-left',
          { role: 'radiogroup', 'aria-label': 'Range' },
          h('span.rec-range-label', {}, 'Range'),
          rangeRadio('all', 'Whole history'),
          rangeRadio('current', 'From current position', !(fraction > 0 && fraction < 1), 'rec-range-extra'),
          rangeRadio('dates', 'Dates', false, 'rec-range-extra'),
        ),
        changeRangeBtn,
      ),
      datesRow,
      h('p.rec-note.rec-current-note', {}, 'Starts with the files and tree at this position, then plays subsequent changes. Camera: automatic.'),
      h('p.rec-error', { 'data-for': 'start-date stop-date start-position' }),
    );

    // --- 5. Visible browser-download toggle when file picker exists ---
    let downloadRow: HTMLElement | null = null;
    if (this.filePicker()) {
      const downloadInput = h('input', { type: 'checkbox', checked: f.download });
      downloadInput.addEventListener('change', () => {
        f.download = downloadInput.checked;
        this.supplied.delete(DOWNLOAD_KEY);
        this.confirmed = false;
        this.syncVisibility();
        this.renderPlan();
      });
      this.refs['download'] = downloadInput;
      downloadRow = h(
        'div.rec-download-row',
        {},
        h('label.rec-check', {}, downloadInput, h('span', {}, 'Use browser download')),
        h('p.rec-note.rec-download-note', { hidden: !f.download }, `Builds the video in memory (up to ${formatBytes(BLOB_CAP)}) and downloads it when done.`),
      );
    }

    // --- 6. Disclosure 1: Edit video, size & overlays ---
    const match = this.matchLabel();
    const sizePills = pillRadios(
      'size',
      [
        { value: 'match', label: 'Match window', note: match },
        ...SIZE_PRESETS.map((p) => ({ value: p.value, label: p.label, note: p.note })),
        { value: 'custom', label: 'Custom' },
      ],
      () => f.size,
      (v) => (f.size = v),
      'record-viewport',
      'Size',
    );
    const customInput = text('custom', 'Width x height', { placeholder: '1600x900', 'aria-describedby': 'rec-err-viewport' }, 'record-viewport');
    customInput.classList.add('rec-custom');

    const fpsPills = pillRadios(
      'fps',
      FRAME_RATES.map((v) => ({ value: v, label: `${v} fps` })),
      () => f.fps,
      (v) => (f.fps = v),
      'record-framerate',
      'Frame rate',
    );
    const qualityPills = pillRadios(
      'quality',
      [
        { value: 'standard', label: 'Standard' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' },
      ],
      () => f.quality,
      (v) => (f.quality = v),
      'record-quality',
      'Quality',
    );

    // Visual style (Look only — clearly separate from browser setups & .recipe.json)
    const styleChoices: Array<{ value: 'current' | StyleChoice; label: string }> = [
      { value: 'current', label: 'Current view' },
      { value: 'default', label: 'Default' },
      ...STYLE_PRESETS.map((p) => ({ value: p.id as StyleChoice, label: p.label })),
    ];
    const currentStyleChoice: 'current' | StyleChoice | '' = this.currentView ? 'current' : this.chosenStyle;
    const stylePills = h(
      'div.rec-pill-list',
      { role: 'group', 'aria-label': 'Visual style' },
      ...styleChoices.map((s) => {
        const input = h('input', { type: 'radio', name: 'rec-style', value: s.value, checked: currentStyleChoice === s.value });
        input.addEventListener('change', () => {
          if (!input.checked) return;
          if (s.value === 'current') {
            this.currentView = true;
            this.chosenStyle = '';
            this.chosenPreset = '';
            this.applyCurrentView();
          } else {
            this.currentView = false;
            this.chosenStyle = s.value;
            this.chosenPreset = '';
            this.applyStyle(stylePreset(s.value));
          }
        });
        this.refs[`style:${s.value}`] = input;
        return h('label.rec-pill-radio', {}, input, h('span', {}, s.label));
      }),
    );

    const endsPills = pillRadios(
      'ends',
      [
        { value: 'tail', label: 'After the last commit' },
        { value: 'until-left', label: 'Until every user has left (about 12 s after the last commit)' },
        { value: 'loop', label: 'Loop' },
      ],
      () => f.ends,
      (v) => {
        f.ends = v;
        if (v === 'loop' && !f.max.trim()) {
          f.max = '60';
          const m = this.refs['max'] as HTMLInputElement | undefined;
          if (m) m.value = '60';
        }
      },
      'record-tail-seconds',
      'Ends',
    );

    const show = h('div.rec-show');
    for (const el of this.hideElements()) {
      const input = h('input', { type: 'checkbox', checked: !f.hidden.has(el) });
      input.addEventListener('change', () => {
        if (input.checked) f.hidden.delete(el);
        else f.hidden.add(el);
        changed('hide');
      });
      this.refs[`show:${el}`] = input;
      show.append(h('label.rec-check', {}, input, h('span', {}, HIDE_LABELS[el] ?? el[0]!.toUpperCase() + el.slice(1))));
    }
    const check = (key: 'key' | 'agentKey' | 'titleOn' | 'branding' | 'titleCard', label: string, optKey: string) => {
      const input = h('input', { type: 'checkbox', checked: f[key] });
      input.addEventListener('change', () => {
        f[key] = input.checked;
        if (optKey === 'record-branding' || optKey === 'record-title-card') delete f.invalid[optKey];
        this.syncVisibility();
        changed(optKey);
      });
      this.refs[key] = input;
      return h('label.rec-check', {}, input, h('span', {}, label));
    };
    show.append(check('key', 'File extension key', 'key'));
    if (this.supportsAgentKey()) show.append(check('agentKey', 'Agent key', 'agent-key'));
    const titleRow = h('div.rec-row', {}, check('titleOn', 'Title', 'title'), text('title', 'Title text', { placeholder: 'No title' }, 'title'));
    // Branding is on by default and anyone can turn it off: it is never a paid feature.
    const cardsRow = h(
      'div.rec-row.rec-cards',
      {},
      check('branding', 'gource.online mark and end card', 'record-branding'),
      check('titleCard', 'Title card', 'record-title-card'),
      text('cardName', 'Name on cards', { placeholder: 'No name', maxlength: 100 }, 'record-card-name'),
    );
    const frameActions = h(
      'div.rec-row.rec-frame-actions',
      {},
      h('button.btn.btn-small', { type: 'button', onclick: () => this.schedulePreview(0) }, 'Refresh preview'),
      h('button.btn.btn-small.rec-still', { type: 'button', onclick: () => void this.saveStill() }, 'Save frame as PNG'),
    );

    const moreFold = h(
      'details.rec-fold.rec-fold-more',
      { open: this.openMore },
      h(
        'summary',
        {},
        h('span.rec-fold-left', {}, icon('sliders'), 'Edit video, size & overlays'),
        h('span.rec-fold-value', {}),
      ),
      h(
        'div.rec-fold-body',
        {},
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'Size'),
          sizePills,
          customInput,
          h('p.rec-error#rec-err-viewport', { 'data-for': 'record-viewport' }),
          h('p.rec-note', {}, 'Camera: automatic. Your zoom and rotation are not recorded.'),
        ),
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'Frame rate & quality'),
          fpsPills,
          h('div.rec-sub-gap', {}, qualityPills),
        ),
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'Visual style ', h('span.rec-mark', {}, 'Look only · keeps size & length')),
          stylePills,
        ),
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'Ends'),
          endsPills,
          h('div.rec-row', {}, text('tail', 'Tail (s)', { inputmode: 'decimal' }, 'record-tail-seconds'), text('max', 'Maximum length (s)', { inputmode: 'decimal', placeholder: 'none' }, 'record-max-seconds')),
          h('p.rec-error', { 'data-for': 'record-tail-seconds record-max-seconds loop' }),
        ),
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'Show & overlays'),
          show,
          titleRow,
          cardsRow,
          h('p.rec-note', {}, 'The video can contain flashing (beams and bloom); untick Bloom to soften it.'),
          this.live_('ai-filter') && this.live_('ai-filter') !== 'all' ? h('p.rec-note', {}, 'The video will show the AI filter line.') : null,
          frameActions,
        ),
      ),
    );
    moreFold.addEventListener('toggle', () => (this.openMore = moreFold.open));

    // --- 7. Disclosure 2: Reusable setups & recipe files ---
    const reuseFold = this.reuseFoldBox();

    // --- 8. Disclosure 3: Details (exact summary text "Details") ---
    const details = this.detailsBox();

    // A repository is known to be private; a log a page handed over only may be.
    const privateWarn = this.host.source.private
      ? h('p.rec-warn.rec-private-warn', {}, this.host.source.kind === 'repo'
          ? 'The video shows names and paths from a private repository.'
          : 'This log may come from a private repository: the video shows its names and paths.')
      : null;

    this.body.replaceChildren(...kids(
      hero,
      formatRow,
      lengthField,
      rangeBox,
      downloadRow,
      moreFold,
      reuseFold,
      details,
      privateWarn,
      this.recipeNote ? h('p.rec-note.rec-recipe-note', {}, this.recipeNote) : null,
      this.supplied.size > 0 ? h('p.rec-warn.rec-supplied', {}, 'Some recording options came from the link or a recipe; you will be asked to confirm them.') : null,
    ));

    const recordBtn = h('button.btn.btn-primary.rec-start', { type: 'button', onclick: () => this.recordClicked() }, recordIcon(), 'Record…');
    this.foot.replaceChildren(...kids(h('span.rec-spacer'), h('button.btn', { type: 'button', onclick: () => this.close() }, 'Cancel'), recordBtn));
    this.syncVisibility();
    this.syncPreviewShape();
    this.syncSummaryLines();
    this.renderPlan();
    if (this.plan && !this.plan.estimate.empty && this.planJson !== '') {
      this.schedulePreview(0);
    }
  }

  private matchLabel(): string {
    const p = this.plan;
    if (p && p.match_window) return `${p.width}x${p.height}`;
    const s = this.host.status();
    const w = s?.width;
    const hh = s?.height;
    return w && hh ? `${w - (w % 2)}x${hh - (hh % 2)}` : 'the window';
  }

  /** A length chosen in the list. */
  private lengthChosen(): void {
    const f = this.form;
    if (f.length === 'screen') {
      Object.assign(f, this.liveSpeed());
      this.showSpeed();
    }
    this.openSpeed();
  }

  /** Chooses `length` in the list for the viewer. */
  private setLength(length: Length): void {
    this.form.length = length;
    const radio = this.refs[`length:${length}`] as HTMLInputElement | undefined;
    if (radio) radio.checked = true;
    this.syncFormatButtons();
    this.syncVisibility();
  }

  /** A speed of one's own is set in the speed fields. */
  private openSpeed(): void {
    const details = this.body.querySelector<HTMLDetailsElement>('.rec-speed');
    if (details && this.form.length === 'speed') details.open = true;
  }

  private syncVisibility(): void {
    const f = this.form;
    const q = (sel: string) => this.body.querySelector<HTMLElement>(sel);
    const custom = q('.rec-custom');
    if (custom) custom.hidden = f.size !== 'custom';
    const seconds = q('.rec-seconds');
    if (seconds) seconds.hidden = f.length !== 'custom';
    const speed = this.body.querySelector<HTMLDetailsElement>('.rec-speed');
    if (speed) {
      speed.hidden = f.length !== 'custom' && f.length !== 'speed';
      if (f.length === 'speed') speed.open = true;
    }
    const showAllRanges = this.rangeExpanded || f.range !== 'all';
    for (const extra of this.body.querySelectorAll<HTMLElement>('.rec-range-extra')) extra.hidden = !showAllRanges;
    const changeRange = q('.rec-range-change');
    if (changeRange) changeRange.hidden = showAllRanges;
    const dates = q('.rec-dates');
    if (dates) dates.hidden = f.range !== 'dates';
    const note = q('.rec-current-note');
    if (note) note.hidden = f.range !== 'current';
    const dlNote = q('.rec-download-note');
    if (dlNote) dlNote.hidden = !f.download;
    const tail = this.refs['tail'] as HTMLInputElement | undefined;
    if (tail) tail.disabled = f.ends !== 'tail';
    const title = this.refs['title'] as HTMLInputElement | undefined;
    if (title) title.disabled = !f.titleOn;
    const cardName = this.refs['cardName'] as HTMLInputElement | undefined;
    if (cardName) cardName.disabled = !f.branding && !f.titleCard;
  }

  private detailsBox(): HTMLElement {
    const f = this.form;
    const select = (key: 'hardware' | 'layout' | 'metadata', label: string, optKey: string, choices: Array<[string, string]>) => {
      const id = `rec-sel-${key}`;
      const sel = h('select.rec-input', { id }, ...choices.map(([v, l]) => h('option', { value: v, selected: f[key] === v }, l)));
      sel.addEventListener('change', () => {
        f[key] = sel.value;
        this.supplied.delete(optKey);
        this.confirmed = false;
        this.confirmedKey = '';
        if (LADDER_KEYS.has(optKey)) this.flushPlan();
        else this.schedulePlan(PLAN_DELAY_MS);
      });
      this.refs[key] = sel;
      return h('label.rec-inline', { for: id }, h('span', {}, label), sel);
    };
    const input = (key: 'bitrate' | 'keyframe' | 'name', label: string, optKey: string, placeholder: string) => {
      const id = `rec-in-${key}`;
      const el = h('input.rec-input', { id, type: 'text', value: f[key], placeholder, autocomplete: 'off' });
      el.addEventListener('input', () => {
        f[key] = el.value;
        this.supplied.delete(optKey);
        this.confirmed = false;
        this.confirmedKey = '';
        if (LADDER_KEYS.has(optKey)) {
          this.choice = null;
          this.choicePromise = null;
          this.choiceKey = '';
          this.choiceDone = false;
          this.renderPlan();
        }
        this.schedulePlan(PLAN_DELAY_MS);
      });
      this.refs[key] = el;
      return h('label.rec-inline', { for: id }, h('span', {}, label), el);
    };
    const fold = h(
      'details.rec-fold.rec-details',
      { open: this.openDetails },
      // Keep the summary strictly "Details" (exact match required by fixed agent labels).
      h('summary', {}, 'Details'),
      h(
        'div.rec-fold-body',
        {},
        h('p.rec-encoder', {}),
        h('div.rec-dry', {}, h('button.btn.btn-small.rec-dry-btn', { type: 'button', onclick: () => void this.dryRun() }, 'Calculate exact length')),
        h('dl.rec-facts', {}),
        h(
          'div.rec-row.rec-advanced',
          {},
          select('hardware', 'Encoder preference', 'record-hardware', [
            ['auto', 'Automatic'],
            ['prefer-hardware', 'Prefer hardware'],
            ['prefer-software', 'Prefer software'],
          ]),
          input('bitrate', 'Bitrate (Mbps, 0 = quality)', 'record-bitrate', '0'),
          input('keyframe', 'Keyframe every (s)', 'record-keyframe-seconds', '2'),
          select('layout', 'MP4 layout', 'record-layout', [
            ['auto', 'Automatic'],
            ['fragmented', 'Fragmented'],
            ['faststart', 'Faststart'],
          ]),
          select('metadata', 'Recipe in the file', 'record-metadata', [
            ['embed', 'Embed'],
            ['none', 'None'],
          ]),
          input('name', 'File name', 'record-name', 'derived'),
        ),
        h('p.rec-error', { 'data-for': 'record-hardware record-bitrate record-keyframe-seconds record-layout record-metadata record-name' }),
      ),
    );
    fold.addEventListener('toggle', () => (this.openDetails = fold.open));
    return fold;
  }

  /** The preset chosen in the list: applying it draws the dialog again, and the list must still show it. */
  private chosenPreset = '';
  /** Or the built-in style chosen there (#183). */
  private chosenStyle: StyleChoice | '' = '';
  /** Or the live view's look, which the form starts from ("Current view"). None of the three: a deleted preset's. */
  private currentView = true;

  private reuseFoldBox(): HTMLElement {
    const presets = loadPresets();
    if (!presets.has(this.chosenPreset)) this.chosenPreset = '';
    const option = (name: string) => h('option', { value: name, selected: name === this.chosenPreset }, name);
    const select = h(
      'select.rec-input',
      { id: 'rec-presets', 'aria-label': 'Saved browser setups' },
      h('option', { value: '', disabled: true, hidden: true, selected: this.chosenPreset === '' }, presets.size ? 'Choose a saved setup…' : 'No saved setups yet'),
      ...[...presets.keys()].map(option),
    );
    const del = h('button.btn.btn-small', { type: 'button', disabled: this.chosenPreset === '' }, 'Delete');
    select.addEventListener('change', () => {
      const name = select.value;
      if (!name) return;
      this.currentView = false;
      this.chosenStyle = '';
      this.chosenPreset = name;
      del.disabled = false;
      const values = presets.get(name);
      if (values) this.applyValues(values, false);
    });
    // Writes start from storage, not from the list shown: another tab or a
    // sign-out (F2 clears localStorage, PR-22) may have changed it since.
    del.addEventListener('click', () => {
      const stored = loadPresets();
      stored.delete(this.chosenPreset);
      savePresets(stored);
      this.chosenPreset = '';
      this.showConfig();
    });
    const name = h('input.rec-input', { type: 'text', placeholder: 'Setup name', 'aria-label': 'Setup name', autocomplete: 'off' });
    const save = h('button.btn.btn-small', { type: 'button' }, 'Save browser setup');
    const status = h('span.rec-preset-state', { role: 'status' });
    save.addEventListener('click', () => {
      const n = name.value.trim();
      if (!n) {
        name.focus();
        return;
      }
      const values = this.presetValues();
      const stored = loadPresets();
      const known = presets.has(n);
      stored.set(n, values);
      presets.set(n, values);
      const ok = savePresets(stored);
      status.textContent = ok ? `Saved "${n}" in this browser.` : 'This browser does not allow saving setups.';
      if (!ok) return;
      const placeholder = select.querySelector('option[disabled]');
      if (placeholder) placeholder.textContent = 'Choose a saved setup…';
      if (!known) select.append(option(n));
    });
    const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
    file.addEventListener('change', () => {
      const f = file.files?.[0];
      if (f) void this.importRecipe(f);
      file.value = '';
    });
    const load = h('button.btn.btn-small', { type: 'button', onclick: () => file.click() }, 'Load recipe (.json)…');
    const fold = h(
      'details.rec-fold.rec-fold-reuse',
      { open: this.openReuse },
      h(
        'summary',
        {},
        h('span.rec-fold-left', {}, layersIcon(), 'Reusable setups & recipe files'),
        h('span.rec-fold-value', {}, 'Browser setups · .recipe.json'),
      ),
      h(
        'div.rec-fold-body.rec-presets',
        {},
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'Saved in this browser ', h('span.rec-mark', {}, 'Reuse on any repo')),
          h('p.rec-note.rec-tight-note', {}, 'Keeps size, length, quality and look in this browser. Skips repository title and dates.'),
          h('div.rec-row', {}, select, del),
          h('div.rec-row', {}, name, save, status),
        ),
        h(
          'div.rec-fold-section',
          {},
          h('p.rec-fold-subhead', {}, 'JSON recipe file ', h('span.rec-mark', {}, '.recipe.json only')),
          h('p.rec-note.rec-tight-note', {}, 'Load or drop a ', h('code', {}, '.recipe.json'), ' file saved after a past video to reproduce every option (', h('code', {}, '.mp4'), ' videos are not imported).'),
          h('div.rec-row', {}, load, file),
        ),
      ),
    );
    fold.addEventListener('toggle', () => (this.openReuse = fold.open));
    return fold;
  }

  /** Dialog values a preset keeps: only reusable look and recording fields, never repository titles, dates or filters. */
  private presetValues(): Record<string, string> {
    const o = this.options();
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(o)) {
      if (!REUSABLE_PRESET_KEYS.has(k)) continue;
      out[k] = v;
    }
    // A speed found for this history is none for another: what it was found for is kept instead.
    const { length, seconds, spd } = this.form;
    if (length !== 'speed') {
      delete out['seconds-per-day'];
      out[LENGTH_KEY] = length === 'custom' ? seconds.trim() : length;
    } else if (spd === this.secondsPerDay('auto')) out['seconds-per-day'] = 'auto';
    return out;
  }

  /** Applies option values (a preset, or a recipe's `options` + `record`) to the form. */
  private applyValues(values: Record<string, string>, supplied: boolean): void {
    const f = this.form;
    const known = new Set<string>();
    const take = (name: string, fn: (v: string) => void) => {
      const v = values[name];
      if (v === undefined) return;
      fn(v);
      known.add(name);
      if (supplied && name.startsWith('record-')) this.supplied.add(name);
    };
    take('record-viewport', (v) => {
      if (v === '') f.size = 'match';
      else if (SIZE_PRESETS.some((p) => p.value === v)) f.size = v;
      else {
        f.size = 'custom';
        f.custom = v;
      }
    });
    take('record-framerate', (v) => (f.fps = v));
    take('record-quality', (v) => (f.quality = v));
    take('record-tail-seconds', (v) => {
      if (v === '-1') f.ends = f.ends === 'loop' ? 'loop' : 'until-left';
      else f.tail = v;
    });
    take('record-max-seconds', (v) => (f.max = v === '0' ? '' : v));
    take('record-metadata', (v) => (f.metadata = v));
    take('record-name', (v) => (f.name = v));
    take('record-hardware', (v) => (f.hardware = v));
    take('record-bitrate', (v) => (f.bitrate = v));
    take('record-keyframe-seconds', (v) => (f.keyframe = v));
    take('record-layout', (v) => (f.layout = v));
    for (const key of ['record-branding', 'record-title-card'] as const) {
      take(key, (v) => {
        const on = onOff(v);
        if (on === null) {
          f.invalid[key] = v;
        } else {
          delete f.invalid[key];
          if (key === 'record-branding') f.branding = on;
          else f.titleCard = on;
        }
      });
    }
    take('record-card-name', (v) => (f.cardName = v));
    take('record-ui-scale', (v) => (f.extra['record-ui-scale'] = v));
    take('record-format', (v) => (f.extra['record-format'] = v));
    take('time-scale', (v) => (f.timeScale = v));
    take('auto-skip-seconds', (v) => (f.autoSkip = v));
    take('seconds-per-day', (v) => {
      this.supplied.delete(LENGTH_KEY);
      f.spd = this.secondsPerDay(v);
      f.length = 'speed';
      this.speedSet();
    });
    if (!supplied) {
      take(LENGTH_KEY, (v) => {
        this.supplied.delete(LENGTH_KEY);
        if (v === 'screen') {
          f.spd = this.liveSpeed().spd;
          f.length = 'screen';
          this.speedSet();
        } else {
          const normalized = normalizeLength(v, f.size, f.fps);
          f.length = normalized.length;
          f.seconds = normalized.seconds;
        }
      });
    }
    take('hide', (v) => (f.hidden = new Set(v.split(',').filter((s) => s !== '' && !NOT_OFFERED.has(s)))));
    take('title', (v) => {
      f.title = v;
      f.titleOn = v !== '';
    });
    take('key', (v) => (f.key = v === 'true'));
    take('agent-key', (v) => (f.agentKey = v === 'true'));
    take('loop', (v) => {
      if (v === 'true') f.ends = 'loop';
      else if (f.ends === 'loop') f.ends = 'tail';
    });
    take('start-position', () => undefined);
    take('start-date', (v) => {
      f.startDate = v;
      if (v) f.range = 'dates';
    });
    take('stop-date', (v) => {
      f.stopDate = v;
      if (v) f.range = 'dates';
    });
    if (values['record-tail-seconds'] === '-1' && f.ends !== 'loop') f.ends = 'until-left';
    // The Gource options the dialog has no field for. A recipe's replace the dialog's. A saved preset sets the look:
    // its style options (a built-in style's, when it was saved after one) replace those set before it, a built-in
    // style's included, and the live view's show where it has none. Anything else it holds belongs to a run (a
    // stop position, filters) and stays out.
    if (supplied) {
      f.extra = { 'record-ui-scale': f.extra['record-ui-scale'] ?? 'auto', 'record-format': f.extra['record-format'] ?? 'mp4' };
      for (const [k, v] of Object.entries(values)) if (!known.has(k) && !k.startsWith('record-')) f.extra[k] = v;
    } else {
      this.clearStyleExtras();
      for (const [k, v] of Object.entries(values)) if (!known.has(k) && STYLE_OPTIONS.includes(k)) f.extra[k] = v;
    }
    this.exact = null;
    this.showConfig();
    this.schedulePlan(0);
  }

  /** Drops the style options the dialog has no field for, so the live view's show again. */
  private clearStyleExtras(): void {
    for (const name of STYLE_OPTIONS) if (!STYLE_FIELDS.has(name)) delete this.form.extra[name];
  }

  /**
   * "Current view": the recording's look is the live view's again, after a built-in style or a saved preset. The
   * recording's own settings (size, frame rate, quality, range, end) stay as they are.
   */
  private applyCurrentView(): void {
    const f = this.form;
    Object.assign(f, this.liveSpeed());
    this.speedSet();
    f.key = this.live_('key') === 'true';
    f.hidden = new Set(this.live_('hide').split(',').filter((s) => s !== '' && !NOT_OFFERED.has(s)));
    this.clearStyleExtras();
    this.confirmed = false;
    this.exact = null;
    this.showConfig();
    this.schedulePlan(0);
  }

  /**
   * A built-in style (#183; null: Gource's defaults): every style option of the recording takes the style's value, as
   * the panel sets them in the live view. The fields show theirs, the others go with the request. Mouse and progress
   * are never recorded (REC-11); every hide element a style does not set keeps its choice.
   */
  private applyStyle(preset: StylePreset | null): void {
    const f = this.form;
    const value = (name: string) => styleValue(preset, name);
    f.spd = this.secondsPerDay(value('seconds-per-day'));
    f.timeScale = value('time-scale');
    f.autoSkip = value('auto-skip-seconds');
    this.speedSet();
    f.key = value('key') === 'true';
    const style = new Set<string>(STYLE_HIDE_ELEMENTS);
    f.hidden = new Set([
      ...[...f.hidden].filter((e) => !style.has(e)),
      ...value('hide').split(',').filter((e) => e !== '' && !NOT_OFFERED.has(e)),
    ]);
    for (const name of STYLE_OPTIONS) {
      if (STYLE_FIELDS.has(name)) continue;
      // At its default the font scale is Gource's automatic one, which only an empty value brings back.
      f.extra[name] = name === 'font-scale' && isDefault(name, value(name)) ? '' : value(name);
    }
    this.confirmed = false;
    this.exact = null;
    this.showConfig();
    this.schedulePlan(0);
  }

  /** A recipe `.json` dropped on the dialog or chosen with the button (US-15). */
  private async importRecipe(file: File): Promise<void> {
    let recipe: Record<string, unknown>;
    try {
      if (file.size > 1 << 20) throw new Error('too large');
      recipe = JSON.parse(await file.text()) as Record<string, unknown>;
      if (recipe['v'] !== 1 || typeof recipe['options'] !== 'object' || typeof recipe['record'] !== 'object') throw new Error('not a recipe');
    } catch {
      this.recipeNote = `${file.name} is not a Gource recording recipe.`;
      this.showConfig();
      return;
    }
    const values: Record<string, string> = {};
    for (const part of [recipe['options'], recipe['record']]) {
      for (const [k, v] of Object.entries(part as Record<string, unknown>)) {
        if (typeof v === 'string') values[k] = v;
      }
    }
    // Rust validates every value (REC-105); an invalid one rejects the recipe.
    try {
      this.factory!.parseOptions(JSON.stringify(values));
    } catch (e) {
      this.recipeNote = `The recipe has an invalid value: ${parseWasmError(e, 'internal').text}`;
      this.showConfig();
      return;
    }
    const source = recipe['source'] as { path?: string } | undefined;
    const sameSource = !source?.path || source.path === this.host.source.path;
    this.recipeNote = `Loaded the recipe ${file.name}.` + (sameSource ? '' : ` It was made for ${source!.path}.`);
    if (recipe['build'] && recipe['build'] !== BUILD) this.recipeNote += ` Made with build ${String(recipe['build'])}; frames can differ.`;
    // The form is the recipe's now: the list names none of its entries.
    this.currentView = false;
    this.chosenStyle = '';
    this.chosenPreset = '';
    this.applyValues(values, true);
  }

  /** RPA-4: explicitly widen the recording copy, never the live view or an export. */
  private useEntireHistory(): void {
    this.form.range = 'all';
    this.form.startDate = '';
    this.form.stopDate = '';
    this.form.extra['stop-position'] = '';
    for (const key of ['start-date', 'stop-date', 'start-position', 'stop-position']) this.supplied.delete(key);
    this.confirmed = false;
    this.exact = null;
    this.planJson = '';
    this.showConfig();
    this.refs['range:all']?.focus();
    this.schedulePlan(0, true);
  }

  // --- plan, ladder, preview, dry run ---

  private previewImmediate = false;

  private schedulePlan(delay: number, immediatePreview = false): void {
    window.clearTimeout(this.planTimer);
    if (immediatePreview) this.previewImmediate = true;
    this.planTimer = window.setTimeout(() => this.updatePlan(), delay);
  }

  /** Applies a pending (debounced) form change now, so actions never see a stale plan. */
  private flushPlan(): void {
    window.clearTimeout(this.planTimer);
    this.updatePlan();
  }

  private updatePlan(): void {
    if (!this.factory || this.screen !== 'config') return;
    let fitError: unknown = null;
    try {
      this.fitLength();
    } catch (e) {
      fitError = e;
    }
    const json = this.optionsJson();
    if (json === this.planJson && this.plan && !fitError) return;
    this.planJson = json;
    this.confirmed = false;
    this.confirmedKey = '';
    this.dryRunToken++;
    if (this.exact && this.exact.json !== json) this.exact = null;
    try {
      if (fitError) throw fitError;
      this.plan = parsePlan(this.factory.plan(this.engine(), json));
      this.planError = null;
    } catch (e) {
      this.plan = null;
      this.planError = parseWasmError(e, 'record_invalid_option');
    }
    if (this.plan && this.exact) this.applyExact();
    if (this.plan && !this.plan.estimate.empty) {
      void this.probeLadder(this.plan);
    }
    this.renderPlan();
    if (this.plan && !this.plan.estimate.empty) {
      const delay = this.previewImmediate ? 0 : PREVIEW_DELAY_MS;
      this.previewImmediate = false;
      this.schedulePreview(delay);
    }
  }

  private applyExact(): void {
    const p = this.plan;
    const ex = this.exact?.result;
    if (!p || !ex) return;
    const fps = p.fps;
    p.estimate.exact = true;
    p.estimate.frames = ex.frames;
    p.estimate.duration_s = ex.frames / fps;
    p.estimate.size_upper_bytes = ex.size_upper_bytes;
  }

  private resolvedChoice(plan: RecordPlan | null = this.plan): LadderChoice | null {
    if (!plan) return null;
    if (!this.choiceDone || this.choiceKey !== JSON.stringify(plan.ladder)) return null;
    return this.choice;
  }

  private isChoicePending(plan: RecordPlan | null = this.plan): boolean {
    if (!plan) return false;
    return !this.choiceDone || this.choiceKey !== JSON.stringify(plan.ladder);
  }

  private authorizedKey(plan: RecordPlan, width: number, height: number): string {
    return `${this.planJson}|${JSON.stringify(plan.ladder)}|${width}x${height}`;
  }

  private probeLadder(plan: RecordPlan): Promise<LadderChoice | null> {
    const key = JSON.stringify(plan.ladder);
    if (key === this.choiceKey && this.choicePromise) return this.choicePromise;
    this.choiceKey = key;
    this.choice = null;
    this.choiceDone = false;
    const promise = chooseCandidate(plan.ladder, (c) => this.factory!.isConfigSupported(c)).catch(() => null);
    this.choicePromise = promise;
    void promise.then((choice) => {
      if (this.choicePromise !== promise) return;
      this.choice = choice;
      this.choiceDone = true;
      if (!this.isOpen || this.disposed) return;
      if (this.screen === 'confirm') this.showConfirm();
      else this.renderPlan();
    });
    return promise;
  }

  private renderPlan(): void {
    if (this.screen !== 'config') return;
    const q = (sel: string) => this.body.querySelector<HTMLElement>(sel);
    for (const el of this.body.querySelectorAll<HTMLElement>('.rec-error')) el.textContent = '';
    const est = q('.rec-estimate');
    const enc = q('.rec-encoder');
    const encNotice = q('.rec-encoder-notice');
    const warn = q('.rec-warnings');
    const start = this.foot.querySelector<HTMLButtonElement>('.rec-start');
    const dryBtn = q('.rec-dry-btn') as HTMLButtonElement | null;
    const still = this.body.querySelector<HTMLButtonElement>('.rec-still');
    if (!est || !enc || !warn || !start) return;
    warn.replaceChildren(...kids());
    if (encNotice) {
      encNotice.hidden = true;
      encNotice.textContent = '';
      encNotice.classList.remove('rec-error', 'rec-warn');
    }
    const p = this.plan;
    const emptyRange = p?.estimate.empty === true || (!p && this.planError?.code === 'record_empty_run');
    const widen = q('.rec-widen');
    if (widen) widen.hidden = !emptyRange;
    let blocked: string | null = null;
    let startBlocked: string | null = null;
    if (!p) {
      const e = this.planError ?? { code: 'record_invalid_option', text: '' };
      const text = errorText(e);
      const target = emptyRange ? null : this.errorTarget(e.text);
      if (target) {
        target.textContent = text;
        const parentFold = target.closest<HTMLDetailsElement>('details');
        if (parentFold && !parentFold.open) parentFold.open = true;
      }
      est.textContent = target ? 'Fix the highlighted field to see the estimate.' : text;
      enc.textContent = '';
      blocked = text;
    } else if (p.estimate.empty) {
      est.textContent = ERROR_TEXT['record_empty_run']!;
      enc.textContent = '';
      blocked = ERROR_TEXT['record_empty_run']!;
    } else {
      const e = p.estimate;
      const size = formatBytes(e.size_upper_bytes);
      const about = clock(Math.round(e.about_s));
      const longest = clock(Math.round(e.upper_s));
      est.textContent = e.exact && e.frames !== null
        ? `Exactly ${clock(e.frames / p.fps)} (${formatCount(e.frames)} frames) · file up to ${size}`
        : `About ${about}${longest === about ? '' : `, up to ${longest}`} · file up to ${size}`;
      const c = this.choice;
      const probed = this.choiceDone && this.choiceKey === JSON.stringify(p.ladder);
      if (c && probed) {
        const cand = c.candidate;
        enc.textContent = `Encoder: ${profileName(cand.codec)}, ${hardwareWords(cand.hardware_acceleration)}, ${cand.width}x${cand.height}`;
        if (cand.note) {
          enc.append(h('span.rec-note', {}, ` (${cand.note})`));
          if (encNotice) {
            encNotice.hidden = false;
            encNotice.classList.add('rec-warn');
            encNotice.textContent = `Encoder note: ${cand.note} (${cand.width}x${cand.height}).`;
          }
        }
      } else if (probed) {
        enc.textContent = errorText({ code: 'record_no_encoder', text: '' });
        blocked = enc.textContent;
        if (encNotice) {
          encNotice.hidden = false;
          encNotice.classList.add('rec-error');
          encNotice.textContent = enc.textContent;
        }
      } else {
        enc.textContent = 'Encoder: checking…';
        // REC-13: ordinary Record must wait until the supported size and any downgrade note are visible before pressing Record.
        if (!this.needsConfirm()) {
          startBlocked = 'Checking which video size this browser can encode…';
        }
      }
      let target: number | null = null;
      try {
        target = this.targetSeconds();
      } catch {
        // The plan has the error.
      }
      const suited = target !== null || this.form.spd === this.secondsPerDay('auto');
      for (const w of p.warnings) {
        // A speed found for this history is no mistake, however fast.
        if (suited && (w === 'speed_very_fast' || w === 'speed_very_slow')) continue;
        const text = w === 'long_render' ? `The video can be up to ${Math.ceil(e.upper_s / 60)} minutes long; rendering it can take about as long.` : WARNINGS[w];
        if (text) warn.append(h('li', {}, text));
      }
      if (target !== null && this.form.ends !== 'loop' && !e.clipped && Math.abs((e.duration_s ?? e.about_s) / target - 1) > 0.15) {
        warn.append(h('li', {}, `This history cannot fill ${clock(target)}: the closest is about ${clock(Math.round(e.duration_s ?? e.about_s))}.`));
      }
      if (!this.canPickFile() && !this.filePicker()) {
        const minutes = Math.floor((BLOB_CAP * 8) / (p.bitrate_bps * 2.5) / 60);
        warn.append(h('li', {}, `This browser builds the video in memory and downloads it at the end, up to ${formatBytes(BLOB_CAP)} (about ${minutes} minutes at this size).`));
      }
      if (dryBtn) {
        dryBtn.hidden = e.exact;
        dryBtn.classList.toggle('btn-primary', e.upper_s > 600);
      }
    }
    start.disabled = blocked !== null || startBlocked !== null;
    start.title = blocked ?? startBlocked ?? '';
    if (still) still.disabled = blocked !== null;
    this.syncFormatButtons();
    this.syncPreviewShape();
    this.syncSummaryLines();
    this.renderFacts();
  }

  /** The `.rec-error` slot of the field an error message names, if any. */
  private errorTarget(text: string): HTMLElement | null {
    const m = /'(record-[a-z-]+|[a-z-]+)'/.exec(text);
    const name = m?.[1];
    if (!name) return null;
    for (const el of this.body.querySelectorAll<HTMLElement>('.rec-error')) {
      if ((el.dataset.for ?? '').split(' ').includes(name)) return el;
    }
    return null;
  }

  private renderFacts(): void {
    const dl = this.body.querySelector('.rec-facts');
    const p = this.plan;
    if (!dl || !p) return;
    const c = this.choice?.candidate;
    const rows: Array<[string, string]> = [
      ['Codec', `${p.codec} (level ${(p.level_idc / 10).toFixed(1)})`],
      ['Frames', `${p.fps} fps; ${p.ticks_per_frame} tick${p.ticks_per_frame > 1 ? 's' : ''} of 1/${p.tick_hz} s per frame`],
      ['Bitrate', `${(p.bitrate_bps / 1e6).toFixed(1)} Mbps target, variable`],
      ['Keyframes', `every ${p.keyframe_every} frames`],
      ['Encoder', c ? `${hardwareWords(c.hardware_acceleration)}; candidate ${c.codec} at ${c.width}x${c.height}` : 'not chosen yet'],
      ['Estimated frames', p.estimate.exact && p.estimate.frames !== null ? formatCount(p.estimate.frames) : `about ${formatCount(p.estimate.about_frames)}, up to ${formatCount(p.estimate.upper_frames)}`],
      ['Container', this.canPickFile() ? `MP4, ${p.layout.seekable}` : `MP4, ${p.layout.memory} (in memory)`],
      ['Saved to', this.canPickFile() ? 'a file you choose on this computer' : 'memory, then downloaded'],
      ['Embedded in the file', this.form.metadata === 'embed' ? 'options and plan metadata (reference only; not imported back as video)' : 'nothing'],
      ['Not recorded', 'camera gestures (zoom, drag, rotate), gravity keys'],
    ];
    dl.replaceChildren(...kids(...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)])));
  }

  private filePicker(): ((options: unknown) => Promise<FileHandleLike>) | undefined {
    if (hooksActive()) return testConfig().sink === 'blob' ? undefined : window.__recordSink;
    const picker = (window as unknown as { showSaveFilePicker?: (options: unknown) => Promise<FileHandleLike> }).showSaveFilePicker;
    return typeof picker === 'function' ? picker : undefined;
  }

  private canPickFile(): boolean {
    return !this.form.download && !!this.filePicker();
  }

  /** Creates or reconfigures the fork for `json` (REC-89). */
  private ensureRecorder(json: string): RecorderLike {
    if (this.recorder && this.recorderJson === json) return this.recorder;
    if (this.recorder) {
      this.recorder.reconfigure(json);
    } else {
      this.recorder = this.factory!.createRecorder(this.engine(), json);
    }
    this.recorderJson = json;
    if (this.exact && this.exact.json === json) this.recorder.set_exact_frames(this.exact.result.frames);
    return this.recorder;
  }

  private schedulePreview(delay: number): void {
    window.clearTimeout(this.previewTimer);
    if (this.preview) this.preview.dataset.preview = 'pending';
    const state = this.body.querySelector('.rec-preview-state');
    if (state) state.textContent = 'Rendering preview…';
    this.previewTimer = window.setTimeout(() => void this.renderPreview(), delay);
  }

  /** Sliced preview (REC-7, REC-114): `preview_for` at most SLICE_MS per macrotask. */
  private async renderPreview(): Promise<void> {
    if (this.screen !== 'config' || !this.plan || this.plan.estimate.empty) return;
    const token = ++this.previewToken;
    const state = this.body.querySelector('.rec-preview-state');
    const json = this.optionsJson();
    let rec: RecorderLike;
    try {
      rec = this.ensureRecorder(json);
    } catch (e) {
      this.planError = parseWasmError(e, 'internal');
      this.plan = null;
      if (this.preview) this.preview.dataset.preview = 'error';
      if (state) state.textContent = '';
      this.renderPlan();
      return;
    }
    if (state) state.textContent = 'Rendering preview…';
    try {
      for (;;) {
        if (token !== this.previewToken || this.recorder !== rec) return;
        if (rec.preview_for(PREVIEW_SECONDS, SLICE_MS)) break;
        await nextTask();
      }
      const canvas = this.preview;
      if (canvas && token === this.previewToken) {
        const p = this.plan;
        const scale = p && p.width > 0 && p.height > 0 ? Math.min(320 / p.width, 320 / p.height) : 1;
        const w = p && p.width > 0 ? Math.max(1, Math.round(p.width * scale)) : 320;
        const hh = p && p.height > 0 ? Math.max(1, Math.round(p.height * scale)) : 180;
        canvas.width = w;
        canvas.height = hh;
        canvas.getContext('2d')?.drawImage(rec.canvas, 0, 0, w, hh);
        canvas.dataset.preview = 'ready';
        this.syncPreviewShape();
      }
      if (state) state.textContent = '';
    } catch (e) {
      if (this.preview) this.preview.dataset.preview = 'error';
      if (state) state.textContent = `No preview: ${errorText(parseWasmError(e, 'internal'))}`;
    }
  }

  /** "Calculate exact length" (REC-12, REC-67): the sliced dry run. */
  private async dryRun(): Promise<void> {
    this.flushPlan();
    if (!this.plan || this.plan.estimate.empty) return;
    if (await this.measure(this.optionsJson(), 'Calculating…')) this.renderPlan();
  }

  /**
   * The sliced dry run of `json`, shown in the dialog's length line with a Stop button; true once `this.exact` holds
   * its result. Stops when another dry run starts, Stop is pressed or the dialog leaves the config screen.
   */
  private async measure(json: string, label: string): Promise<boolean> {
    const token = ++this.dryRunToken;
    const state = this.body.querySelector('.rec-dry-state');
    let planner;
    try {
      planner = this.factory!.createPlanner(this.engine(), json);
    } catch (e) {
      if (state) state.textContent = errorText(parseWasmError(e, 'internal'));
      return false;
    }
    const cancel = h('button.btn.btn-small', { type: 'button', onclick: () => this.dryRunToken++ }, 'Stop');
    try {
      while (!planner.done()) {
        if (token !== this.dryRunToken || this.screen !== 'config') {
          if (state) state.textContent = '';
          return false;
        }
        planner.run_for(SLICE_MS);
        if (state) state.replaceChildren(...kids(`${label} ${Math.floor(planner.progress() * 100)} % `, cancel));
        await nextTask();
      }
      const result = JSON.parse(planner.result_json()) as PlannerResult;
      this.exact = { json, result };
      if (this.recorder && this.recorderJson === json) this.recorder.set_exact_frames(result.frames);
      if (state) state.textContent = '';
      this.applyExact();
      return true;
    } finally {
      planner.free();
    }
  }

  /**
   * The cards need the measured length: the title card states it, and the end card closes a tail that waits for
   * every user to leave. Without it the title leaves the length out and that end card shows longer.
   */
  private cardsNeedExactLength(): boolean {
    const f = this.form;
    return (f.titleCard && f.invalid['record-title-card'] === undefined) || (f.branding && f.ends === 'until-left');
  }

  /** "Save frame as PNG" at the output size (US-13). */
  private async saveStill(): Promise<void> {
    this.flushPlan();
    const p = this.plan;
    if (!p) return;
    const token = ++this.previewToken;
    window.clearTimeout(this.previewTimer);
    let rec: RecorderLike;
    try {
      rec = this.ensureRecorder(this.optionsJson());
      while (!rec.prepare_for(SLICE_MS)) {
        await nextTask();
        if (token !== this.previewToken || this.recorder !== rec || this.screen !== 'config') return;
      }
      rec.redraw();
    } catch (e) {
      this.announce(errorText(parseWasmError(e, 'internal')));
      return;
    }
    const name = `${fileStem(this.stem(), p.width, p.height, p.fps, new Date())}.png`;
    // toBlob snapshots the drawing buffer now, in the same task as the draw.
    rec.canvas.toBlob((blob) => {
      if (!blob) return;
      download(blob, name);
      this.announce(`Saved ${name}.`);
    }, 'image/png');
  }

  private stem(): string {
    const name = this.form.name.trim();
    if (name) return name;
    return this.publicSource() ? this.host.source.path.replace(/\//g, '-') : 'gource';
  }

  // --- start ---

  /** Needs the blocking confirmation of REC-124. */
  private needsConfirm(): boolean {
    const p = this.plan;
    if (!p) return false;
    return p.estimate.size_upper_bytes > CONFIRM_BYTES || p.estimate.upper_s > CONFIRM_SECONDS || this.supplied.size > 0;
  }

  /** Click handler of Record… and of the confirmation's Start: the picker must come before any await. */
  private recordClicked(): void {
    if (this.screen === 'config') this.flushPlan();
    const p = this.plan;
    if (!p || p.estimate.empty || this.recording || this.starting) return;
    const resolved = this.resolvedChoice(p);
    if (this.needsConfirm()) {
      const expectedKey = resolved ? this.authorizedKey(p, resolved.candidate.width, resolved.candidate.height) : '';
      if (!this.confirmed || !resolved || this.confirmedKey !== expectedKey) {
        this.confirmed = false;
        this.confirmedKey = '';
        this.showConfirm();
        return;
      }
    } else if (!resolved) {
      // REC-13: never start an ordinary recording before the supported size is resolved and visible.
      void this.probeLadder(p);
      this.renderPlan();
      return;
    }
    const { width, height } = resolved.candidate;
    const name = `${fileStem(this.stem(), width, height, p.fps, new Date())}.mp4`;
    let picked: Promise<FileHandleLike> | null = null;
    const picker = this.form.download ? undefined : this.filePicker();
    if (picker) {
      try {
        picked = picker.call(window, { suggestedName: name, types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
      } catch (e) {
        picked = Promise.reject(e);
      }
    }
    void this.start(name, picked, width, height);
  }

  private showConfirm(): void {
    const p = this.plan!;
    this.screen = 'confirm';
    this.setHead('Confirm recording', 'record');
    const o = this.options();
    if (this.isChoicePending(p)) void this.probeLadder(p);
    const pending = this.isChoicePending(p);
    const resolved = this.resolvedChoice(p);
    const cand = resolved?.candidate;
    const width = cand?.width ?? p.width;
    const height = cand?.height ?? p.height;
    const downgraded = cand !== undefined && (cand.width !== p.width || cand.height !== p.height);
    const activeFmt = QUICK_FORMATS.find((fmt) => fmt.id === this.matchedFormatId());
    const { label: aspect } = aspectSummary(width, height);
    const sizeText = pending
      ? `${p.width}x${p.height} (${aspect}; checking supported encoder size…)`
      : downgraded
        ? `${width}x${height} (${aspect}; reduced from ${p.width}x${p.height}${cand.note ? `, ${cand.note}` : ''})`
        : `${width}x${height} (${aspect})`;
    const q = o['record-quality'] || 'high';
    const qLabel = q[0]!.toUpperCase() + q.slice(1);
    const aboutConfirm = clock(Math.round(p.estimate.about_s));
    const upperConfirm = clock(Math.round(p.estimate.upper_s));
    const lengthConfirm = p.estimate.exact && p.estimate.frames !== null
      ? `exactly ${clock(p.estimate.frames / p.fps)}`
      : `about ${aboutConfirm}${upperConfirm === aboutConfirm ? '' : `, up to ${upperConfirm}`}`;
    const rows: Array<[string, string]> = [
      ...(activeFmt ? [['Format', activeFmt.label] as [string, string]] : []),
      ['Size', sizeText],
      ['Frame rate', `${p.fps} fps`],
      ['Quality', `${qLabel}${o['record-bitrate'] !== '0' ? `, ${o['record-bitrate']} Mbps` : ''}`],
      ['Length', lengthConfirm],
      ['Range', this.rangeDisplayLabel()],
      ['File', `up to ${formatBytes(p.estimate.size_upper_bytes)}`],
      ['Save to', this.canPickFile() ? 'Choose a file' : 'Browser download'],
    ];
    if (o['loop'] === 'true') rows.push(['Loop', `yes, at most ${o['record-max-seconds']} s`]);
    if (this.form.download) o[DOWNLOAD_KEY] = '1';
    if (this.supplied.has(LENGTH_KEY)) o[LENGTH_KEY] = String(this.targetSeconds());
    const supplied = [...this.supplied].map((k) => `${k}=${o[k] ?? ''}`);
    const noEncoder = !pending && !resolved;
    const blocked = pending || noEncoder;
    this.body.replaceChildren(...kids(
      h('p.rec-confirm-lead', {}, 'Please check these values before the recording starts.'),
      pending ? h('p.rec-note', { role: 'status' }, 'Checking which video size this browser can encode…') : null,
      noEncoder ? h('p.rec-error', {}, errorText({ code: 'record_no_encoder', text: '' })) : null,
      h('div.rec-card-box', {}, h('dl.rec-facts.rec-confirm-facts', {}, ...rows.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))),
      supplied.length ? h('div.rec-supplied-box', {}, h('p', {}, 'Set by the link or a recipe, not typed here:'), h('ul.rec-supplied-list', {}, ...supplied.map((s) => h('li', {}, h('code', {}, s))))) : null,
    ));
    const go = h('button.btn.btn-primary.rec-confirm', { type: 'button', disabled: blocked }, recordIcon(), 'Start recording…');
    go.addEventListener('click', () => {
      const currentPlan = this.plan;
      const currentChoice = this.resolvedChoice(currentPlan);
      if (!currentPlan || !currentChoice) return;
      this.confirmed = true;
      this.confirmedKey = this.authorizedKey(currentPlan, currentChoice.candidate.width, currentChoice.candidate.height);
      this.screen = 'config';
      this.recordClicked();
    });
    this.foot.replaceChildren(...kids(h('span.rec-spacer'), h('button.btn', { type: 'button', onclick: () => this.showConfig() }, 'Back'), go));
    (blocked ? this.panel : go).focus();
  }

  private startAborted(token: number): boolean {
    return this.disposed || !this.isOpen || this.startToken !== token;
  }

  private async start(name: string, picked: Promise<FileHandleLike> | null, expectedWidth: number, expectedHeight: number): Promise<void> {
    const token = ++this.startToken;
    this.starting = true;
    const startBtn = this.foot.querySelector<HTMLButtonElement>('.rec-start, .rec-confirm');
    if (startBtn) startBtn.disabled = true;
    let sink: Sink;
    try {
      sink = picked ? await FileSink.open(await picked) : new MemorySink(name, testConfig().blobCap ?? BLOB_CAP);
    } catch (e) {
      if (this.startToken === token) this.starting = false;
      if (this.startAborted(token)) return;
      // A dismissed picker leaves the dialog open (REC-16).
      if (e instanceof DOMException && e.name === 'AbortError') {
        this.showConfig();
        return;
      }
      this.showConfig();
      const se = sinkError(e);
      this.announce(`The file could not be opened (${se.name}).`);
      const est = this.body.querySelector('.rec-estimate');
      if (est) est.textContent = `The file could not be opened (${se.name}).`;
      return;
    }
    if (this.startAborted(token)) {
      if (this.startToken === token) this.starting = false;
      await sink.abort();
      return;
    }
    try {
      await this.startRecording(sink, token, expectedWidth, expectedHeight);
    } catch (e) {
      await sink.abort();
      if (this.startAborted(token)) return;
      this.runError = parseWasmError(e, 'record_encoder_failed');
      this.showFailed(false);
      this.endRun();
    } finally {
      if (this.startToken === token) this.starting = false;
    }
  }

  private async startRecording(sink: Sink, token: number, expectedWidth: number, expectedHeight: number): Promise<void> {
    const factory = this.factory!;
    let plan = this.plan!;
    const choice = this.resolvedChoice(plan) ?? (await this.probeLadder(plan));
    if (this.startAborted(token)) {
      await sink.abort();
      return;
    }
    if (!choice) throw new Error(`record_no_encoder: ${ERROR_TEXT['record_no_encoder']}`);
    const cand = choice.candidate;
    if (
      cand.width !== expectedWidth ||
      cand.height !== expectedHeight ||
      (this.needsConfirm() && (!this.confirmed || this.confirmedKey !== this.authorizedKey(plan, cand.width, cand.height)))
    ) {
      this.confirmed = false;
      this.confirmedKey = '';
      await sink.abort();
      if (this.needsConfirm()) this.showConfirm();
      else this.showConfig();
      return;
    }
    // Stop any background preview work before measuring/recording so it does not compete for the main thread.
    this.previewToken++;
    window.clearTimeout(this.previewTimer);
    let json = this.optionsJson();
    if (cand.width !== plan.width || cand.height !== plan.height) {
      // The accepted ladder step is smaller (REC-52): record at that size.
      const o = this.options();
      o['record-viewport'] = `${cand.width}x${cand.height}`;
      o['record-ui-scale'] = String(cand.ui_scale);
      json = JSON.stringify(o);
    }
    let rec = this.ensureRecorder(json);
    if (this.cardsNeedExactLength() && !(this.exact && this.exact.json === json)) {
      // On Start, so the title card can say how long the video is. Pressing Stop continues without it;
      // closing or cancelling the dialog aborts Start cleanly.
      await this.measure(json, 'Measuring the video for its title card…');
      if (this.startAborted(token)) {
        await sink.abort();
        return;
      }
      rec = this.ensureRecorder(json);
    }
    plan = parsePlan(rec.plan_json());
    this.dryRunToken++;
    this.previewToken++;
    if (!this.form.download) saveRemembered(this.recordOptions());

    const recipeBytes = this.form.metadata === 'embed' ? new TextEncoder().encode(rec.recipe_json('embedded', this.recipeContext(null, false))) : undefined;
    this.sink = sink;
    const recording = new Recording({
      factory,
      recorder: rec,
      plan,
      candidate: cand,
      sink,
      ...(recipeBytes ? { recipe: recipeBytes } : {}),
      comment: this.publicSource() ? `Made with gource-web: ${this.host.source.host}/${this.host.source.path}` : 'Made with gource-web',
      build: BUILD,
      test: testConfig(),
      onProgress: (p) => this.onProgress(p),
      ...(reducedMotion() ? {} : { onThumb: (c: HTMLCanvasElement) => this.thumbCtx?.drawImage(c, 0, 0, this.thumbCtx.canvas.width, this.thumbCtx.canvas.height) }),
      onState: (state) => {
        if (state === 'starting') this.setProgressNote('Preparing scene…');
        if (state === 'running') this.setProgressNote('Keep this tab open. You can keep using the viewer.');
      },
    });
    this.recording = recording;
    this.plan = plan;
    playerHost.track('recording_started', planProps(plan));
    this.showProgress(plan, cand.codec);
    this.cb.runningChanged(true);
    window.addEventListener('beforeunload', onBeforeUnload);
    await this.acquireWakeLock();
    document.addEventListener('visibilitychange', this.onVisibility);
    this.announce('Recording started.');
    const reason = await recording.run();
    await this.afterLoop(reason);
  }

  private async afterLoop(reason: string): Promise<void> {
    const recording = this.recording!;
    if (reason === 'discard') {
      await recording.discard();
      this.showCancelled();
      this.endRun();
      return;
    }
    if (reason === 'error') {
      this.runError = recording.error;
      this.showFailed(recording.canSave);
      return;
    }
    await this.finalize();
  }

  private async finalize(): Promise<void> {
    const recording = this.recording!;
    this.setProgressNote('Finishing the file…');
    try {
      this.result = await recording.finalize();
      this.showDone();
    } catch (e) {
      this.runError = (e as WasmError).code ? (e as WasmError) : parseWasmError(e, 'internal');
      this.showFailed(false);
    }
    this.endRun();
  }

  private endRun(): void {
    if (!this.recording) return;
    for (const resolve of this.runEndWaiters.splice(0)) resolve();
    this.lastRun = this.recording;
    this.recording.dispose();
    this.recording = null;
    window.removeEventListener('beforeunload', onBeforeUnload);
    document.removeEventListener('visibilitychange', this.onVisibility);
    void this.releaseWakeLock();
    this.releaseRecorder();
    this.cb.runningChanged(false);
  }

  // --- wake lock and tab title (REC-123, REC-24) ---

  private async acquireWakeLock(): Promise<void> {
    try {
      const wl = (navigator as unknown as { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
      if (wl && document.visibilityState === 'visible') this.wakeLock = await wl.request('screen');
    } catch {
      this.wakeLock = null;
    }
  }

  private async releaseWakeLock(): Promise<void> {
    const lock = this.wakeLock;
    this.wakeLock = null;
    try {
      await lock?.release();
    } catch {
      // Already released.
    }
  }

  private readonly onVisibility = () => {
    if (document.visibilityState === 'visible' && this.recording && !this.wakeLock) void this.acquireWakeLock();
  };

  private markDoneTitle(): void {
    if (document.visibilityState !== 'hidden') return;
    this.titleBefore = document.title;
    document.title = `[Done] ${document.title}`;
    const reset = () => {
      if (document.visibilityState !== 'visible') return;
      if (document.title.startsWith('[Done] ')) document.title = this.titleBefore;
      document.removeEventListener('visibilitychange', reset);
      window.removeEventListener('focus', reset);
    };
    document.addEventListener('visibilitychange', reset);
    window.addEventListener('focus', reset);
  }

  // --- progress ---

  private showProgress(plan: RecordPlan, codec: string): void {
    this.screen = 'progress';
    this.setHead('Recording', 'live');
    const thumb = h('canvas.rec-thumb', { width: 192, height: Math.max(1, Math.round((192 * plan.height) / plan.width)), 'aria-hidden': 'true' });
    this.thumbCtx = thumb.getContext('2d');
    const bar = h('div.rec-bar', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0, 'aria-label': 'Recording progress' }, h('span.rec-bar-fill'));
    const el = (cls: string) => h(`span.${cls}` as `span.${string}`, {});
    this.progressEls = {
      bar,
      fill: bar.firstElementChild as HTMLElement,
      percent: el('rec-percent'),
      date: el('rec-date'),
      frames: el('rec-frames'),
      elapsed: el('rec-elapsed'),
      eta: el('rec-eta'),
      speed: el('rec-speed'),
      bytes: el('rec-bytes'),
      note: h('p.rec-note.rec-progress-note', {}, 'Keep this tab open. You can keep using the viewer.'),
    };
    const e = this.progressEls;
    const where = this.host.source.kind === 'repo' && !this.host.source.private ? this.host.source.path : 'this run';
    this.lastAnnounced = -1;
    this.body.replaceChildren(...kids(
      h('p.rec-progress-head', {}, `${where} · ${plan.width}x${plan.height} · ${plan.fps} fps · ${profileName(codec)}`),
      h(
        'div.rec-progress',
        {},
        thumb,
        h(
          'div.rec-progress-main',
          {},
          h('div.rec-bar-row', {}, bar, e.percent!),
          h('p', {}, e.date!, ' · ', e.frames!),
          h('p', {}, e.elapsed!, ' · ', e.eta!, ' · ', e.speed!),
          h('p', {}, e.bytes!, ` · Encoder: ${hardwareWords(this.choice?.candidate.hardware_acceleration ?? 'no-preference')}`),
        ),
      ),
      e.note!,
    ));
    const cancel = h('button.btn.rec-cancel', { type: 'button', onclick: () => this.askCancel() }, 'Cancel');
    this.foot.replaceChildren(...kids(h('span.rec-spacer'), cancel));
    this.panel.focus();
  }

  private setProgressNote(text: string): void {
    const n = this.progressEls['note'];
    if (n) n.textContent = text;
  }

  private onProgress(p: Progress): void {
    const e = this.progressEls;
    const pct = Math.floor(p.progress * 100);
    e['fill']!.style.width = `${(p.progress * 100).toFixed(1)}%`;
    e['bar']!.setAttribute('aria-valuenow', String(pct));
    e['percent']!.textContent = `${pct} %`;
    e['date']!.textContent = p.date || '—';
    e['frames']!.textContent = `frame ${formatCount(p.frames)} of ${p.exact ? '' : 'about '}${formatCount(p.expected)}`;
    e['elapsed']!.textContent = `Elapsed ${formatElapsed(p.elapsedMs)}`;
    e['eta']!.textContent = p.etaMs === null ? 'estimating time left' : `about ${formatElapsed(p.etaMs)} left`;
    e['speed']!.textContent = `${p.speed.toFixed(1)}x real time`;
    e['bytes']!.textContent = `File so far ${formatBytes(p.bytes)}`;
    const step = Math.floor(pct / 10);
    if (step !== this.lastAnnounced && step > 0 && step < 10) {
      this.lastAnnounced = step;
      this.announce(`Recording ${step * 10} %.`);
    }
  }

  /** Cancel: Keep recording / Stop and save / Discard (REC-21). */
  private askCancel(): void {
    const r = this.recording;
    if (!r || this.screen !== 'progress' || this.body.querySelector('.rec-cancel-choice')) return;
    r.pause();
    const fps = this.plan?.fps ?? 60;
    const expected = this.plan?.estimate.frames ?? this.plan?.estimate.upper_frames ?? 0;
    const keep = h('button.btn.btn-primary', { type: 'button', onclick: () => this.keepRecording() }, 'Keep recording');
    const box = h(
      'div.rec-cancel-choice',
      { role: 'group', 'aria-labelledby': 'rec-cancel-title' },
      h('p#rec-cancel-title', {}, h('strong', {}, 'Stop recording? '), `${clock(r.frameCount / fps)} of ${this.plan?.estimate.exact ? '' : 'about '}${clock(expected / fps)} is recorded (${formatBytes(r.bytes)}).`),
      h(
        'div.rec-row',
        {},
        keep,
        h('button.btn', { type: 'button', onclick: () => this.stopAndSave() }, 'Stop and save'),
        h('button.btn.rec-discard', { type: 'button', onclick: () => this.discard() }, 'Discard'),
      ),
    );
    this.body.append(box);
    keep.focus();
  }

  private keepRecording(): void {
    this.body.querySelector('.rec-cancel-choice')?.remove();
    this.recording?.resume();
    this.panel.focus();
  }

  private stopAndSave(): void {
    const r = this.recording;
    if (!r) return;
    this.body.querySelector('.rec-cancel-choice')?.remove();
    if (r.state === 'failed' || this.screen === 'failed') {
      this.screen = 'progress';
      this.showProgress(this.plan!, this.choice?.candidate.codec ?? '');
      void this.finalize();
      return;
    }
    r.requestStop('save');
  }

  /**
   * "Stop and save" from outside the dialog (F2 PR-121: sign-out or a lost
   * session ends a private run): resolves once the run has ended, saved or
   * failed, so the engine can be dropped afterwards.
   */
  stopAndSaveNow(): Promise<void> {
    if (!this.recording) return Promise.resolve();
    const ended = new Promise<void>((resolve) => this.runEndWaiters.push(resolve));
    this.stopAndSave();
    return ended;
  }

  private discard(): void {
    const r = this.recording;
    if (!r) return;
    this.body.querySelector('.rec-cancel-choice')?.remove();
    if (this.screen === 'failed') {
      void r.discard().then(() => {
        this.showCancelled();
        this.endRun();
      });
      return;
    }
    r.requestStop('discard');
  }

  // --- end screens ---

  private recipeContext(result: Record<string, unknown> | null, confirmed = false): string {
    const s = this.host.source;
    const head = s.head || this.cb.head();
    return JSON.stringify({
      build: BUILD,
      source: { ...s, head },
      confirmed,
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      created: new Date().toISOString(),
      result: result ?? {},
    });
  }

  /** Both sidecar renderings, built at the end while the fork still exists (REC-72). */
  private sidecars: { plain: string; confirmed: string } | null = null;

  private buildSidecars(): void {
    const rec = this.recorder;
    const r = this.result;
    const c = this.choice?.candidate;
    if (!rec) return;
    const result = {
      codec: r?.codec ?? c?.codec ?? '',
      bitrate_bps: c?.bitrate ?? this.plan?.bitrate_bps ?? 0,
      encoder: { requested: this.form.hardware === 'auto' ? 'no-preference' : this.form.hardware, accepted: c?.codec ?? '' },
      container_frames: r?.frames ?? 0,
      bytes: r?.bytes ?? 0,
    };
    try {
      const plain = rec.recipe_json('sidecar', this.recipeContext(result, false));
      const confirmed = rec.recipe_json('sidecar', this.recipeContext(result, true));
      this.sidecars = { plain, confirmed };
    } catch {
      this.sidecars = null;
    }
  }

  /**
   * The title and its state mark. Red is the record mark, a recording in progress and a failure (a red alert, like the
   * error box below it); a saved video is a green check. Orange stays for cautions in the body, so one mark never means
   * both "saved, but shorter" and "failed". A discarded recording has no mark: nothing was kept, and the icon set's
   * only "no" glyph is the X of the Close button beside the title.
   */
  private setHead(title: string, state: 'record' | 'live' | 'done' | 'failed' | 'discarded'): void {
    this.titleEl.textContent = title;
    this.stateEl.dataset.state = state;
    this.stateEl.hidden = state === 'discarded';
    this.stateEl.replaceChildren(...kids(state === 'done' ? icon('check') : state === 'failed' ? icon('alert') : state === 'discarded' ? null : recordIcon()));
  }

  private showDone(): void {
    const r = this.result!;
    const p = this.plan!;
    const c = this.choice?.candidate;
    this.screen = 'done';
    playerHost.track('recording_finished', { ...planProps(p), branding: this.form.branding });
    this.setHead(this.form.download ? 'Video ready' : 'Video saved', 'done');
    const name = this.sink?.name ?? '';
    this.sourceConfirmed = false;
    this.buildSidecars();
    let stats: { atlas_evictions?: number } = {};
    try {
      stats = JSON.parse(this.recorder?.stats_json() ?? '{}') as typeof stats;
    } catch {
      stats = {};
    }
    // Cautions: the video holds less than was asked for. Notes: worth knowing, nothing missing (an ending at the length
    // the person set is expected, so it is a note, not a caution).
    const cautions: Array<string> = [];
    const notes: Array<string> = [];
    if (r.reason === 'cap') cautions.push(`Stopped at the ${formatBytes(BLOB_CAP)} in-memory limit (${clock(r.durationS)} of about ${clock((p.estimate.frames ?? p.estimate.upper_frames) / p.fps)} recorded). To save to disk, clear "Use browser download" in Chrome or Edge.`);
    if (r.reason === 'save') cautions.push('Stopped early: the file holds the frames recorded so far.');
    if (r.hardCap) cautions.push(`Stopped at the four-hour limit for one video: it holds the first ${clock(r.durationS)}. To keep the rest, record again from a later date or at a faster speed.`);
    if (r.limit) notes.push('It ends at the maximum length you set.');
    if ((stats.atlas_evictions ?? 0) > 0) notes.push('Some labels were drawn from a smaller font cache.');
    if (r.recipeDropped) notes.push('The settings were too large to keep in the video; save them with the button below instead.');
    const blob = r.blob ?? null;
    this.finishedBlob = blob;
    if (blob && !hooksActive()) {
      this.outputUrl = URL.createObjectURL(blob);
      download(blob, name, this.outputUrl);
    }
    // The recipe, named by what it is for: the settings that make this video again (`<name>.recipe.json`).
    const stem = name.replace(/\.mp4$/, '') || 'gource';
    const recipeBtn = h('button.btn.btn-small', { type: 'button', 'aria-describedby': 'rec-recipe-what', onclick: () => this.downloadRecipe(name) }, 'Save settings to reproduce this video');
    const privateSource = this.host.source.kind !== 'repo' || this.host.source.private;
    const confirm = privateSource
      ? (() => {
          const input = h('input', { type: 'checkbox' });
          input.addEventListener('change', () => (this.sourceConfirmed = input.checked));
          return h('label.rec-check', {}, input, h('span', {}, `Include the source (${this.host.source.path}) and its commit in the recipe`));
        })()
      : null;
    const embeddedInMp4 = this.form.metadata === 'embed' && !r.recipeDropped;
    // Inline browser-setup saver on completion, clearly separate from .recipe.json reproduction.
    const setupInput = h('input.rec-input', { type: 'text', placeholder: 'Setup name', 'aria-label': 'Browser setup name', autocomplete: 'off' });
    const setupStatus = h('span.rec-preset-state', { role: 'status' });
    const setupSave = h('button.btn.btn-small', {
      type: 'button',
      onclick: () => {
        const n = setupInput.value.trim();
        if (!n) {
          setupInput.focus();
          return;
        }
        const stored = loadPresets();
        stored.set(n, this.presetValues());
        setupStatus.textContent = savePresets(stored) ? `Saved "${n}" in this browser.` : 'This browser does not allow saving setups.';
      },
    }, 'Save browser setup');
    const reuseCard = h(
      'div.rec-card-box.rec-done-reuse',
      {},
      h('p.rec-fold-subhead', {}, 'Reuse or reproduce these settings'),
      h(
        'div.rec-done-reuse-part',
        {},
        h('p.rec-done-reuse-title', {}, 'Reuse on any repository ', h('span.rec-mark', {}, 'Saved in this browser')),
        h('p.rec-note.rec-tight-note', {}, 'Keeps size, length, quality and look in this browser. Skips repository title and dates.'),
        h('div.rec-row', {}, setupInput, setupSave, setupStatus),
      ),
      h(
        'div.rec-done-reuse-part',
        {},
        h('p.rec-done-reuse-title', {}, 'Reproduce this exact video ', h('span.rec-mark', {}, embeddedInMp4 ? 'Metadata in MP4' : 'Not stored in MP4')),
        h('p.rec-note.rec-tight-note#rec-recipe-what', {}, `Save settings keeps a small file (${stem}.recipe.json). With this log open, drop it on the Record video dialog to record with these settings again. Video files (.mp4) are not imported.`),
        confirm,
        h('div.rec-row', {}, recipeBtn),
      ),
    );
    // What the person needs first: which file, how long and how large, and that it stayed here. The encoding is folded.
    this.body.replaceChildren(...kids(
      h('div.rec-saved.rec-card-box', {},
        icon('file'),
        h('div', {},
          h('p.rec-saved-name', {}, h('strong', {}, name)),
          h('p.rec-saved-facts', {}, `${clock(r.durationS)} · ${p.width}x${p.height} · ${p.fps} fps · ${formatBytes(r.bytes)}`))),
      h('p.rec-local', {}, icon('lock'), h('span', {}, this.sink?.kind === 'file'
        ? 'Saved on this computer, where you chose. Nothing was uploaded.'
        : 'Check your downloads. If the video is missing, choose Download video. Nothing was uploaded.')),
      ...cautions.map((n) => h('p.rec-warn.rec-caution', {}, icon('alert'), h('span', {}, n))),
      ...notes.map((n) => h('p.rec-note', {}, n)),
      reuseCard,
      h('details.rec-fold.rec-details', {}, h('summary', {}, 'Technical details'),
        h('div.rec-fold-body', {},
          h('dl.rec-facts', {},
            h('dt', {}, 'Frames'), h('dd', {}, formatCount(r.frames)),
            h('dt', {}, 'Codec'), h('dd', {}, `${profileName(r.codec)} (${r.codec})`),
            ...(c ? [h('dt', {}, 'Encoder'), h('dd', {}, hardwareWords(c.hardware_acceleration))] : [])))),
    ));
    const again = h('button.btn', { type: 'button', onclick: () => this.recordAgain() }, 'Record again');
    const open = blob && this.outputUrl ? h('a.btn', { href: this.outputUrl, download: name }, 'Download video') : null;
    this.foot.replaceChildren(...kids(open, h('span.rec-spacer'), again, h('button.btn.btn-primary', { type: 'button', onclick: () => this.close() }, 'Close')));
    this.announce(`Recording finished: ${name}.`);
    this.markDoneTitle();
    (open ?? again).focus();
  }

  private downloadRecipe(videoName: string): void {
    const text = this.sidecarText();
    const stem = videoName.replace(/\.mp4$/, '') || 'gource';
    download(new Blob([text], { type: 'application/json' }), `${stem}.recipe.json`);
  }

  private sidecarText(): string {
    const s = this.sidecars;
    if (!s) return '{}';
    return this.sourceConfirmed ? s.confirmed : s.plain;
  }

  private recordAgain(): void {
    if (this.outputUrl) URL.revokeObjectURL(this.outputUrl);
    this.outputUrl = '';
    this.result = null;
    this.sidecars = null;
    this.confirmed = false;
    this.confirmedKey = '';
    this.choice = null;
    this.choicePromise = null;
    this.choiceKey = '';
    this.choiceDone = false;
    this.sourceConfirmed = false;
    this.startToken++;
    this.starting = false;
    this.planJson = '';
    this.showConfig();
    this.panel.focus();
    this.schedulePlan(0, true);
  }

  private showFailed(canSave: boolean): void {
    const e = this.runError ?? { code: 'internal', text: 'Unknown error' };
    this.screen = 'failed';
    playerHost.track('recording_failed', { ...(this.plan ? planProps(this.plan) : {}), reason: failureCode(e.code) });
    this.setHead('Recording stopped', 'failed');
    this.body.replaceChildren(...kids(
      h('p.rec-error-box', { role: 'alert', 'data-code': e.code }, errorText(e)),
      canSave ? h('p', {}, 'The frames recorded so far can still be saved.') : null,
    ));
    if (canSave) {
      this.foot.replaceChildren(...kids(
        h('span.rec-spacer'),
        h('button.btn.rec-discard', { type: 'button', onclick: () => this.discard() }, 'Discard'),
        h('button.btn.btn-primary', { type: 'button', onclick: () => this.stopAndSave() }, 'Stop and save'),
      ));
    } else {
      this.foot.replaceChildren(...kids(h('span.rec-spacer'), h('button.btn.btn-primary', { type: 'button', onclick: () => this.close() }, 'Close')));
    }
    this.announce(`Recording stopped: ${errorText(e)}`);
    this.panel.focus();
  }

  private showCancelled(): void {
    this.screen = 'cancelled';
    this.setHead('Recording discarded', 'discarded');
    const sink = this.sink;
    this.body.replaceChildren(...kids(
      h(
        'p',
        {},
        sink?.kind === 'file'
          ? `Discarded. An empty file named ${sink.name} was left where you saved it; delete it if you like.`
          : 'Discarded. Nothing was saved.',
      ),
    ));
    this.foot.replaceChildren(...kids(h('span.rec-spacer'), h('button.btn.btn-primary', { type: 'button', onclick: () => this.close() }, 'Close')));
    this.announce('Recording discarded.');
    this.panel.focus();
  }

  // --- test hook (REC-95) ---

  private installHook(): void {
    window.__record = {
      config: testConfig(),
      state: () => (this.el.hidden ? 'closed' : this.screen === 'failed' ? 'failed' : this.recording ? this.recording.state : this.screen === 'config' ? 'configuring' : this.screen),
      frames: () => this.recording?.frameCount ?? this.result?.frames ?? 0,
      cancel: (choice) => {
        if (choice === 'keep') this.keepRecording();
        else if (choice === 'save') this.stopAndSave();
        else this.discard();
      },
      sinkBytes: () => this.sink?.written ?? 0,
      plan: () => {
        if (this.screen === 'config') this.flushPlan();
        return this.plan;
      },
      options: () => this.options(),
      frameHash: () => this.recorder?.frame_hash() ?? '',
      output: () => this.finishedBlob,
      captured: () => this.lastRun?.captured ?? new Map(),
      captureErrors: () => this.lastRun?.captureErrors ?? new Map(),
      hashes: () => this.lastRun?.hashes ?? [],
      timing: () => {
        const run = this.recording ?? this.lastRun;
        return { ...(run?.timing ?? {}), frames: run?.frameCount ?? 0 };
      },
      error: () => this.runError,
    };
  }

  private lastRun: Recording | null = null;
}

/** Children for `replaceChildren`, without the null placeholders of conditional parts. */
function kids(...items: Array<Node | string | null | undefined | false>): Array<Node | string> {
  return items.filter((x): x is Node | string => x !== null && x !== undefined && x !== false);
}

function closeIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon icon-close');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M6 6l12 12M18 6L6 18');
  svg.append(path);
  return svg;
}

function aspectIcon(kind: 'landscape' | 'portrait'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon rec-aspect-icon rec-aspect-${kind}`);
  svg.setAttribute('aria-hidden', 'true');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  if (kind === 'landscape') {
    rect.setAttribute('x', '2.5');
    rect.setAttribute('y', '5.5');
    rect.setAttribute('width', '19');
    rect.setAttribute('height', '13');
  } else {
    rect.setAttribute('x', '6.5');
    rect.setAttribute('y', '2.5');
    rect.setAttribute('width', '11');
    rect.setAttribute('height', '19');
  }
  rect.setAttribute('rx', '2');
  svg.append(rect);
  return svg;
}

function layersIcon(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon icon-layers');
  svg.setAttribute('aria-hidden', 'true');
  const p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p1.setAttribute('d', 'M12 2L2 7l10 5 10-5-10-5z');
  const p2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p2.setAttribute('d', 'M2 17l10 5 10-5M2 12l10 5 10-5');
  svg.append(p1, p2);
  return svg;
}

function onBeforeUnload(e: BeforeUnloadEvent): void {
  e.preventDefault();
  e.returnValue = '';
}

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** One macrotask (MessageChannel), for sliced work. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const c = new MessageChannel();
    c.port1.onmessage = () => resolve();
    c.port2.postMessage(0);
  });
}

function download(blob: Blob, name: string, existingUrl?: string): void {
  const url = existingUrl ?? URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  if (!existingUrl) window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The recording's shape for analytics (no names, no paths). */
function planProps(p: RecordPlan): { resolution: string; fps: number; duration_s?: number } {
  const out: { resolution: string; fps: number; duration_s?: number } = { resolution: `${p.width}x${p.height}`, fps: p.fps };
  if (p.max_frames) out.duration_s = Math.round(p.max_frames / p.fps);
  return out;
}
