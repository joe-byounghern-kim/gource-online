// SPDX-License-Identifier: GPL-3.0-or-later
// Types of the parts of build.mjs that TypeScript code imports (apps/player/vite.config.ts).

/** The static render files the player build serves under /avatars/, by path relative to /avatars/. */
export function staticAssets(): Map<string, Uint8Array>;
