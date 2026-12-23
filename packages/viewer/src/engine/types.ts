// SPDX-License-Identifier: GPL-3.0-or-later

// TypeScript view of the gource-web wasm-bindgen API (PLAN section 4).

/** Main-thread engine: simulation, frame building and WebGL2 rendering. */
export interface GourceApp {
  free(): void;

  // events
  /** New repository: drop events and entities. */
  begin_log(): void;
  /** An encoded batch from `LogParser.push`/`finish`, in order. */
  append_batch(batch: Uint8Array): void;
  /** The log is complete: the run becomes seekable. */
  finish_log(total_bytes: number): void;
  /**
   * A custom avatar for the author `name`, supplied beside the log: `spec` is the text of an `avatar` meta value, read
   * by the same parser. It replaces the log's own for that name until the next `begin_log`. False when the text gives
   * no avatar, the name has one supplied already or 4096 names have one.
   */
  set_avatar(name: string, spec: string): boolean;
  /**
   * Live mode (viewer#252): the clock is held at least at `floor` unix seconds and never goes back; auto-skip is off.
   * `-Infinity` holds the clock where it is (live, no floor yet). NaN ends live mode and the clock runs on at the
   * playback speed. Called before each frame while live.
   */
  set_live_clock(floor: number): void;
  /** The display cap: above `cap` files (0: none) the files unchanged for longest leave the tree; the log keeps them. */
  set_file_cap(cap: number): void;

  // loop
  /** Advance and render; called from requestAnimationFrame. In fixed-dt mode it only redraws. */
  frame(now_ms: number): void;
  /** Deterministic mode: seconds of simulation per tick, advanced only by `step`; 0 = real time. */
  set_fixed_dt(seconds: number): void;
  /** Runs exactly `ticks` simulation ticks of the fixed dt (Gource's exporter), then renders one frame. */
  step(ticks: number): void;
  resize(css_width: number, css_height: number, device_pixel_ratio: number): void;

  // input: CSS pixels relative to the canvas top-left
  pointer_move(x: number, y: number, buttons: number): void;
  pointer_down(x: number, y: number, button: number): void;
  pointer_up(x: number, y: number, button: number): void;
  pointer_leave(): void;
  wheel(delta_y: number): void;
  /** DOM `KeyboardEvent.key`; returns true when the engine handled it. */
  key(key: string, pressed: boolean, shift: boolean, ctrl: boolean): boolean;

  // settings: Gource option names and value syntax
  /** Returns "live" or "restart"; throws on invalid input. */
  set_option(name: string, value: string): string;
  get_option(name: string): string | undefined;
  /** Viewer state, not an option: the overview camera frames the dirs under `dir` (`/owner:repo/`); '' frames the whole tree. */
  set_camera_focus(dir: string): void;
  camera_focus(): string;
  /**
   * viewer#232: show `image` behind the scene, for the whole view (`key` '') or for the `repo-areas` cell of that
   * top-level directory (`owner:repo`). Viewer state, not an option. Throws on a bad key, size or too many images.
   * Use `setBackgroundImage` (backgrounds.ts), which keeps the image for recordings.
   */
  set_background_image(key: string, image: ImageBitmap): void;
  clear_background_image(key: string): void;
  background_image_keys(): string[];
  /** The `repo-areas` cells on screen, by directory name in order; empty with the option off. */
  area_names(): string[];
  /** Rebuild the simulation from the event log after "restart" options. */
  restart(): void;
  /** F1: validates `user-style` rules without applying them: `{"ok":true}` or `{"ok":false,"code","line","message"}`. */
  check_style(text: string): string;
  /** F1: JSON AI attribution numbers of the loaded log and the played commits (see ai/stats.ts). */
  ai_stats(): string;
  /** Frozen full PR hover details for the DOM title fallback. Older/mock engines may omit it. */
  pr_hover?(): string;

  // playback
  /** What `seconds-per-day=auto` stands for now: the speed that suits the loaded history. */
  suited_seconds_per_day(): number | undefined;
  set_paused(paused: boolean): void;
  seek(fraction: number): void;
  date_at(fraction: number): string;
  /** JSON-encoded {@link EngineStatus}. */
  status(): string;
  /** Encode the complete event log for the lazy-loaded recording wasm module (REC-119). */
  export_log_batch?(): Uint8Array;
  /** Serialise live settings, viewport and supplied avatars for the lazy-loaded recording wasm module. */
  export_record_meta?(): string;
}

/** The avatar preview of an avatar editor (viewer#182): one avatar spec drawn twice, as always and with AI. */
export interface AvatarPreview {
  free(): void;
  /** Shows `spec` (an `avatar` meta value) for the log name `name`; false when it gives no avatar (the default look shows). */
  set_spec(spec: string, name: string): boolean;
  /** Draws both avatars (`both`), or only as it always shows (`base`) or during AI-assisted work (`ai`); false for another name. */
  set_view(name: string): boolean;
  /** A Gource option such as `avatar-faces` or `decor-motion`; throws on invalid input. */
  set_option(name: string, value: string): void;
  resize(css_width: number, css_height: number, device_pixel_ratio: number): void;
  /** Draws it `seconds` after it started (the glow's pulse). */
  draw(seconds: number): void;
}

/** Worker-side incremental parser of the Gource custom log. */
export interface LogParser {
  free(): void;
  /** Feeds raw log bytes; returns an encoded batch (may be empty). */
  push(chunk: Uint8Array): Uint8Array;
  /** Flushes the last partial line and commit. */
  finish(): Uint8Array;
  /** A live log's item: whole custom-log lines closed as one commit of their own; its commits come with `take_batch`. */
  push_item(lines: Uint8Array): void;
  /** The commits completed since the last batch (may be empty). */
  take_batch(): Uint8Array;
  commits(): number;
  bytes(): number;
  skipped_lines(): number;
  /** `custom`, `git` (the output of Gource's git log command) or `unknown` before a whole line arrived. */
  format(): string;
}

export interface EngineStatus {
  date: string;
  time: number;
  /** Share of the run's playback time played, as `seek` and `date_at` take it. */
  fraction: number;
  /** Share of the log's bytes played, as the option `start-position` takes it (absent in older engines). */
  log_fraction?: number;
  /** Seconds of playback so far, and of the whole run; 0 until the log is complete (absent in older engines). */
  position?: number;
  length?: number;
  seekable: boolean;
  paused: boolean;
  finished: boolean;
  /** Full live passes over the selected range since begin_log (absent on older engines). */
  completed_passes?: number;
  commits_loaded: number;
  commits_played: number;
  files: number;
  users: number;
  dirs: number;
  /** Custom avatar specs the log holds (viewer#182; absent in the mock and older engines). */
  avatars?: number;
  /** Users on screen drawn with a custom avatar; 0 while `hide` includes `avatars`. */
  avatar_users?: number;
  fps: number;
  frame_ms: number;
  sim_ms: number;
  build_ms: number;
  gpu_ms: number;
  draw_calls: number;
  vertices: number;
  // Additions of the wasm engine (absent in the mock).
  uploaded_bytes?: number;
  /** Seconds per tick in fixed-dt mode; 0 = real time. */
  fixed_dt?: number;
  /** Simulation ticks run so far. */
  ticks?: number;
  /** Drawable size in device pixels. */
  width?: number;
  height?: number;
  /** Size of the WebAssembly linear memory in bytes. */
  memory_bytes?: number;
}

export type OptionEffect = 'live' | 'restart';

/** What `scripts/build-web.sh` generates into `src/wasm/gource_web.js` (wasm-bindgen `--target web`). */
export interface GourceWasmModule {
  /** Instantiates the module; takes the `.wasm` URL (or `{ module_or_path }`). */
  default: (init?: unknown) => Promise<unknown>;
  install_atlas(name: string, width: number, height: number, pixels: Uint8Array): void;
  GourceApp: new (canvas: HTMLCanvasElement) => GourceApp;
  LogParser: new () => LogParser;
  AvatarPreview: new (canvas: HTMLCanvasElement) => AvatarPreview;
}

/** Engine entry points the page uses, real or mock. */
export interface EngineFactory {
  readonly kind: 'wasm' | 'mock';
  createApp(canvas: HTMLCanvasElement): GourceApp;
}

export function parseStatus(json: string): EngineStatus | null {
  try {
    return JSON.parse(json) as EngineStatus;
  } catch {
    return null;
  }
}
