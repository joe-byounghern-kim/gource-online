// SPDX-License-Identifier: GPL-3.0-or-later

// Background images (viewer#232): the panel section "Background images". An
// image chosen here stays in this page's memory: it is never uploaded and never
// put in a link, a saved result or a recording's recipe.

import {
  BACKGROUND_TYPES,
  BACKGROUND_VIEW,
  BackgroundImageError,
  backgroundImages,
  clearBackgroundImage,
  decodeBackground,
  setBackgroundImage,
  type GourceApp,
} from '@gource-online/viewer';
import { h } from './dom';

export interface BackgroundsHost {
  engine(): GourceApp | null;
}

interface Row {
  el: HTMLElement;
  status: HTMLElement;
  remove: HTMLButtonElement;
}

/** Panel section "Background images": the whole view's image, and one per repository area on screen. */
export class BackgroundsSection {
  readonly el: HTMLDetailsElement;
  private readonly host: BackgroundsHost;
  private readonly list: HTMLElement;
  private readonly areasNote: HTMLElement;
  private readonly rows = new Map<string, Row>();
  /** Keys with an image shown. */
  private readonly shown = new Set<string>();
  /** The one decode that may still finish for each key: another choice, Remove or leaving ends it. */
  private readonly pending = new Map<string, number>();
  private loads = 0;
  private areas: string[] = [];
  private disposed = false;

  constructor(host: BackgroundsHost) {
    this.host = host;
    this.list = h('div.bg-rows');
    this.areasNote = h('p.section-note.bg-areas-note', {},
      'Turn on “An area per repository” under Playback & camera to give each repository its own image.');
    this.el = h(
      'details.panel-section',
      { 'data-section': 'backgrounds' },
      h('summary', {}, 'Background images'),
      h('div.section-content', {},
        h('p.section-note', {}, 'PNG, JPEG or WebP, up to 8 MiB. Images you choose stay in this browser: they are not uploaded or put in a link.'),
        this.list,
        this.areasNote),
    );
    this.el.addEventListener('toggle', () => this.refresh());
    this.render();
  }

  /** Reads the areas on screen again (the panel calls it while open). */
  refresh(): void {
    const names = this.host.engine()?.area_names() ?? [];
    if (names.length === this.areas.length && names.every((n, i) => n === this.areas[i])) return;
    this.areas = names;
    this.render();
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
  }

  private render(): void {
    const keys = [BACKGROUND_VIEW, ...this.areas];
    // keep rows that still apply, so a status note survives
    for (const key of [...this.rows.keys()]) if (!keys.includes(key) && !this.shown.has(key)) this.rows.delete(key);
    const shown = [...new Set([...keys, ...this.shown])];
    this.list.replaceChildren(...shown.map((key) => this.row(key).el));
    this.areasNote.hidden = this.areas.length > 0;
    for (const key of shown) this.update(key);
  }

  private row(key: string): Row {
    const existing = this.rows.get(key);
    if (existing) return existing;
    const label = key === BACKGROUND_VIEW ? 'Whole view' : key;
    const input = h('input.bg-file', { type: 'file', accept: BACKGROUND_TYPES.join(','), hidden: true, 'aria-hidden': 'true', tabindex: -1 });
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.value = '';
      if (file) void this.show(key, file, this.begin(key));
    });
    const choose = h('button.btn.btn-small.bg-choose', { type: 'button', 'aria-label': `Choose an image for ${label}`, onclick: () => input.click() }, 'Choose…');
    const remove = h('button.btn.btn-small.bg-remove', { type: 'button', 'aria-label': `Remove the image of ${label}`, onclick: () => this.remove(key) }, 'Remove');
    const status = h('span.bg-status', { 'aria-live': 'polite' });
    const el = h('div.bg-row', { 'data-key': key }, h('span.bg-label', { title: label }, label), choose, remove, input, status);
    const row = { el, status, remove };
    this.rows.set(key, row);
    return row;
  }

  private update(key: string): void {
    const row = this.row(key);
    row.remove.disabled = !this.shown.has(key);
    // a failed choice's note stays until the next image or Remove
    if (row.status.dataset.note) return;
    row.status.textContent = this.shown.has(key) ? 'Your image' : '';
  }

  private note(key: string, text: string): void {
    const row = this.row(key);
    row.status.textContent = text;
    row.status.dataset.note = 'true';
    if (!this.list.contains(row.el)) this.render();
  }

  /** Starts the load that now decides `key`'s image; any earlier one for it no longer counts. */
  private begin(key: string): number {
    const load = ++this.loads;
    this.pending.set(key, load);
    return load;
  }

  private current(key: string, load: number): boolean {
    return !this.disposed && this.pending.get(key) === load;
  }

  /** `load` ended without showing anything: if it was still `key`'s, the key has no load pending. */
  private settle(key: string, load: number): void {
    if (this.pending.get(key) === load) this.pending.delete(key);
  }

  /** Decodes and shows `blob` as `key`'s image, unless another choice or Remove came first. */
  private async show(key: string, blob: Blob, load: number): Promise<void> {
    const engine = this.host.engine();
    if (!engine) {
      this.settle(key, load);
      return;
    }
    let image: ImageBitmap | null = null;
    try {
      image = await decodeBackground(blob);
      // the viewer left, or chose another image or removed this one while it decoded
      if (!this.current(key, load) || this.host.engine() !== engine) {
        image.close();
        this.settle(key, load);
        return;
      }
      setBackgroundImage(engine, key, image);
    } catch (err) {
      image?.close();
      // an error of a decode that no longer counts says nothing about the image shown
      if (!this.current(key, load)) return;
      this.pending.delete(key);
      this.note(key, err instanceof BackgroundImageError ? err.message : 'The image could not be shown.');
      return;
    }
    this.pending.delete(key);
    this.shown.add(key);
    delete this.row(key).status.dataset.note;
    this.render();
  }

  private remove(key: string): void {
    this.pending.delete(key);
    const engine = this.host.engine();
    if (engine && backgroundImages(engine).has(key)) clearBackgroundImage(engine, key);
    this.shown.delete(key);
    delete this.row(key).status.dataset.note;
    this.render();
  }
}
