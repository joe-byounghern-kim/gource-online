// SPDX-License-Identifier: GPL-3.0-or-later

// @gource-online/viewer: Gource's renderer for a web page. Importing it
// defines <gource-viewer>.

export { GourceViewerElement, type GourceViewerEventMap } from './element';
export { EngineMissingError, createAvatarPreview, loadEngine, loadWasm, wasmAvailable } from './engine/load';
export {
  RecordEngineMissingError,
  loadRecordWasm,
  recordWasmAvailable,
  type RecordSnapshot,
  type RecordWasmModule,
} from './engine/record-load';
export { parseStatus, type AvatarPreview, type EngineFactory, type EngineStatus, type GourceApp, type GourceWasmModule, type LogParser, type OptionEffect } from './engine/types';
export {
  BACKGROUND_MAX_AREAS,
  BACKGROUND_MAX_BYTES,
  BACKGROUND_MAX_SIDE,
  BACKGROUND_TYPES,
  BACKGROUND_VIEW,
  BackgroundImageError,
  backgroundImages,
  backgroundKeyOk,
  clearBackgroundImage,
  decodeBackground,
  setBackgroundImage,
  type BackgroundErrorCode,
} from './backgrounds';
export { FONT_TIMEOUT_MS, loadGourceFont, webgl2Available } from './font';
export { LiveClock, type LiveClockPhase } from './live-clock';
export { LogLoader, type LiveLoaderEvent, type LogDone, type LogError, type LogLoaderEvents, type LogProgress } from './log-loader';
export { pollLive, type LiveIo, type LiveSink, type LiveSourceOptions } from './worker/live-source';
export type { LivePageStatus, LogFetch, LogSource } from './worker/protocol';
