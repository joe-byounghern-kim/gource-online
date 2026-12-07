// SPDX-License-Identifier: GPL-3.0-or-later

// The player's entry point: the avatar preview for `?avatar-preview` (./avatar-preview.ts, viewer#182), else the
// player (./main.ts), each with only its own code.

import type { PlayerConfig } from './headers';
// Both modes need the viewer; loading it here defines <gource-viewer> as the page loads, as before the split.
import '@gource-online/viewer';

declare const __PLAYER_CONFIG__: PlayerConfig;
declare const __PLAYER_MOCK__: boolean;

const query = new URLSearchParams(window.location.search);
if (query.has('avatar-preview')) {
  const mock = __PLAYER_MOCK__ && query.has('mock');
  void import('./avatar-preview').then(({ startAvatarPreview, previewRequest }) =>
    startAvatarPreview(window, previewRequest(window.location.hash), __PLAYER_CONFIG__, mock));
} else {
  void import('./main');
}
