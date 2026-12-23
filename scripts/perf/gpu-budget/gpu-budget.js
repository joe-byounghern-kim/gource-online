// SPDX-License-Identifier: GPL-3.0-or-later
//
// GPU budget check for viewer#234: how long does the GPU need
// to draw a large settled scene when file quads are retained on the GPU and
// only directory positions change per frame, compared with today's path that
// rebuilds and re-uploads four vertices per file every frame?
//
// Input: a scene dump from `gource-rs bench --dump-scene` (format in
// crates/gource-core/src/sim/scene_dump.rs): directories and files of the
// last frame in draw order, absolute positions, and that frame's camera.
//
// Query parameters:
//   scene=<url>     scene dump
//   mode=retained|expanded|points|legacy
//                   retained: one instance per file (4-vertex strip, divisor 1)
//                   expanded: static, pre-expanded 4 vertices per file with an
//                             index buffer (no instancing), same per-frame data
//                   points:   one GL point per file (non-instanced drawArrays;
//                             gl_PointSize clamped to at least 1 px)
//                   legacy:   today's path, CPU-built vertices re-uploaded
//   shadows=0|1     a shadow pass before the files (offset 2,2), as Gource
//   copies=<n>      draw the scene n times, each copy shifted by a few world
//                   units so every copy stays on screen (n x files)
//   zoom=<z>        camera distance divided by z (1 = the engine's overview)
//   frames=<n>      fixed loop length; realtime=<s> rAF seconds (one GPU
//                   timer query per animation frame, so the timer samples
//                   run at display pacing)
//
// Results go to window.__result.

const q = new URLSearchParams(location.search);
const mode = q.get('mode') ?? 'expanded';
const shadows = q.get('shadows') !== '0';
const copies = Number(q.get('copies') ?? 1);
const zoom = Number(q.get('zoom') ?? 1);
const frames = Number(q.get('frames') ?? 300);
const realtimeSeconds = Number(q.get('realtime') ?? 8);

const canvas = document.getElementById('c');
const W = innerWidth;
const H = innerHeight;
canvas.width = W;
canvas.height = H;
const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false, preserveDrawingBuffer: false });
if (!gl) throw new Error('no webgl2');
const timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2');

async function loadScene(url) {
  const buf = await (await fetch(url)).arrayBuffer();
  const dv = new DataView(buf);
  const magic = String.fromCharCode(...new Uint8Array(buf, 0, 4));
  if (magic !== 'GSCN' || dv.getUint32(4, true) !== 1) throw new Error('not a version 1 scene dump');
  const ndirs = dv.getUint32(8, true);
  const nfiles = dv.getUint32(12, true);
  const dirs = new Float32Array(buf, 16, ndirs * 7);
  const fileBase = 16 + ndirs * 28;
  const camBase = fileBase + nfiles * 36;
  const camera = [0, 4, 8].map((o) => dv.getFloat32(camBase + o, true));
  return { ndirs, nfiles, dirs, dv, fileBase, camera };
}

async function loadTexture(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

function compile(vs, fs) {
  const p = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}

// Shared fragment shaders: GL_MODULATE and data/shaders/shadow.frag.
const FILE_FS = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform float u_shadow;
in vec4 v_colour;
in vec2 v_uv;
out vec4 o;
void main() {
  vec4 t = texture(u_tex, v_uv);
  o = u_shadow > 0.5 ? vec4(0.0, 0.0, 0.0, v_colour.a * t.a * 0.5) : t * v_colour;
}`;

const POINT_FS = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform float u_shadow;
in vec4 v_colour;
out vec4 o;
void main() {
  vec4 t = texture(u_tex, gl_PointCoord);
  o = u_shadow > 0.5 ? vec4(0.0, 0.0, 0.0, v_colour.a * t.a * 0.5) : t * v_colour;
}`;

// Retained instances: local position (relative to the directory), size,
// colour + alpha as u8, directory index. Directory positions come from a
// float texture updated every frame.
const RETAINED_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 a_local;
layout(location = 1) in float a_size;
layout(location = 2) in vec4 a_colour;
layout(location = 3) in uint a_dir;
uniform highp sampler2D u_dirs;
uniform vec4 u_cam;   // cx, cy, 1/(dist*aspect), 1/dist
uniform vec2 u_offset;
out vec4 v_colour;
out vec2 v_uv;
void main() {
  int i = int(a_dir);
  vec2 dir = texelFetch(u_dirs, ivec2(i & 1023, i >> 10), 0).xy;
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) - 0.5;
  vec2 w = dir + a_local + corner * a_size + u_offset;
  gl_Position = vec4((w.x - u_cam.x) * u_cam.z, -(w.y - u_cam.y) * u_cam.w, 0.0, 1.0);
  v_colour = a_colour;
  v_uv = corner + 0.5;
}`;

const POINTS_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 a_local;
layout(location = 1) in float a_size;
layout(location = 2) in vec4 a_colour;
layout(location = 3) in uint a_dir;
uniform highp sampler2D u_dirs;
uniform vec4 u_cam;
uniform vec2 u_offset;
uniform float u_pxPerWorld;
out vec4 v_colour;
void main() {
  int i = int(a_dir);
  vec2 dir = texelFetch(u_dirs, ivec2(i & 1023, i >> 10), 0).xy;
  vec2 w = dir + a_local + u_offset;
  gl_Position = vec4((w.x - u_cam.x) * u_cam.z, -(w.y - u_cam.y) * u_cam.w, 0.0, 1.0);
  gl_PointSize = max(1.0, a_size * u_pxPerWorld);
  v_colour = a_colour;
}`;

// Static pre-expanded quads: per vertex the corner position relative to the
// directory, colour, directory index; uv from gl_VertexID. 16 B per vertex.
const EXPANDED_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec2 a_local;
layout(location = 2) in vec4 a_colour;
layout(location = 3) in uint a_dir;
uniform highp sampler2D u_dirs;
uniform vec4 u_cam;
uniform vec2 u_offset;
out vec4 v_colour;
out vec2 v_uv;
void main() {
  int i = int(a_dir);
  vec2 dir = texelFetch(u_dirs, ivec2(i & 1023, i >> 10), 0).xy;
  vec2 w = dir + a_local + u_offset;
  gl_Position = vec4((w.x - u_cam.x) * u_cam.z, -(w.y - u_cam.y) * u_cam.w, 0.0, 1.0);
  int k = gl_VertexID & 3;
  v_uv = vec2(float(k & 1), float(k >> 1));
  v_colour = a_colour;
}`;

// Today's path: four 32-byte vertices per quad (pos, colour, uv), rebuilt on
// the CPU and uploaded every frame, drawn with an index buffer.
const LEGACY_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec4 a_colour;
layout(location = 2) in vec2 a_uv;
uniform vec4 u_cam;
uniform vec2 u_offset;
out vec4 v_colour;
out vec2 v_uv;
void main() {
  vec2 w = a_pos + u_offset;
  gl_Position = vec4((w.x - u_cam.x) * u_cam.z, -(w.y - u_cam.y) * u_cam.w, 0.0, 1.0);
  v_colour = a_colour;
  v_uv = a_uv;
}`;

function sum(values) {
  const v = [...values].sort((a, b) => a - b);
  const mean = v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
  const at = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))] ?? 0;
  return { n: v.length, mean, p50: at(0.5), p95: at(0.95), max: v[v.length - 1] ?? 0 };
}

async function main() {
  if (!['legacy', 'retained', 'expanded', 'points'].includes(mode)) throw new Error(`unknown mode ${mode}`);
  const scene = await loadScene(q.get('scene'));
  const tex = await loadTexture('./file.png');
  const { ndirs, nfiles, dirs, dv, fileBase } = scene;
  const [camX, camY, camDist] = scene.camera;

  const totalDirs = ndirs * copies;
  const totalFiles = nfiles * copies;

  // Directory base positions and the per-frame texture. Copies are shifted by
  // a few world units only, so they overlap the original on screen.
  const dirTexW = 1024;
  const dirTexH = Math.ceil(totalDirs / dirTexW);
  const dirBase = new Float32Array(totalDirs * 2);
  for (let c = 0; c < copies; c++) {
    const ox = c * 13;
    const oy = c * 7;
    for (let d = 0; d < ndirs; d++) {
      dirBase[(c * ndirs + d) * 2] = dirs[d * 7] + ox;
      dirBase[(c * ndirs + d) * 2 + 1] = dirs[d * 7 + 1] + oy;
    }
  }
  const dirTexData = new Float32Array(dirTexW * dirTexH * 2);
  const dirTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, dirTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, dirTexW, dirTexH, 0, gl.RG, gl.FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  // Files: local positions, size, colour, directory.
  const fileDir = new Uint32Array(totalFiles);
  const fileLocal = new Float32Array(totalFiles * 2);
  const fileSize = new Float32Array(totalFiles);
  const fileCol = new Uint8Array(totalFiles * 4);
  for (let i = 0; i < nfiles; i++) {
    const o = fileBase + i * 36;
    const d = dv.getUint32(o, true);
    const x = dv.getFloat32(o + 4, true), y = dv.getFloat32(o + 8, true), w = dv.getFloat32(o + 12, true);
    const c = [dv.getFloat32(o + 20, true), dv.getFloat32(o + 24, true), dv.getFloat32(o + 28, true), dv.getFloat32(o + 32, true)];
    for (let k = 0; k < copies; k++) {
      const j = k * nfiles + i;
      fileDir[j] = k * ndirs + d;
      fileLocal[j * 2] = x - dirs[d * 7];
      fileLocal[j * 2 + 1] = y - dirs[d * 7 + 1];
      fileSize[j] = w;
      for (let ch = 0; ch < 4; ch++) fileCol[j * 4 + ch] = Math.round(Math.min(1, Math.max(0, c[ch])) * 255);
    }
  }

  const aspect = W / H;
  const dist = camDist / zoom;
  const cam = [camX, camY, 1 / (dist * aspect), 1 / dist];
  const pxPerWorld = H / (2 * dist);

  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  let program;
  let legacy = null;
  if (mode === 'legacy') {
    program = compile(LEGACY_VS, FILE_FS);
    const vbuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf);
    const stride = 32;
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 24);
    // Index buffer for quads; Uint32 because 4 x 1M vertices exceed u16.
    const idx = new Uint32Array(totalFiles * 6);
    for (let i = 0; i < totalFiles; i++) {
      const b = i * 4;
      idx.set([b, b + 1, b + 2, b + 2, b + 1, b + 3], i * 6);
    }
    const ibuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    const verts = new Float32Array(totalFiles * 4 * 8);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf);
    gl.bufferData(gl.ARRAY_BUFFER, verts.byteLength, gl.STREAM_DRAW);
    legacy = { vbuf, verts };
  } else if (mode === 'expanded') {
    program = compile(EXPANDED_VS, FILE_FS);
    const vb = new ArrayBuffer(totalFiles * 4 * 16);
    const f32 = new Float32Array(vb);
    const u8 = new Uint8Array(vb);
    const u32 = new Uint32Array(vb);
    for (let i = 0; i < totalFiles; i++) {
      for (let k = 0; k < 4; k++) {
        const v = i * 4 + k;
        const ux = (k & 1) - 0.5, uy = (k >> 1) - 0.5;
        f32[v * 4] = fileLocal[i * 2] + ux * fileSize[i];
        f32[v * 4 + 1] = fileLocal[i * 2 + 1] + uy * fileSize[i];
        u8.set(fileCol.subarray(i * 4, i * 4 + 4), v * 16 + 8);
        u32[v * 4 + 3] = fileDir[i];
      }
    }
    const vbuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbuf);
    gl.bufferData(gl.ARRAY_BUFFER, vb, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 16, 8);
    gl.enableVertexAttribArray(3); gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, 16, 12);
    const idx = new Uint32Array(totalFiles * 6);
    for (let i = 0; i < totalFiles; i++) {
      const b = i * 4;
      idx.set([b, b + 1, b + 2, b + 2, b + 1, b + 3], i * 6);
    }
    const ebuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  } else {
    program = compile(mode === 'points' ? POINTS_VS : RETAINED_VS, mode === 'points' ? POINT_FS : FILE_FS);
    const inst = new ArrayBuffer(totalFiles * 20);
    const f32 = new Float32Array(inst);
    const u8 = new Uint8Array(inst);
    const u32 = new Uint32Array(inst);
    for (let i = 0; i < totalFiles; i++) {
      f32[i * 5] = fileLocal[i * 2];
      f32[i * 5 + 1] = fileLocal[i * 2 + 1];
      f32[i * 5 + 2] = fileSize[i];
      u8.set(fileCol.subarray(i * 4, i * 4 + 4), i * 20 + 12);
      u32[i * 5 + 4] = fileDir[i];
    }
    const ibuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, ibuf);
    gl.bufferData(gl.ARRAY_BUFFER, inst, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 20, 8);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 20, 12);
    gl.enableVertexAttribArray(3); gl.vertexAttribIPointer(3, 1, gl.UNSIGNED_INT, 20, 16);
    if (mode === 'retained') for (let a = 0; a < 4; a++) gl.vertexAttribDivisor(a, 1);
  }
  gl.useProgram(program);
  const U = (n) => gl.getUniformLocation(program, n);
  gl.uniform4fv(U('u_cam'), cam);
  gl.uniform1i(U('u_tex'), 0);
  if (mode !== 'legacy') gl.uniform1i(U('u_dirs'), 1);
  if (mode === 'points') gl.uniform1f(U('u_pxPerWorld'), pxPerWorld);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, dirTex);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.viewport(0, 0, W, H);
  gl.clearColor(0, 0, 0, 1);

  let tick = 0;
  let uploaded = 0;
  // Directories drift a little every frame, as the force layout does, so
  // every file's absolute position changes even though its local one does not.
  function moveDirs() {
    const t = tick * 0.05;
    for (let d = 0; d < totalDirs; d++) {
      dirTexData[d * 2] = dirBase[d * 2] + Math.sin(t + d) * 0.5;
      dirTexData[d * 2 + 1] = dirBase[d * 2 + 1] + Math.cos(t + d) * 0.5;
    }
  }

  function frame() {
    tick++;
    moveDirs();
    if (mode === 'legacy') {
      const v = legacy.verts;
      for (let i = 0; i < totalFiles; i++) {
        const d = fileDir[i];
        const cx = dirTexData[d * 2] + fileLocal[i * 2];
        const cy = dirTexData[d * 2 + 1] + fileLocal[i * 2 + 1];
        const h = fileSize[i] * 0.5;
        const r = fileCol[i * 4] / 255, g = fileCol[i * 4 + 1] / 255, b = fileCol[i * 4 + 2] / 255, a = fileCol[i * 4 + 3] / 255;
        let o = i * 32;
        for (let k = 0; k < 4; k++) {
          const ux = k & 1, uy = k >> 1;
          v[o] = cx + (ux - 0.5) * 2 * h; v[o + 1] = cy + (uy - 0.5) * 2 * h;
          v[o + 2] = r; v[o + 3] = g; v[o + 4] = b; v[o + 5] = a; v[o + 6] = ux; v[o + 7] = uy;
          o += 8;
        }
      }
      // As the engine's streams do: bufferSubData in 4 MiB chunks into a
      // buffer allocated once (crates/gource-render-webgl2/src/streams.rs).
      gl.bindBuffer(gl.ARRAY_BUFFER, legacy.vbuf);
      const chunk = (4 << 20) / 4;
      for (let off = 0; off < v.length; off += chunk) {
        gl.bufferSubData(gl.ARRAY_BUFFER, off * 4, v, off, Math.min(chunk, v.length - off));
      }
      uploaded = v.byteLength;
    } else {
      gl.bindTexture(gl.TEXTURE_2D, dirTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dirTexW, dirTexH, gl.RG, gl.FLOAT, dirTexData);
      uploaded = dirTexData.byteLength;
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    const passes = shadows ? [[1, 2, 2], [0, 0, 0]] : [[0, 0, 0]];
    for (const [shadow, ox, oy] of passes) {
      gl.uniform1f(U('u_shadow'), shadow);
      gl.uniform2f(U('u_offset'), ox, oy);
      if (mode === 'legacy' || mode === 'expanded') gl.drawElements(gl.TRIANGLES, totalFiles * 6, gl.UNSIGNED_INT, 0);
      else if (mode === 'points') gl.drawArrays(gl.POINTS, 0, totalFiles);
      else gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, totalFiles);
    }
  }

  const px = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);

  // Warm up (shader compile, first uploads).
  for (let i = 0; i < 10; i++) { frame(); sync(); }

  // 1. Fixed loop: CPU time per frame, and with a 1x1 readPixels after each
  //    frame (waits for the GPU process to finish it, as browser-bench --finish).
  const cpu = [], withGpu = [];
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    frame();
    const t1 = performance.now();
    sync();
    const t2 = performance.now();
    cpu.push(t1 - t0);
    withGpu.push(t2 - t0);
  }

  // 2. Real time: requestAnimationFrame intervals, with one GPU timer query
  //    per animation frame where the browser exposes the extension. Queries
  //    are read back on later frames, so nothing waits on the GPU here.
  const intervals = [];
  const timerSamples = [];
  const pending = [];
  let disjoint = 0;
  const drain = () => {
    while (pending.length > 0 && gl.getQueryParameter(pending[0], gl.QUERY_RESULT_AVAILABLE)) {
      if (gl.getParameter(timerExt.GPU_DISJOINT_EXT)) {
        // A disjoint event invalidates every query in flight.
        disjoint += pending.length;
        for (const stale of pending.splice(0)) gl.deleteQuery(stale);
        break;
      }
      const qy = pending.shift();
      timerSamples.push(gl.getQueryParameter(qy, gl.QUERY_RESULT) / 1e6);
      gl.deleteQuery(qy);
    }
  };
  await new Promise((resolve) => {
    let last = performance.now();
    const end = last + realtimeSeconds * 1000;
    const loop = (now) => {
      intervals.push(now - last);
      last = now;
      if (timerExt) {
        drain();
        const qy = gl.createQuery();
        gl.beginQuery(timerExt.TIME_ELAPSED_EXT, qy);
        frame();
        gl.endQuery(timerExt.TIME_ELAPSED_EXT);
        pending.push(qy);
      } else {
        frame();
      }
      if (now < end) requestAnimationFrame(loop);
      else resolve();
    };
    requestAnimationFrame(loop);
  });
  if (timerExt) {
    for (let tries = 0; tries < 500 && pending.length > 0; tries++) {
      drain();
      await new Promise((r) => setTimeout(r, 2));
    }
  }
  // The first frames include warm-up; skip them as the intervals do.
  const gpuTimer = timerExt ? { ...sum(timerSamples.slice(5)), disjoint } : null;
  const rt = sum(intervals.slice(5));

  window.__result = {
    mode, shadows, copies, zoom, files: totalFiles, dirs: totalDirs,
    viewport: `${W}x${H}`, px_per_world: pxPerWorld,
    point_size_range: [...gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)],
    uploaded_bytes_per_frame: uploaded,
    renderer: (() => { const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); })(),
    cpu: sum(cpu), with_gpu: sum(withGpu), gpu_timer: gpuTimer,
    realtime: { ...rt, fps: 1000 / rt.mean },
  };
}

main().catch((e) => { window.__result = { error: String(e && e.stack || e) }; });
