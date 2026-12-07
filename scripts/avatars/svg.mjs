// SPDX-License-Identifier: GPL-3.0-or-later

// A small, deterministic rasteriser for the avatar part sources (data/avatars, docs/features/custom-avatars.md
// section 10). It reads a restricted SVG profile and returns greyscale coverage with alpha; no dependencies, so
// every machine draws the same pixels.
//
// The profile:
// - root <svg viewBox="x y w h">, in avatar pixels of data/user.png (384x512); its data-* attributes are metadata;
// - elements g, path, circle, ellipse, rect (rx/ry), polygon, polyline, line; title, desc and comments are ignored;
// - transform: matrix, translate, scale, rotate (with an optional centre), skewX, skewY;
// - paint: fill and stroke as none or a grey (#rgb or #rrggbb with equal channels, white, black), opacity,
//   fill-opacity, stroke-opacity, stroke-width, fill-rule (nonzero, evenodd), stroke-linecap (butt, round, square);
//   joins are always round; group opacity multiplies into its children;
// - path data: M L H V C S Q T A Z, absolute and relative.
// Anything else fails loudly, so a source never draws differently from what its author saw.

const SHAPES = new Set(['path', 'circle', 'ellipse', 'rect', 'polygon', 'polyline', 'line']);
const IGNORED = new Set(['title', 'desc', 'metadata']);
const INHERITED = ['fill', 'stroke', 'stroke-width', 'fill-opacity', 'stroke-opacity', 'fill-rule', 'stroke-linecap'];
const KNOWN_ATTRS = new Set([
  'id', 'class', 'transform', 'opacity', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'width', 'height', 'points',
  'x1', 'y1', 'x2', 'y2', 'stroke-linejoin', 'xmlns', 'viewBox', ...INHERITED,
]);

// ---------------------------------------------------------------------------------------------------------------
// XML

/** Parse the restricted XML of a source into `{ name, attrs, children }` nodes. */
export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  let i = 0;
  const tag = /<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
  const attr = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    const between = text.slice(i, lt);
    if (stack.length > 1 && between.trim() && stack[stack.length - 1].name === 'title') {
      stack[stack.length - 1].text = (stack[stack.length - 1].text ?? '') + between.trim();
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt);
      if (end < 0) throw new Error('unterminated declaration');
      i = end + 2;
      continue;
    }
    tag.lastIndex = lt;
    const m = tag.exec(text);
    if (!m) throw new Error(`unreadable markup at ${lt}: ${text.slice(lt, lt + 40)}`);
    i = tag.lastIndex;
    const [, closing, name, attrText, selfClosing] = m;
    if (closing) {
      const open = stack.pop();
      if (!open || open.name !== name) throw new Error(`</${name}> does not close <${open?.name}>`);
      continue;
    }
    const attrs = {};
    for (const a of attrText.matchAll(attr)) attrs[a[1]] = unescape(a[2] ?? a[3]);
    const node = { name, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (stack.length !== 1) throw new Error(`<${stack[stack.length - 1].name}> is not closed`);
  return root;
}

function unescape(s) {
  return s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]);
}

// ---------------------------------------------------------------------------------------------------------------
// Transforms: [a, b, c, d, e, f] maps (x, y) to (a x + c y + e, b x + d y + f).

const IDENTITY = [1, 0, 0, 1, 0, 0];

function multiply(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function apply(m, [x, y]) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function parseTransform(text) {
  let m = IDENTITY;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let consumed = '';
  for (const [whole, fn, args] of text.matchAll(re)) {
    consumed += whole;
    const v = numbers(args);
    let t;
    switch (fn) {
      case 'matrix':
        if (v.length !== 6) throw new Error(`matrix needs 6 numbers: ${text}`);
        t = v;
        break;
      case 'translate':
        t = [1, 0, 0, 1, v[0] ?? 0, v[1] ?? 0];
        break;
      case 'scale':
        t = [v[0], 0, 0, v[1] ?? v[0], 0, 0];
        break;
      case 'rotate': {
        const a = ((v[0] ?? 0) * Math.PI) / 180;
        const [cx, cy] = [v[1] ?? 0, v[2] ?? 0];
        const r = [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
        t = multiply(multiply([1, 0, 0, 1, cx, cy], r), [1, 0, 0, 1, -cx, -cy]);
        break;
      }
      case 'skewX':
        t = [1, 0, Math.tan(((v[0] ?? 0) * Math.PI) / 180), 1, 0, 0];
        break;
      case 'skewY':
        t = [1, Math.tan(((v[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0];
        break;
    }
    m = multiply(m, t);
  }
  if (consumed.replace(/\s|,/g, '').length !== text.replace(/\s|,/g, '').length) {
    throw new Error(`unsupported transform: ${text}`);
  }
  return m;
}

function numbers(text) {
  const out = [];
  for (const m of text.matchAll(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)) out.push(Number(m[0]));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Paint

/** A grey level 0..255 from a paint value, or null for none. */
export function grey(value, where) {
  if (value === 'none') return null;
  if (value === 'white') return 255;
  if (value === 'black') return 0;
  let m = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(value);
  if (m) {
    if (m[1].toLowerCase() !== m[2].toLowerCase() || m[2].toLowerCase() !== m[3].toLowerCase()) {
      throw new Error(`${where}: paint ${value} is not a grey`);
    }
    return parseInt(m[1] + m[1], 16);
  }
  m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(value);
  if (m) {
    if (m[1].toLowerCase() !== m[2].toLowerCase() || m[2].toLowerCase() !== m[3].toLowerCase()) {
      throw new Error(`${where}: paint ${value} is not a grey`);
    }
    return parseInt(m[1], 16);
  }
  throw new Error(`${where}: unsupported paint ${value}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Geometry: every shape becomes subpaths of points in user space, `{ points, closed }`.

const CURVE_STEPS = 24;

function pathSubpaths(d, where) {
  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const rest = d.replace(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|[\s,]/g, '');
  if (rest) throw new Error(`${where}: unreadable path data near "${rest.slice(0, 10)}"`);
  const subpaths = [];
  let cur = null;
  let x = 0, y = 0, sx = 0, sy = 0;
  let lastCtrl = null;
  let lastCmd = '';
  let i = 0;
  let cmd = '';
  const num = () => {
    const t = tokens[i++];
    if (t === undefined || /[A-Za-z]/.test(t)) throw new Error(`${where}: path data ends early`);
    return Number(t);
  };
  const flag = () => {
    // Arc flags may be written without separators ("a1 1 0 011 1"); the tokeniser keeps "011" whole.
    const t = tokens[i];
    if (t === '0' || t === '1') {
      i++;
      return Number(t);
    }
    if (/^[01]/.test(t)) {
      tokens[i] = t.slice(1);
      return Number(t[0]);
    }
    throw new Error(`${where}: bad arc flag ${t}`);
  };
  const start = (px, py) => {
    cur = { points: [[px, py]], closed: false };
    subpaths.push(cur);
  };
  const lineTo = (px, py) => {
    if (!cur) start(x, y);
    cur.points.push([px, py]);
  };
  while (i < tokens.length) {
    if (/[A-Za-z]/.test(tokens[i])) cmd = tokens[i++];
    else if (!cmd) throw new Error(`${where}: path data must start with a command`);
    const rel = cmd === cmd.toLowerCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': {
        x = ox + num();
        y = oy + num();
        sx = x;
        sy = y;
        start(x, y);
        cmd = rel ? 'l' : 'L';
        lastCtrl = null;
        break;
      }
      case 'L':
        x = ox + num();
        y = oy + num();
        lineTo(x, y);
        lastCtrl = null;
        break;
      case 'H':
        x = ox + num();
        lineTo(x, y);
        lastCtrl = null;
        break;
      case 'V':
        y = oy + num();
        lineTo(x, y);
        lastCtrl = null;
        break;
      case 'C':
      case 'S': {
        let c1;
        if (cmd.toUpperCase() === 'C') c1 = [ox + num(), oy + num()];
        else c1 = lastCtrl && /[CcSs]/.test(lastCmd) ? [2 * x - lastCtrl[0], 2 * y - lastCtrl[1]] : [x, y];
        const c2 = [ox + num(), oy + num()];
        const p = [ox + num(), oy + num()];
        for (let k = 1; k <= CURVE_STEPS; k++) {
          const t = k / CURVE_STEPS, u = 1 - t;
          lineTo(
            u * u * u * x + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p[0],
            u * u * u * y + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p[1],
          );
        }
        lastCtrl = c2;
        [x, y] = p;
        break;
      }
      case 'Q':
      case 'T': {
        let c;
        if (cmd.toUpperCase() === 'Q') c = [ox + num(), oy + num()];
        else c = lastCtrl && /[QqTt]/.test(lastCmd) ? [2 * x - lastCtrl[0], 2 * y - lastCtrl[1]] : [x, y];
        const p = [ox + num(), oy + num()];
        for (let k = 1; k <= CURVE_STEPS; k++) {
          const t = k / CURVE_STEPS, u = 1 - t;
          lineTo(u * u * x + 2 * u * t * c[0] + t * t * p[0], u * u * y + 2 * u * t * c[1] + t * t * p[1]);
        }
        lastCtrl = c;
        [x, y] = p;
        break;
      }
      case 'A': {
        const rx = Math.abs(num()), ry = Math.abs(num()), rot = num();
        const large = flag(), sweep = flag();
        const p = [ox + num(), oy + num()];
        for (const q of arcPoints(x, y, rx, ry, rot, large, sweep, p[0], p[1])) lineTo(q[0], q[1]);
        [x, y] = p;
        lastCtrl = null;
        break;
      }
      case 'Z':
        if (cur) {
          cur.closed = true;
          x = sx;
          y = sy;
          cur = null;
        }
        lastCtrl = null;
        break;
      default:
        throw new Error(`${where}: unsupported path command ${cmd}`);
    }
    lastCmd = cmd;
  }
  return subpaths;
}

/** Points along an SVG arc (endpoint parametrisation, SVG 1.1 F.6.5), excluding the start. */
function arcPoints(x1, y1, rx, ry, rotDeg, large, sweep, x2, y2) {
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return [[x2, y2]];
  const phi = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let coef = Math.sqrt(Math.max(0, num / den));
  if (large === sweep) coef = -coef;
  const cxp = (coef * rx * y1p) / ry, cyp = (-coef * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const angle = (ux, uy, vx, vy) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const steps = Math.max(4, Math.ceil((Math.abs(dt) / (2 * Math.PI)) * 64));
  const out = [];
  for (let k = 1; k <= steps; k++) {
    const t = t1 + (dt * k) / steps;
    const ex = rx * Math.cos(t), ey = ry * Math.sin(t);
    out.push(k === steps ? [x2, y2] : [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy]);
  }
  return out;
}

function ellipsePoints(cx, cy, rx, ry) {
  const n = 96;
  const points = [];
  for (let k = 0; k < n; k++) {
    const t = (2 * Math.PI * k) / n;
    points.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
  }
  return [{ points, closed: true }];
}

function rectPoints(x, y, w, h, rx, ry) {
  if (rx <= 0 || ry <= 0) return [{ points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], closed: true }];
  rx = Math.min(rx, w / 2);
  ry = Math.min(ry, h / 2);
  const points = [];
  const corner = (cx, cy, a0) => {
    for (let k = 0; k <= 12; k++) {
      const t = a0 + (Math.PI / 2) * (k / 12);
      points.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
    }
  };
  corner(x + w - rx, y + ry, -Math.PI / 2);
  corner(x + w - rx, y + h - ry, 0);
  corner(x + rx, y + h - ry, Math.PI / 2);
  corner(x + rx, y + ry, Math.PI);
  return [{ points, closed: true }];
}

function attrNum(node, name, where, fallback) {
  const v = node.attrs[name];
  if (v === undefined) {
    if (fallback === undefined) throw new Error(`${where}: <${node.name}> needs ${name}`);
    return fallback;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${where}: ${name}="${v}" is not a number`);
  return n;
}

function shapeSubpaths(node, where) {
  const a = (name, fallback) => attrNum(node, name, where, fallback);
  switch (node.name) {
    case 'path':
      return pathSubpaths(node.attrs.d ?? '', where);
    case 'circle':
      return ellipsePoints(a('cx', 0), a('cy', 0), a('r'), a('r'));
    case 'ellipse':
      return ellipsePoints(a('cx', 0), a('cy', 0), a('rx'), a('ry'));
    case 'rect': {
      const rx = node.attrs.rx ?? node.attrs.ry;
      const ry = node.attrs.ry ?? node.attrs.rx;
      return rectPoints(a('x', 0), a('y', 0), a('width'), a('height'), Number(rx ?? 0), Number(ry ?? 0));
    }
    case 'polygon':
    case 'polyline': {
      const v = numbers(node.attrs.points ?? '');
      if (v.length < 4 || v.length % 2) throw new Error(`${where}: bad points`);
      const points = [];
      for (let k = 0; k < v.length; k += 2) points.push([v[k], v[k + 1]]);
      return [{ points, closed: node.name === 'polygon' }];
    }
    case 'line':
      return [{ points: [[a('x1', 0), a('y1', 0)], [a('x2', 0), a('y2', 0)]], closed: false }];
  }
  throw new Error(`${where}: unsupported element <${node.name}>`);
}

// ---------------------------------------------------------------------------------------------------------------
// Strokes become polygons: a quad per segment and a disc per joint (round joins), caps by `stroke-linecap`. Every
// polygon winds the same way, so the nonzero rule draws their union.

function strokePolygons(subpaths, width, cap) {
  const h = width / 2;
  const polys = [];
  const disc = ([x, y]) => {
    const n = 24;
    const pts = [];
    for (let k = 0; k < n; k++) {
      const t = (2 * Math.PI * k) / n;
      pts.push([x + h * Math.cos(t), y + h * Math.sin(t)]);
    }
    return pts;
  };
  for (const sp of subpaths) {
    const pts = sp.points.filter((p, k) => k === 0 || p[0] !== sp.points[k - 1][0] || p[1] !== sp.points[k - 1][1]);
    if (sp.closed && pts.length > 1) pts.push(pts[0]);
    if (pts.length === 1) {
      if (cap === 'round') polys.push(disc(pts[0]));
      continue;
    }
    for (let k = 0; k + 1 < pts.length; k++) {
      let [p, q] = [pts[k], pts[k + 1]];
      const dx = q[0] - p[0], dy = q[1] - p[1];
      const len = Math.hypot(dx, dy);
      if (len === 0) continue;
      const ux = dx / len, uy = dy / len;
      if (cap === 'square' && !sp.closed) {
        if (k === 0) p = [p[0] - ux * h, p[1] - uy * h];
        if (k + 2 === pts.length) q = [q[0] + ux * h, q[1] + uy * h];
      }
      const nx = -uy * h, ny = ux * h;
      polys.push([[p[0] + nx, p[1] + ny], [q[0] + nx, q[1] + ny], [q[0] - nx, q[1] - ny], [p[0] - nx, p[1] - ny]]);
    }
    for (let k = 0; k < pts.length; k++) {
      const end = !sp.closed && (k === 0 || k === pts.length - 1);
      if (!end || cap === 'round') polys.push(disc(pts[k]));
    }
  }
  return polys.map(positive);
}

function signedArea(pts) {
  let a = 0;
  for (let k = 0; k < pts.length; k++) {
    const [x0, y0] = pts[k], [x1, y1] = pts[(k + 1) % pts.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

function positive(pts) {
  return signedArea(pts) < 0 ? pts.slice().reverse() : pts;
}

// ---------------------------------------------------------------------------------------------------------------
// Scanline coverage on a supersampled grid.

/** Fill `polys` (point lists in grid pixels) into `mask` (w*h bytes, 1 = inside) by `rule`. */
function fillMask(polys, rule, w, h, mask) {
  const edges = [];
  for (const pts of polys) {
    for (let k = 0; k < pts.length; k++) {
      const [x0, y0] = pts[k], [x1, y1] = pts[(k + 1) % pts.length];
      if (y0 === y1) continue;
      edges.push(y0 < y1 ? { ya: y0, yb: y1, xa: x0, slope: (x1 - x0) / (y1 - y0), dir: 1 } : { ya: y1, yb: y0, xa: x1, slope: (x0 - x1) / (y0 - y1), dir: -1 });
    }
  }
  if (!edges.length) return;
  let ymin = Infinity, ymax = -Infinity;
  for (const e of edges) {
    ymin = Math.min(ymin, e.ya);
    ymax = Math.max(ymax, e.yb);
  }
  const r0 = Math.max(0, Math.floor(ymin)), r1 = Math.min(h - 1, Math.ceil(ymax));
  const xs = [];
  for (let row = r0; row <= r1; row++) {
    const sy = row + 0.5;
    xs.length = 0;
    for (const e of edges) {
      if (sy >= e.ya && sy < e.yb) xs.push([e.xa + (sy - e.ya) * e.slope, e.dir]);
    }
    if (!xs.length) continue;
    xs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let wind = 0;
    for (let k = 0; k + 1 < xs.length; k++) {
      wind += xs[k][1];
      const inside = rule === 'evenodd' ? (k + 1) % 2 === 1 : wind !== 0;
      if (!inside) continue;
      const c0 = Math.max(0, Math.ceil(xs[k][0] - 0.5)), c1 = Math.min(w - 1, Math.ceil(xs[k + 1][0] - 0.5) - 1);
      for (let c = c0; c <= c1; c++) mask[row * w + c] = 1;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Drawing

/**
 * Read a source: its metadata (the root's data-* attributes, `title`) and its view box.
 * @returns {{ root: object, viewBox: number[], data: Record<string,string>, title: string | null }}
 */
export function readSource(text, where) {
  const doc = parseXml(text);
  const root = doc.children.find((n) => n.name === 'svg');
  if (!root || doc.children.length !== 1) throw new Error(`${where}: needs exactly one <svg> root`);
  const viewBox = numbers(root.attrs.viewBox ?? '');
  if (viewBox.length !== 4 || !(viewBox[2] > 0) || !(viewBox[3] > 0)) throw new Error(`${where}: needs a viewBox with a positive size`);
  const data = {};
  for (const [k, v] of Object.entries(root.attrs)) if (k.startsWith('data-')) data[k.slice(5)] = v;
  const title = root.children.find((n) => n.name === 'title')?.text ?? null;
  return { root, viewBox, data, title };
}

/**
 * Draw a source over a `w` x `h` pixel grid that its view box (optionally `box`, `[x, y, w, h]` in user units)
 * is stretched onto. Returns straight-alpha `L` and `A` as Float32Arrays in 0..1, plus the union `mask` of every
 * painted shape at the supersampled resolution (`ss`).
 */
export function rasterise(source, w, h, { ss = 8, box = source.viewBox, rim = 0, rimGrey = 24 / 255, where = 'source' } = {}) {
  const W = w * ss, H = h * ss;
  const [bx, by, bw, bh] = box;
  const toGrid = [W / bw, 0, 0, H / bh, (-bx * W) / bw, (-by * H) / bh];
  const L = new Float32Array(w * h), A = new Float32Array(w * h);
  const union = new Uint8Array(W * H);
  const mask = new Uint8Array(W * H);
  const layers = [];

  const walk = (node, ctm, paint, opacity) => {
    for (const child of node.children) {
      if (IGNORED.has(child.name)) continue;
      if (child.name !== 'g' && !SHAPES.has(child.name)) throw new Error(`${where}: unsupported element <${child.name}>`);
      for (const k of Object.keys(child.attrs)) {
        if (!KNOWN_ATTRS.has(k) && !k.startsWith('data-')) throw new Error(`${where}: unsupported attribute ${k} on <${child.name}>`);
      }
      const m = child.attrs.transform ? multiply(ctm, parseTransform(child.attrs.transform)) : ctm;
      const p = { ...paint };
      for (const k of INHERITED) if (child.attrs[k] !== undefined) p[k] = child.attrs[k];
      const o = opacity * Number(child.attrs.opacity ?? 1);
      if (child.name === 'g') {
        walk(child, m, p, o);
        continue;
      }
      const subpaths = shapeSubpaths(child, where);
      const toPixels = multiply(toGrid, m);
      const fill = grey(p.fill, where);
      if (fill !== null) {
        const polys = subpaths.map((sp) => sp.points.map((q) => apply(toPixels, q))).filter((pts) => pts.length > 2);
        layers.push({ polys, rule: p['fill-rule'] === 'evenodd' ? 'evenodd' : 'nonzero', grey: fill / 255, alpha: o * Number(p['fill-opacity'] ?? 1) });
      }
      const stroke = grey(p.stroke, where);
      if (stroke !== null) {
        const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
        const width = Number(p['stroke-width'] ?? 1) * scale;
        const cap = p['stroke-linecap'] ?? 'butt';
        if (!['butt', 'round', 'square'].includes(cap)) throw new Error(`${where}: unsupported stroke-linecap ${cap}`);
        const flat = subpaths.map((sp) => ({ points: sp.points.map((q) => apply(m, q)), closed: sp.closed }));
        const polys = strokePolygons(flat, width, cap).map((pts) => pts.map((q) => apply(toGrid, q)));
        layers.push({ polys, rule: 'nonzero', grey: stroke / 255, alpha: o * Number(p['stroke-opacity'] ?? 1) });
      }
    }
  };
  walk(source.root, IDENTITY, { fill: '#000', stroke: 'none' }, 1);

  const coverage = new Float32Array(w * h);
  const reduce = () => {
    coverage.fill(0);
    const unit = 1 / (ss * ss);
    for (let y = 0; y < H; y++) {
      const row = ((y / ss) | 0) * w;
      for (let x = 0; x < W; x++) if (mask[y * W + x]) coverage[row + ((x / ss) | 0)] += unit;
    }
  };
  const paintCoverage = (g, alpha) => {
    for (let i = 0; i < w * h; i++) {
      const a = coverage[i] * alpha;
      if (a <= 0) continue;
      const outA = a + A[i] * (1 - a);
      L[i] = (g * a + L[i] * A[i] * (1 - a)) / outA;
      A[i] = outA;
    }
  };

  const masks = [];
  for (const layer of layers) {
    mask.fill(0);
    fillMask(layer.polys, layer.rule, W, H, mask);
    if (layer.alpha > 0) for (let i = 0; i < mask.length; i++) union[i] |= mask[i];
    masks.push(mask.slice());
  }
  if (rim > 0) {
    // The rim: every grid cell within `rim` user units of a painted one, drawn first in a dark grey.
    const dist = distanceSquared(union, W, H, bw / W, bh / H);
    mask.fill(0);
    for (let i = 0; i < mask.length; i++) mask[i] = dist[i] <= rim * rim ? 1 : 0;
    reduce();
    paintCoverage(rimGrey, 1);
  }
  layers.forEach((layer, k) => {
    mask.set(masks[k]);
    reduce();
    paintCoverage(layer.grey, layer.alpha);
  });
  return { L, A, mask: union };
}

/** Squared Euclidean distance (in user units, grid spacing `sx` by `sy`) from every cell to the nearest set cell of `mask`. */
function distanceSquared(mask, W, H, sx, sy) {
  const INF = 1e20;
  const d = new Float64Array(W * H);
  for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 0 : INF;
  const n = Math.max(W, H);
  const f = new Float64Array(n), out = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  const pass = (len, spacing, get, set) => {
    for (let q = 0; q < len; q++) f[q] = get(q);
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    const pos = (q) => q * spacing;
    const meet = (q, p) => (f[q] + pos(q) ** 2 - (f[p] + pos(p) ** 2)) / (2 * (pos(q) - pos(p)));
    for (let q = 1; q < len; q++) {
      let s = meet(q, v[k]);
      while (s <= z[k]) {
        k--;
        s = meet(q, v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < len; q++) {
      while (z[k + 1] < pos(q)) k++;
      out[q] = (pos(q) - pos(v[k])) ** 2 + f[v[k]];
    }
    for (let q = 0; q < len; q++) set(q, out[q]);
  };
  for (let x = 0; x < W; x++) pass(H, sy, (q) => d[q * W + x], (q, val) => (d[q * W + x] = val));
  for (let y = 0; y < H; y++) pass(W, sx, (q) => d[y * W + q], (q, val) => (d[y * W + q] = val));
  return d;
}
