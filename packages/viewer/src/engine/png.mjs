// SPDX-License-Identifier: GPL-3.0-or-later

// Only the two build-owned PNGs. Canvas readback loses colour at low alpha.
// Inflate the scanlines directly and preserve the PNG channel layout. The
// engine compares the decoded pixels against the originals before upload.
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

async function decode(buffer) {
  const view = new DataView(buffer);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw new Error('invalid PNG header');
  const width = view.getUint32(16), height = view.getUint32(20);
  const colour = view.getUint8(25);
  const channels = colour === 4 ? 2 : colour === 6 ? 4 : 0;
  if (!channels || !width || !height || width > 1024 || height > 1024 ||
      view.getUint8(24) !== 8 || view.getUint8(28) !== 0) throw new Error('unsupported atlas layout');

  const chunks = [];
  for (let pos = 33; ; ) {
    const size = view.getUint32(pos), type = view.getUint32(pos + 4);
    if (pos + size + 12 > buffer.byteLength) throw new Error('truncated PNG');
    if (type === 0x49454e44) break; // IEND
    if (type === 0x49444154) chunks.push(new Uint8Array(buffer, pos + 8, size)); // IDAT
    pos += size + 12;
  }
  const stride = width * channels;
  const stream = new Blob(chunks).stream().pipeThrough(new DecompressionStream('deflate'));
  const raw = new Uint8Array((stride + 1) * height);
  let offset = 0;
  await stream.pipeTo(new WritableStream({
    write(chunk) {
      raw.set(chunk, offset);
      offset += chunk.length;
    },
  }));
  if (offset !== raw.length) throw new Error('invalid scanline length');

  const pixels = new Uint8Array(stride * height);
  let src = 0, dst = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    if (filter > 4) throw new Error('unknown PNG filter');
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[dst - channels] : 0;
      const up = y ? pixels[dst - stride] : 0;
      const corner = y && x >= channels ? pixels[dst - stride - channels] : 0;
      const pred = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up :
        filter === 3 ? (left + up) >> 1 : paeth(left, up, corner);
      pixels[dst++] = raw[src++] + pred;
    }
  }
  return { width, height, pixels };
}

function atlasError(name, error) {
  return new Error('Cannot load ' + name + ' atlas. Check the PNG files for this build. ' + error);
}

// One acquisition per pair of build URLs in this realm. Playback and recording
// may start together, but each wasm memory needs its own verified installation.
const acquisitions = new Map();

function downloadAtlases(avatars, decorations) {
  return Object.entries({ avatars, decorations }).map(async ([name, url]) => {
    try {
      const response = await fetch(url, { mode: 'same-origin', redirect: 'error' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return { name, ...await decode(await response.arrayBuffer()) };
    } catch (error) {
      throw atlasError(name, error);
    }
  });
}

export async function installAtlases(mod, avatars, decorations, ready) {
  const key = JSON.stringify([avatars, decorations]);
  let pair = acquisitions.get(key);
  if (!pair) {
    pair = { downloads: downloadAtlases(avatars, decorations), pending: 0, verified: false };
    acquisitions.set(key, pair);
  }
  pair.pending++;
  let invalid = false;
  // Observe every rejection immediately. Drain the attempt before allowing a
  // retry so it cannot race an earlier wasm initialization or a late install.
  try {
    const [init, ...atlases] = await Promise.allSettled([ready, ...pair.downloads]);
    const failed = atlases.find(result => result.status === 'rejected');
    invalid = Boolean(failed);
    if (init.status === 'rejected') throw init.reason;
    if (failed) throw failed.reason;
    for (const { value } of atlases) {
      const { name, width, height, pixels } = value;
      try {
        // Never expose the cached straight-alpha bytes to an installer.
        mod.install_atlas(name, width, height, pixels.slice());
      } catch (error) {
        invalid = true;
        throw atlasError(name, error);
      }
    }
    pair.verified = true;
  } finally {
    pair.pending--;
    // A late consumer of a failed pair must not evict a newer retry.
    if ((invalid || (!pair.pending && !pair.verified)) && acquisitions.get(key) === pair) acquisitions.delete(key);
  }
}
