// SPDX-License-Identifier: GPL-3.0-or-later

// The viewer's help (cloud #332): what the viewer does, one compact card per feature, each with the icon the viewer
// shows for it and one line. A toolbar button that is not offered here (Copy link, Record) has no card. No tour: everything is on one page, and closing it is the only step. The cards name the
// controls by their labels and icons, so a person who reads one finds it on screen.

import { h, icon } from '../dom';
import { recordIcon } from '../record/feature';
import { createModal, type Modal } from './modal';

export interface HelpOptions {
  /** Whether Copy link is offered (not for a log from this computer). */
  shareAvailable(): boolean;
  /** Whether Record is offered here (no on a phone or a small tablet: record/feature.ts). */
  recordAvailable(): boolean;
}

type Card = { icon: SVGSVGElement; title: string; text: string };

function card(c: Card): HTMLElement {
  return h('li.help-card', {}, h('span.help-icon', {}, c.icon), h('div.help-text', {}, h('h4.help-name', {}, c.title), h('p', {}, c.text)));
}

function section(title: string, cards: Card[]): HTMLElement {
  return h('section.help-section', {}, h('h3.help-heading', {}, title), h('ul.help-cards', {}, ...cards.map(card)));
}

/** The help's content, as it is now (Record's card only where Record is offered). */
export function helpContent(options: HelpOptions): HTMLElement {
  const record = options.recordAvailable();
  const share = options.shareAvailable();
  return h(
    'div.help',
    {},
    section('Playback', [
      { icon: icon('play'), title: 'Play and pause', text: 'Starts and stops the history.' },
      { icon: icon('seek'), title: 'Seek', text: 'Drag the bar to any date. It unlocks once the whole history has loaded.' },
      { icon: icon('speed'), title: 'Speed', text: 'Slow, Normal or Fast. Normal plays the whole history in 20 seconds to 2 minutes.' },
    ]),
    section('Camera and users', [
      { icon: icon('touch'), title: 'Touch', text: 'Tap a user to follow them · drag to move · pinch to zoom.' },
      { icon: icon('mouse'), title: 'Mouse', text: 'Click a user or file to follow it · drag to move · right-drag to rotate · scroll to zoom.' },
      { icon: icon('keyboard'), title: 'Keyboard', text: 'On the visualisation, Tab follows the next user; Esc moves on to the playback bar.' },
    ]),
    section('Toolbar', [
      ...(share ? [{ icon: icon('share'), title: 'Copy link', text: 'Copies a link to this view with your settings.' }] : []),
      ...(record ? [{ icon: recordIcon(), title: 'Record', text: 'Saves this view as a video file.' }] : []),
      { icon: icon('sliders'), title: 'Settings and styles', text: 'Styles, colours, labels, filters, what to show and the performance overlay.' },
    ]),
    record
      ? h(
        'section.help-section',
        {},
        h('h3.help-heading', {}, 'Recording'),
        h('p.help-line', {}, 'A recording plays the history again off screen, in your current settings, and saves an MP4 file; the view here pauses meanwhile.'),
      )
      : null,
  );
}

export function createHelp(options: HelpOptions): Modal {
  return createModal({ id: 'viewer-help', title: 'How the viewer works', className: 'help-modal', body: () => helpContent(options) });
}
