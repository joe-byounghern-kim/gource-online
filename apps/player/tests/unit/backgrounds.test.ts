// SPDX-License-Identifier: GPL-3.0-or-later

// Background images (viewer#232): the keys, and the header checks made before
// an image file is decoded.

import { expect, test } from '@playwright/test';
import {
  backgroundImageSize,
  backgroundKeyOk,
  sniffBackgroundType,
} from '@gource-online/viewer/backgrounds';

test('keys are the whole view or one top-level directory name', () => {
  expect(backgroundKeyOk('')).toBe(true);
  expect(backgroundKeyOk('owner:repo')).toBe(true);
  expect(backgroundKeyOk('owner/repo')).toBe(false);
  expect(backgroundKeyOk('..')).toBe(false);
  expect(backgroundKeyOk('a\nb')).toBe(false);
  expect(backgroundKeyOk('x'.repeat(202))).toBe(false);
});

const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

const jpeg = (w: number, h: number) =>
  new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0, 6, 0x4a, 0x46, 0x49, 0x46, // APP0, skipped by its length
    0xff, 0xc0, 0, 11, 8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 0, 0, 0,
  ]);

const webp = (chunk: string, body: number[]) => {
  const b = new Uint8Array(40);
  b.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  b.set([...chunk].map((c) => c.charCodeAt(0)), 12);
  b.set(body, 20);
  return b;
};

test('the type comes from the bytes and the size from the header', () => {
  expect(sniffBackgroundType(png(1, 1))).toBe('image/png');
  expect(sniffBackgroundType(jpeg(1, 1))).toBe('image/jpeg');
  expect(sniffBackgroundType(webp('VP8X', []))).toBe('image/webp');
  expect(sniffBackgroundType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
  expect(sniffBackgroundType(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull(); // GIF

  expect(backgroundImageSize(png(1920, 1080), 'image/png')).toEqual({ width: 1920, height: 1080 });
  expect(backgroundImageSize(jpeg(640, 480), 'image/jpeg')).toEqual({ width: 640, height: 480 });
  // VP8X: 24-bit little-endian width-1 and height-1 at 24 and 27
  expect(backgroundImageSize(webp('VP8X', [0, 0, 0, 0, 0x7f, 0x07, 0, 0x37, 0x04, 0]), 'image/webp')).toEqual({ width: 1920, height: 1080 });
  // VP8L: signature 0x2f, then 14-bit width-1 and height-1
  const w = 99, h = 49;
  const bits = w | (h << 14);
  expect(backgroundImageSize(webp('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff]), 'image/webp'))
    .toEqual({ width: 100, height: 50 });
  // a header too short to say
  expect(backgroundImageSize(png(1, 1).subarray(0, 20), 'image/png')).toBeNull();
  expect(backgroundImageSize(new Uint8Array([0xff, 0xd8, 0x00]), 'image/jpeg')).toBeNull();
});
