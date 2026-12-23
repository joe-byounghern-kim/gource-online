// SPDX-License-Identifier: GPL-3.0-or-later

// The viewer's tooltips (cloud #334): one small label that appears 150 ms after a mouse rests on a control, or at once
// when the keyboard focuses one, instead of the browser's own `title` tooltip, which waits about a second and cannot
// be made faster. A control's tip is its `title`, else, for a control that shows no text (an icon button), its
// `aria-label`. A `title` set on a control in scope, by this screen or any other code (the Record button sets its own),
// moves to `data-tip`, where only this label shows it; where it says more than the control's name (the Record button's
// reason it is disabled) it stays the control's accessible description (`aria-description`). Touch shows no tooltips: there is no hover to wait on.
//
// `flash` shows a short confirmation at a control ("Link copied") in a live region, so a screen reader announces it too.

import { h } from '../dom';

/** The rest a mouse needs on a control before its tooltip shows. */
export const TIP_DELAY_MS = 150;
const FLASH_MS = 2000;
/** The gap between a control and its tooltip, and the tooltip's least distance from the window's edges. */
const GAP_PX = 8;

export interface Tooltips {
  /**
   * Shows `text` at `anchor` for a moment, announced politely: a confirmation in green, or with `tone: 'info'` a neutral
   * note (why a control is unavailable). `ms`: how long it stays (default 2 s).
   */
  flash(anchor: HTMLElement, text: string, options?: { tone?: 'success' | 'info'; ms?: number }): void;
  dispose(): void;
}

/** A control's tooltip text, or '' for none. */
export function tipText(el: Element): string {
  if (el instanceof HTMLInputElement && el.type === 'range' && !el.disabled) return '';
  const tip = el.getAttribute('data-tip');
  if (tip) return tip;
  const label = el.getAttribute('aria-label');
  return label && (el.textContent ?? '').trim() === '' ? label : '';
}

/** Sets a control's tooltip (its accessible description too, where it says more than its name). */
export function setTip(el: Element, text: string): void {
  if (el.getAttribute('data-tip') === text) return;
  if (text) el.setAttribute('data-tip', text);
  else el.removeAttribute('data-tip');
  const label = (el.getAttribute('aria-label') ?? '').toLowerCase();
  if (text && !label.includes(text.toLowerCase())) el.setAttribute('aria-description', text);
  else el.removeAttribute('aria-description');
}

/**
 * Tooltips for the controls inside `root` that match `scope` (a selector of their containers): buttons, selects and
 * inputs. Returns the flash, and the cleanup that removes every listener.
 */
export function installTooltips(root: HTMLElement, scope: string): Tooltips {
  // A disabled control gets no pointer events in some browsers (Safari): its wrapper may carry its tip (`data-tip`).
  const controls = `:is(${scope}) :is(button, select, input, [data-tip])`;
  const tip = h('div.ui-tip', { 'aria-hidden': 'true', hidden: true });
  const status = h('div.ui-tip.ui-tip-status', { role: 'status' });
  root.append(tip, status);

  let target: HTMLElement | null = null;
  /** The control just pressed: no tip over it until the mouse moves onto something else. */
  let quiet: HTMLElement | null = null;
  /** The control a confirmation shows at: no tip over it while it shows. */
  let flashed: HTMLElement | null = null;
  let timer: number | undefined;
  let flashTimer: number | undefined;
  let flashFrame = 0;

  const place = (el: HTMLElement, anchor: HTMLElement) => {
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const hgt = el.offsetHeight;
    const left = Math.min(Math.max(GAP_PX, a.left + a.width / 2 - w / 2), window.innerWidth - w - GAP_PX);
    // Below a control in the top half of the window, above one in the bottom half (the playback bar, and the toolbar
    // on a narrow screen).
    const below = a.top + a.height / 2 < window.innerHeight / 2;
    const top = below ? a.bottom + GAP_PX : a.top - hgt - GAP_PX;
    el.style.left = `${Math.max(GAP_PX, left)}px`;
    el.style.top = `${Math.max(GAP_PX, top)}px`;
  };

  const hide = () => {
    window.clearTimeout(timer);
    timer = undefined;
    target = null;
    tip.hidden = true;
  };
  const show = (el: HTMLElement) => {
    const text = tipText(el);
    if (!text || !el.isConnected) return hide();
    target = el;
    tip.textContent = text;
    tip.hidden = false;
    place(tip, el);
  };
  const later = (el: HTMLElement) => {
    window.clearTimeout(timer);
    tip.hidden = true;
    target = el;
    timer = window.setTimeout(() => {
      if (target === el) show(el);
    }, TIP_DELAY_MS);
  };
  const control = (e: Event) => {
    const el = e.target instanceof Element ? e.target.closest(controls) : null;
    return el instanceof HTMLElement && root.contains(el) ? el : null;
  };

  // A `title` would bring the browser's slow tooltip back on top of this one.
  const adopt = (el: Element) => {
    const title = el.getAttribute('title');
    if (title === null) return;
    el.removeAttribute('title');
    setTip(el, title);
    if (el === target && !tip.hidden) show(el as HTMLElement);
  };
  for (const el of root.querySelectorAll(controls)) adopt(el);
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') {
        if (r.target instanceof Element && r.target.matches(controls)) adopt(r.target);
        // A control's tip or state changed under its tooltip.
        if (r.target === target && !tip.hidden && r.attributeName !== 'title') show(target);
        continue;
      }
      for (const node of r.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(controls)) adopt(node);
        for (const el of node.querySelectorAll(controls)) adopt(el);
      }
    }
  });
  observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['title', 'data-tip', 'aria-label', 'disabled'] });

  const listeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions?]> = [
    // Whatever the mouse moves onto decides: another control, or none. (Leaving by `pointerout` alone misses the
    // play button, whose icon is replaced under the pointer.)
    [root, 'pointerover', (e) => {
      if ((e as PointerEvent).pointerType !== 'mouse') return;
      const el = control(e);
      if (el !== quiet) quiet = null;
      if (!el || el === quiet || el === flashed) hide();
      else if (el !== target) later(el);
    }],
    [root, 'pointerout', (e) => {
      // Out of the window.
      if ((e as PointerEvent).relatedTarget === null) hide();
    }],
    [root, 'focusin', (e) => {
      const el = control(e);
      if (el?.matches(':focus-visible')) show(el);
    }],
    [root, 'focusout', (e) => {
      if (control(e) === target) hide();
    }],
    [root, 'pointerdown', (e) => {
      quiet = control(e);
      hide();
    }],
    [window, 'keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Escape') hide();
    }],
    [window, 'scroll', hide, { capture: true, passive: true }],
    [window, 'resize', hide],
  ];
  for (const [t, type, fn, opts] of listeners) t.addEventListener(type, fn, opts);

  return {
    flash(anchor, text, options = {}) {
      hide();
      status.classList.toggle('is-info', options.tone === 'info');
      flashed = anchor;
      window.clearTimeout(flashTimer);
      // Emptied first, so a second copy is announced again.
      status.textContent = '';
      cancelAnimationFrame(flashFrame);
      flashFrame = requestAnimationFrame(() => {
        status.textContent = text;
        status.classList.add('is-shown');
        place(status, anchor);
      });
      flashTimer = window.setTimeout(() => {
        status.classList.remove('is-shown');
        flashed = null;
        flashTimer = window.setTimeout(() => (status.textContent = ''), 200);
      }, options.ms ?? FLASH_MS);
    },
    dispose() {
      hide();
      window.clearTimeout(flashTimer);
      cancelAnimationFrame(flashFrame);
      observer.disconnect();
      for (const [t, type, fn, opts] of listeners) t.removeEventListener(type, fn, opts);
      tip.remove();
      status.remove();
    },
  };
}
