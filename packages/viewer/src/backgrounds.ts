// SPDX-License-Identifier: GPL-3.0-or-later

// Background images (viewer#232): one behind the whole view, and one per
// `repo-areas` cell, keyed by the cell's top-level directory name
// (`owner:repo`). The engine draws them; this module checks and decodes the
// image files, and keeps the decoded images beside the engine so a
// recording started later draws them too. Nothing here sends an image
// anywhere.

import type { GourceApp } from './engine/types';

/** The whole view's key. */
export const BACKGROUND_VIEW = '';
/** Largest image file read, in bytes. */
export const BACKGROUND_MAX_BYTES = 8 * 1024 * 1024;
/** Longest side the engine gets: larger images are scaled down to it. */
export const BACKGROUND_MAX_SIDE = 2048;
/** Largest image decoded, by the size in its header: a small file must not decode to gigabytes. */
export const BACKGROUND_MAX_PIXELS = 40_000_000;
export const BACKGROUND_MAX_DECODE_SIDE = 16384;
/** Most cell images at once (the engine's limit, beside the whole view's). */
export const BACKGROUND_MAX_AREAS = 32;
export const BACKGROUND_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type BackgroundType = (typeof BACKGROUND_TYPES)[number];

export type BackgroundErrorCode = 'type' | 'size' | 'dimensions' | 'decode' | 'engine';

export class BackgroundImageError extends Error {
  readonly code: BackgroundErrorCode;
  constructor(code: BackgroundErrorCode, message: string) {
    super(message);
    this.name = 'BackgroundImageError';
    this.code = code;
  }
}

/** A key the engine takes: the whole view's, or one top-level directory name without `/` or control characters. */
export function backgroundKeyOk(key: string): boolean {
  if (key === BACKGROUND_VIEW) return true;
  return [...key].length <= 201 && key !== '.' && key !== '..' && !/[/\u0000-\u001f\u007f-\u009f]/.test(key);
}

/** What the bytes are, by their signature (never by a name or a server's word): PNG, JPEG, WebP or nothing. */
export function sniffBackgroundType(bytes: Uint8Array): BackgroundType | null {
  const at = (i: number, ...values: number[]) => values.every((v, j) => bytes[i + j] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** Width and height from the image's header, or null when the header does not say. */
export function backgroundImageSize(bytes: Uint8Array, type: BackgroundType): { width: number; height: number } | null {
  const u16be = (i: number) => (bytes[i]! << 8) | bytes[i + 1]!;
  const u32be = (i: number) => ((bytes[i]! << 24) >>> 0) + (bytes[i + 1]! << 16) + (bytes[i + 2]! << 8) + bytes[i + 3]!;
  const u24le = (i: number) => bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16);
  if (type === 'image/png') {
    // IHDR is the first chunk: length, "IHDR", width, height
    if (bytes.length < 24 || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null;
    return { width: u32be(16), height: u32be(20) };
  }
  if (type === 'image/webp') {
    if (bytes.length < 30) return null;
    const chunk = String.fromCharCode(...bytes.subarray(12, 16));
    if (chunk === 'VP8X') return { width: u24le(24) + 1, height: u24le(27) + 1 };
    if (chunk === 'VP8L') {
      const b = (i: number) => bytes[21 + i]!;
      return { width: 1 + (b(0) | ((b(1) & 0x3f) << 8)), height: 1 + ((b(1) >> 6) | (b(2) << 2) | ((b(3) & 0x0f) << 10)) };
    }
    if (chunk === 'VP8 ') return { width: (bytes[26]! | (bytes[27]! << 8)) & 0x3fff, height: (bytes[28]! | (bytes[29]! << 8)) & 0x3fff };
    return null;
  }
  // JPEG: walk the segments to the first start-of-frame
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: u16be(i + 7), height: u16be(i + 5) };
    }
    i += 2 + u16be(i + 2);
  }
  return null;
}

/**
 * Checks and decodes an image file for the engine: PNG, JPEG or WebP by its bytes, at most `BACKGROUND_MAX_BYTES`,
 * scaled down to `BACKGROUND_MAX_SIDE`, without premultiplied alpha. Throws a `BackgroundImageError`.
 */
export async function decodeBackground(blob: Blob): Promise<ImageBitmap> {
  if (blob.size > BACKGROUND_MAX_BYTES) throw new BackgroundImageError('size', 'The image is larger than 8 MiB.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const type = sniffBackgroundType(bytes);
  if (!type) throw new BackgroundImageError('type', 'Choose a PNG, JPEG or WebP image.');
  const size = backgroundImageSize(bytes, type);
  if (!size || size.width < 1 || size.height < 1 || size.width > BACKGROUND_MAX_DECODE_SIDE || size.height > BACKGROUND_MAX_DECODE_SIDE
    || size.width * size.height > BACKGROUND_MAX_PIXELS) {
    throw new BackgroundImageError('dimensions', 'The image is too large to show.');
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type }), { premultiplyAlpha: 'none', imageOrientation: 'from-image' });
  } catch {
    throw new BackgroundImageError('decode', 'The image could not be read.');
  }
  const scale = Math.min(1, BACKGROUND_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale >= 1) return bitmap;
  try {
    return await createImageBitmap(bitmap, {
      resizeWidth: Math.max(1, Math.round(bitmap.width * scale)),
      resizeHeight: Math.max(1, Math.round(bitmap.height * scale)),
      resizeQuality: 'high',
      premultiplyAlpha: 'none',
    });
  } catch {
    throw new BackgroundImageError('decode', 'The image could not be read.');
  } finally {
    bitmap.close();
  }
}

const shown = new WeakMap<GourceApp, Map<string, ImageBitmap>>();

/** Shows `image` for `key` on `app` and keeps it for recordings; the image it replaces is released. */
export function setBackgroundImage(app: GourceApp, key: string, image: ImageBitmap): void {
  if (!backgroundKeyOk(key)) throw new BackgroundImageError('engine', 'Not a repository area.');
  try {
    app.set_background_image(key, image);
  } catch {
    throw new BackgroundImageError('engine', 'The view cannot show more background images.');
  }
  let map = shown.get(app);
  if (!map) shown.set(app, (map = new Map()));
  const old = map.get(key);
  if (old && old !== image) old.close();
  map.set(key, image);
}

/** Removes `key`'s image from `app`. */
export function clearBackgroundImage(app: GourceApp, key: string): void {
  app.clear_background_image(key);
  const map = shown.get(app);
  map?.get(key)?.close();
  map?.delete(key);
}

/** The images `app` shows, by key: a recording draws the same. */
export function backgroundImages(app: GourceApp): ReadonlyMap<string, ImageBitmap> {
  return shown.get(app) ?? new Map();
}
