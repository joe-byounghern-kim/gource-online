// SPDX-License-Identifier: GPL-3.0-or-later

// Recording entry points (recording.md section 5.12, REC-119): the lazy-loaded
// recording wasm module (`gource-web-record`) with WebCodecs, or the mock
// backend for the mock suite. Neither is loaded during initial playback.

import { backgroundImages, loadRecordWasm, parseStatus, type GourceApp, type RecordSnapshot, type RecordWasmModule } from '@gource-online/viewer';
import { testConfig } from './hooks';
import { webCodecsEncoder, webCodecsSupported } from './encoder';
import type { MuxerLike, PlannerLike, RecordFactory, RecorderLike } from './types';

let factory: Promise<RecordFactory> | null = null;

interface CachedSnapshot {
  app: GourceApp;
  revision: number;
  commits: number;
  meta: string;
  snapshot: RecordSnapshot;
}

function logRevisionOf(meta: string): number {
  try {
    const parsed = JSON.parse(meta) as { log_revision?: unknown };
    return typeof parsed.log_revision === 'number' ? parsed.log_revision : -1;
  } catch {
    return -1;
  }
}

function createSnapshotCache(mod: RecordWasmModule): (app: GourceApp) => RecordSnapshot {
  let cached: CachedSnapshot | null = null;
  return (app: GourceApp): RecordSnapshot => {
    if (!app.export_log_batch || !app.export_record_meta) {
      throw new Error('record_log_incomplete: The playback engine cannot export a recording snapshot.');
    }
    const status = parseStatus(app.status());
    const commits = status?.commits_loaded ?? -1;
    const meta = app.export_record_meta();
    const revision = logRevisionOf(meta);
    if (cached && cached.app === app && cached.revision === revision && cached.commits === commits) {
      if (cached.meta !== meta) {
        cached.snapshot.update_meta(meta);
        cached.meta = meta;
      }
      return cached.snapshot;
    }
    cached?.snapshot.free();
    cached = null;
    const batch = app.export_log_batch();
    const snapshot = mod.RecordSnapshot.create(batch, meta);
    cached = { app, revision, commits, meta, snapshot };
    return snapshot;
  };
}

export function loadRecordFactory(mock: boolean): Promise<RecordFactory> {
  if (mock) return import('./mock').then((m) => m.mockRecordFactory);
  factory ??= loadRecordWasm().then((mod) => {
    const snapshotFor = createSnapshotCache(mod);
    const f: RecordFactory = {
      kind: 'wasm',
      createRecorder: (app, json) => {
        const recorder = mod.GourceRecorder.create(snapshotFor(app), undefined, json) as RecorderLike & {
          set_background_image?(key: string, image: ImageBitmap): void;
        };
        // Background images are viewer state, not options (#232): the
        // recording draws the ones the viewer shows when it starts.
        for (const [key, image] of backgroundImages(app)) recorder.set_background_image?.(key, image);
        return recorder;
      },
      createPlanner: (app, json) => mod.RecordPlanner.create(snapshotFor(app), json) as PlannerLike,
      createMuxer: (config, avcc, recipe) => new mod.Mp4Muxer(config, avcc, recipe) as MuxerLike,
      plan: (app, json) => mod.record_plan(snapshotFor(app), json),
      secondsPerDay: (app, json, seconds) => mod.record_seconds_per_day(snapshotFor(app), json, seconds),
      parseOptions: (json) => mod.parse_record_options(json),
      createEncoder: webCodecsEncoder,
      isConfigSupported: async (config) => {
        if (testConfig().rejectConfig?.(config)) return false;
        return webCodecsSupported(config);
      },
    };
    return f;
  });
  factory.catch(() => (factory = null));
  return factory;
}
