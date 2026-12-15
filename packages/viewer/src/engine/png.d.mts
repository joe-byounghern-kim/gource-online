// SPDX-License-Identifier: GPL-3.0-or-later
import type { GourceWasmModule } from './types';

export function installAtlases(mod: Pick<GourceWasmModule, 'install_atlas'>, avatars: string, decorations: string, ready?: Promise<unknown>): Promise<void>;
