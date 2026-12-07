// SPDX-License-Identifier: GPL-3.0-or-later

// The avatar preview (viewer#182), for an avatar editor on another page: `?avatar-preview` draws one avatar spec on
// the player's background, and nothing else. The spec, the log name and the choices go in the fragment, never in the
// query, so no server sees them:
//
//   ?avatar-preview#spec=<spec>&name=<log name>&view=both|base|ai&background=rrggbb
//
// `base` draws the avatar as it always shows, with its tint and parts; `ai` as it shows during AI-assisted work,
// with its accessories glowing; `both` (the default) side by side. The name seeds the default face of the slots the
// spec leaves out, and the colour when the spec has no tint.
//
// It is its own mode: no log handoff, no `ready`, no handoff timeout, no playback events. A page at one of the
// build's sender origins that embeds or opened the preview can change it without a reload: the player says
// `avatar-preview-ready` once, then answers each `avatar-preview` message with `avatar-preview-state`, to that page's
// origin only (packages/protocol, player.ts). Other pages are not heard and hear nothing. The preview loads no log
// and makes no request but its own files.

import {
  AVATAR_CATALOGUE,
  AVATAR_PART_SLOTS,
  AVATAR_VERSION,
  PLAYER_MAX_AVATAR_PREVIEW_TEXT,
  formatAvatarSpec,
  parseAvatarSpec,
  parsePlayerMessage,
  playerMessage,
  playerOriginAllowed,
  type AvatarPreviewView,
} from '@gource-online/protocol';
import { EngineMissingError, createAvatarPreview, type AvatarPreview } from '@gource-online/viewer';
import { senderWindow } from './handoff';
import type { PlayerConfig } from './headers';

/** What the preview shows. */
export interface PreviewRequest {
  spec: string;
  name: string;
  view: AvatarPreviewView;
  /** `rrggbb`, or null for the player's background. */
  background: string | null;
}

const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
const HEX6 = /^[0-9a-fA-F]{6}$/;
const text = (value: string | null) => {
  const v = (value ?? '').slice(0, PLAYER_MAX_AVATAR_PREVIEW_TEXT);
  return UNSAFE_TEXT.test(v) ? '' : v;
};

/** Reads the preview's fragment. Unknown keys are ignored; a bad value falls back to its default. */
export function previewRequest(hash: string): PreviewRequest {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const view = params.get('view');
  const background = params.get('background');
  return {
    spec: text(params.get('spec')),
    name: text(params.get('name')),
    view: view === 'base' || view === 'ai' ? view : 'both',
    background: background !== null && HEX6.test(background) ? background.toLowerCase() : null,
  };
}

/** The ids in `spec`'s `acc` and part fields that the drawn avatar does not have: unknown, or a second one for a slot. */
export function droppedIds(spec: string): string[] {
  const read = parseAvatarSpec(spec).spec;
  const kept = new Set<string>([...(read?.accessories ?? []), ...Object.values(read?.parts ?? {})]);
  const fields = new Set<string>(['acc', ...AVATAR_PART_SLOTS, 'hair']);
  const out: string[] = [];
  for (const field of spec.split(',')) {
    const colon = field.indexOf(':');
    if (colon < 0 || !fields.has(field.slice(0, colon))) continue;
    for (const id of field.slice(colon + 1).split('+')) {
      if (/^[a-z][a-z0-9-]{0,23}$/.test(id) && !kept.has(id) && !out.includes(id)) out.push(id);
    }
  }
  return out.slice(0, 32);
}

/** The canonical text of what `spec` draws, or empty for the default look. */
export function appliedSpec(spec: string): string {
  const read = parseAvatarSpec(spec).spec;
  return read ? (formatAvatarSpec(read) ?? '') : '';
}

function reducedMotion(win: Window): boolean {
  return typeof win.matchMedia === 'function' && win.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Starts the preview in `win`'s document: a canvas over the whole page. `mock` uses the placeholder engine
 * (test builds). The document's `data-preview` says how it went: `ok` (the spec gives an avatar), `default` (it
 * does not: the default look shows) or `failed`.
 */
export async function startAvatarPreview(win: Window, request: PreviewRequest, config: PlayerConfig, mock: boolean): Promise<void> {
  const doc = win.document;
  doc.title = 'Avatar preview · Gource player';
  const canvas = doc.createElement('canvas');
  canvas.className = 'avatar-preview';
  canvas.setAttribute('role', 'img');
  Object.assign(canvas.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', display: 'block' });
  doc.body.style.margin = '0';
  doc.body.style.background = '#1a1a1a';
  const app = doc.getElementById('app');
  if (app) app.replaceWith(canvas);
  else doc.body.append(canvas);

  let preview: AvatarPreview;
  try {
    preview = await createAvatarPreview(canvas, mock);
  } catch (err) {
    doc.documentElement.dataset.preview = 'failed';
    const note = doc.createElement('p');
    note.textContent = err instanceof EngineMissingError ? err.message : 'The avatar preview needs WebGL2.';
    note.style.cssText = 'position:fixed;inset:auto 0 0 0;margin:1rem;color:#e9eef7;font:14px system-ui,sans-serif';
    doc.body.append(note);
    return;
  }

  // The player's own default: every contributor has a face (packages/viewer options, `avatar-faces`).
  preview.set_option('avatar-faces', 'true');
  const motion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  // Reduced motion holds the glow steady here too.
  const applyMotion = () => preview.set_option('decor-motion', reducedMotion(win) ? 'off' : 'full');
  applyMotion();

  const started = win.performance.now();
  let current = request;
  let raf = 0;
  const draw = () => preview.draw((win.performance.now() - started) / 1000);
  // Only the accessory glow moves: on the AI side, for a spec with accessories, unless motion is reduced. Anything
  // else is drawn once per change.
  const moving = () => !reducedMotion(win) && current.view !== 'base' && (parseAvatarSpec(current.spec).spec?.accessories.length ?? 0) > 0;
  // One animation chain at most: each frame draws once and asks for the next only while something moves.
  const frame = () => {
    raf = 0;
    draw();
    if (moving()) raf = win.requestAnimationFrame(frame);
  };
  // A change shows at once, or with the next frame of a chain that runs.
  const redraw = () => {
    if (raf === 0) frame();
  };
  const LABELS: Record<AvatarPreviewView, string> = {
    both: 'Avatar preview: on the left as it always shows, on the right during AI-assisted work',
    base: 'Avatar preview, as it always shows',
    ai: 'Avatar preview, during AI-assisted work',
  };
  const show = (next: PreviewRequest): boolean => {
    current = next;
    preview.set_view(next.view);
    canvas.setAttribute('aria-label', LABELS[next.view]);
    if (next.background) {
      preview.set_option('background-colour', next.background);
      doc.body.style.background = `#${next.background}`;
    }
    const ok = preview.set_spec(next.spec, next.name);
    doc.documentElement.dataset.preview = ok ? 'ok' : 'default';
    redraw();
    return ok;
  };

  const resize = () => {
    preview.resize(canvas.clientWidth, canvas.clientHeight, win.devicePixelRatio || 1);
    draw();
  };
  new ResizeObserver(resize).observe(canvas);
  resize();
  motion?.addEventListener?.('change', () => {
    applyMotion();
    redraw();
  });
  show(request);
  // A changed fragment (an editor that navigates its frame) shows the new request.
  win.addEventListener('hashchange', () => show(previewRequest(win.location.hash)));

  // Live updates from the page that embeds or opened the preview, at an allowed origin only.
  const sender = senderWindow(win);
  if (!sender || config.senders.length === 0) return;
  win.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== sender || !playerOriginAllowed(event.origin, config.senders)) return;
    const parsed = parsePlayerMessage(event.data);
    if (!parsed || !('message' in parsed) || parsed.message.type !== 'avatar-preview') return;
    const m = parsed.message;
    const ok = show({ spec: m.spec, name: m.name, view: m.view ?? 'both', background: m.background?.toLowerCase() ?? null });
    sender.postMessage(playerMessage({ type: 'avatar-preview-state', seq: m.seq, ok, applied: appliedSpec(m.spec), dropped: droppedIds(m.spec) }), event.origin);
  });
  // `avatar-preview-ready` carries nothing private, so it may go to each allowed origin in turn; only the sender's own is delivered.
  const ready = playerMessage({ type: 'avatar-preview-ready', spec: AVATAR_VERSION, revision: AVATAR_CATALOGUE.revision });
  for (const target of config.senders) {
    try {
      sender.postMessage(ready, target);
    } catch {
      // A page that is gone hears nothing.
    }
  }
}
