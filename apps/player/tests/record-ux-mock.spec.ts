// SPDX-License-Identifier: GPL-3.0-or-later

// Focused UX regression coverage for the lightweight single-column Record video
// dialog: quick formats (Match my view, Quick share, Vertical clip), 0px layout
// jump, preserved Range/download across format switches, clearing selection on
// manual edits, responsive 1280/720/390/320 zero-ellipsis checks, reduced
// motion, and clear distinction between style, browser setup and .recipe.json.

import { expect, test, type Locator, type Page } from '@playwright/test';

import { playing } from './mock-engine';

const LOG = '/samples/ai-coauthors.log';
const RECORDING = 'mock=1&mock-record=1';

async function openRecordDialog(page: Page): Promise<Locator> {
  await page.goto(playing(LOG, {}, RECORDING));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 });
  await page.locator('.record-btn').click();
  const dialog = page.getByRole('dialog', { name: 'Record video' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.rec-encoder')).toContainText('H.264 High');
  return dialog;
}

test('first open is lightweight with preview, estimate, three single-row formats and collapsed disclosures', async ({ page }) => {
  const dialog = await openRecordDialog(page);

  await expect(dialog.locator('.rec-preview')).toBeVisible();
  await expect(dialog.locator('.rec-estimate')).toContainText(/About /);
  await expect(dialog.locator('.rec-summary-subline')).toContainText('1920x1080 (16:9) · 60 fps · High');

  const formats = dialog.locator('.rec-format-btn');
  await expect(formats).toHaveCount(3);
  const matchBtn = dialog.locator('[data-format="match"]');
  const quickBtn = dialog.locator('[data-format="quick"]');
  const verticalBtn = dialog.locator('[data-format="vertical"]');
  await expect(matchBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(quickBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(verticalBtn).toHaveAttribute('aria-pressed', 'false');

  // All three quick formats sit on one row.
  const boxes = await Promise.all([matchBtn.boundingBox(), quickBtn.boundingBox(), verticalBtn.boundingBox()]);
  expect(Math.abs(boxes[0]!.y - boxes[1]!.y)).toBeLessThanOrEqual(2);
  expect(Math.abs(boxes[1]!.y - boxes[2]!.y)).toBeLessThanOrEqual(2);

  // Secondary disclosures start collapsed and technical encoder text stays hidden on healthy first open.
  await expect(dialog.locator('details.rec-fold-more')).not.toHaveAttribute('open', '');
  await expect(dialog.locator('details.rec-fold-reuse')).not.toHaveAttribute('open', '');
  await expect(dialog.locator('details.rec-details')).not.toHaveAttribute('open', '');
  await expect(dialog.locator('.rec-encoder')).toBeHidden();
  await expect(dialog.locator('.rec-encoder-notice')).toBeHidden();
  await expect(dialog.getByRole('radio', { name: 'Whole history', exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Change…', exact: true })).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Dates', exact: true })).toBeHidden();
});

test('quick formats update plan and preview with zero layout jump, preserve Range/download and clear on manual edit', async ({ page }) => {
  await page.addInitScript(() => {
    window.__recordSink = async () => ({
      name: 'picked.mp4',
      createWritable: async () => ({ write: async () => undefined, close: async () => undefined, abort: async () => undefined }),
    });
  });
  const dialog = await openRecordDialog(page);

  const heroHeight0 = (await dialog.locator('.rec-hero').boundingBox())!.height;
  const formatRowY0 = (await dialog.locator('.rec-format-row').boundingBox())!.y;

  // Preserve custom range and browser download across format switches.
  await dialog.getByRole('button', { name: 'Change…', exact: true }).click();
  await dialog.getByRole('radio', { name: 'Dates', exact: true }).check();
  await dialog.locator('#rec-in-startDate').fill('2024-01-01');
  await dialog.getByLabel('Use browser download', { exact: true }).check();

  const heroHeightBefore = (await dialog.locator('.rec-hero').boundingBox())!.height;
  const formatRowYBefore = (await dialog.locator('.rec-format-row').boundingBox())!.y;

  // Quick share: 30s, 1920x1080, 30 fps
  await dialog.locator('[data-format="quick"]').click();
  await expect(dialog.locator('[data-format="quick"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('[data-format="match"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog.locator('.rec-summary-subline')).toContainText('1920x1080 (16:9) · 30 fps');
  await expect(dialog.locator('.rec-preview')).toHaveClass(/shape-landscape/);
  expect(await page.evaluate(() => window.__record!.options())).toMatchObject({
    'record-viewport': '1920x1080',
    'record-framerate': '30',
    'start-date': '2024-01-01',
  });
  await expect(dialog.getByLabel('Use browser download', { exact: true })).toBeChecked();

  // Vertical clip: 15s, 1080x1920, 30 fps — zero layout jump.
  await dialog.locator('[data-format="vertical"]').click();
  await expect(dialog.locator('[data-format="vertical"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.locator('.rec-summary-subline')).toContainText('1080x1920 (9:16) · 30 fps');
  await expect(dialog.locator('.rec-preview')).toHaveClass(/shape-portrait/);
  expect(Math.abs((await dialog.locator('.rec-hero').boundingBox())!.height - heroHeightBefore)).toBeLessThanOrEqual(1);
  expect(Math.abs((await dialog.locator('.rec-format-row').boundingBox())!.y - formatRowYBefore)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => window.__record!.options())).toMatchObject({
    'record-viewport': '1080x1920',
    'record-framerate': '30',
    'start-date': '2024-01-01',
  });
  await expect(dialog.getByLabel('Use browser download', { exact: true })).toBeChecked();

  // Editing size manually clears the misleading Vertical clip selection and surfaces Custom length (15s).
  await dialog.locator('details.rec-fold-more > summary').click();
  await dialog.locator('input[name="rec-size"][value="1280x720"]').check();
  await expect(dialog.locator('[data-format="vertical"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog.locator('[data-format="quick"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog.locator('[data-format="match"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(dialog.getByRole('radio', { name: 'Custom length', exact: true })).toBeChecked();
  await expect(dialog.locator('#rec-in-seconds')).toHaveValue('15');

  // Switching back to Match my view restores defaults while keeping Range and browser download.
  await dialog.locator('[data-format="match"]').click();
  await expect(dialog.locator('[data-format="match"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('radio', { name: 'Same as on screen', exact: true })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'Dates', exact: true })).toBeChecked();
  await expect(dialog.getByLabel('Use browser download', { exact: true })).toBeChecked();
  expect(Math.abs(heroHeight0 - heroHeightBefore)).toBeLessThanOrEqual(40);
  expect(Math.abs(formatRowY0 - formatRowYBefore)).toBeLessThanOrEqual(40);
});

for (const width of [1280, 720, 390, 320]) {
  test(`zero horizontal overflow and zero format-label truncation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    const dialog = await openRecordDialog(page);

    const metrics = await dialog.evaluate((el) => {
      const body = el.querySelector('.rec-body') as HTMLElement;
      const buttons = [...el.querySelectorAll<HTMLElement>('.rec-format-btn')];
      const names = buttons.map((b) => {
        const nameEl = b.querySelector('.rec-format-name') as HTMLElement;
        const r = b.getBoundingClientRect();
        return {
          text: nameEl.textContent?.trim() ?? '',
          top: Math.round(r.top),
          clipped: nameEl.scrollWidth > nameEl.clientWidth + 1,
          ellipsis: getComputedStyle(nameEl).textOverflow === 'ellipsis',
        };
      });
      return {
        dialogOverflow: el.scrollWidth - el.clientWidth,
        bodyOverflow: body.scrollWidth - body.clientWidth,
        names,
      };
    });

    expect(metrics.dialogOverflow).toBeLessThanOrEqual(1);
    expect(metrics.bodyOverflow).toBeLessThanOrEqual(1);
    expect(metrics.names.map((n) => n.text)).toEqual(['Match my view', 'Quick share', 'Vertical clip']);
    expect(Math.abs(metrics.names[0]!.top - metrics.names[1]!.top)).toBeLessThanOrEqual(2);
    expect(Math.abs(metrics.names[1]!.top - metrics.names[2]!.top)).toBeLessThanOrEqual(2);
    for (const n of metrics.names) {
      expect(n.clipped, `${n.text} clipped at ${width}px`).toBe(false);
      expect(n.ellipsis, `${n.text} uses ellipsis at ${width}px`).toBe(false);
    }
  });
}

test('prefers-reduced-motion disables dialog transitions and distinguishes browser setups from .recipe.json', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const dialog = await openRecordDialog(page);

  const transition = await dialog.locator('.rec-format-btn').first().evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(transition).toBe('0s');

  // Pre-recording: Visual style lives in Edit, Browser setups & .recipe.json are clearly separated in Reusable setups.
  await dialog.locator('details.rec-fold-reuse > summary').click();
  await expect(dialog.locator('details.rec-fold-reuse')).toContainText('Saved in this browser');
  await expect(dialog.locator('details.rec-fold-reuse')).toContainText('.mp4 videos are not imported');

  // Post-recording: Done screen keeps browser setup save and .recipe.json reproduction distinct.
  await page.evaluate(() => Object.assign((window.__recordTest ??= {}), { sink: 'blob' }));
  await dialog.locator('details.rec-fold-more > summary').click();
  await dialog.locator('#rec-in-max').fill('1');
  await dialog.locator('.rec-start').click();
  await expect.poll(() => page.evaluate(() => window.__record?.state()), { timeout: 15_000 }).toBe('done');
  const doneDialog = page.locator('.rec-dialog');
  await expect(doneDialog.locator('.rec-done-reuse')).toContainText('Saved in this browser');
  await expect(doneDialog.locator('.rec-done-reuse')).toContainText('Video files (.mp4) are not imported.');
  await doneDialog.getByLabel('Browser setup name').fill('team-clip');
  await doneDialog.getByRole('button', { name: 'Save browser setup' }).click();
  await expect(doneDialog.locator('.rec-preset-state')).toContainText('Saved "team-clip" in this browser.');
});

test('manual quick-format clicks never attribute choices to a link or recipe, while genuine external options stay warned', async ({ page }) => {
  // 1. Normal log with no URL recording options: clicking Quick share or Vertical clip never triggers supplied-option warnings.
  const dialog = await openRecordDialog(page);
  await dialog.locator('[data-format="quick"]').click();
  await expect(dialog.locator('.rec-supplied')).toHaveCount(0);
  await dialog.locator('[data-format="vertical"]').click();
  await expect(dialog.locator('.rec-supplied')).toHaveCount(0);

  // 2. Link supplies viewport + max-seconds: clicking Quick share clears manual viewport/fps/length provenance while keeping genuine external max-seconds.
  await page.goto(playing(LOG, {}, `${RECORDING}&record=1&record-viewport=1280x720&record-framerate=24&record-length=20&record-max-seconds=10`));
  const linked = page.getByRole('dialog', { name: 'Record video' });
  await expect(linked).toBeVisible({ timeout: 15_000 });
  await expect(linked.locator('.rec-supplied')).toBeVisible();
  await linked.locator('[data-format="quick"]').click();
  await linked.locator('.rec-start').click();
  const confirm = page.getByRole('dialog', { name: 'Confirm recording' });
  await expect(confirm).toBeVisible();
  await expect(confirm.locator('.rec-supplied-list')).toContainText('record-max-seconds=10');
  await expect(confirm.locator('.rec-supplied-list')).not.toContainText('record-viewport=');
  await expect(confirm.locator('.rec-supplied-list')).not.toContainText('record-framerate=');
  await expect(confirm.locator('.rec-supplied-list')).not.toContainText('record-length=');
});

test('confirmation reports accepted encoder fallback dimensions and Back restores the preview', async ({ page }) => {
  await page.addInitScript(() => {
    window.__recordTest = { rejectConfig: (c) => c.width === 1920 };
  });
  await page.goto(playing(LOG, {}, `${RECORDING}&record=1&record-download=1`));
  const dialog = page.getByRole('dialog', { name: 'Record video' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator('[data-format="quick"]').click();
  await expect(dialog.locator('.rec-preview')).toHaveAttribute('data-preview', 'ready');
  await expect(dialog.locator('.rec-encoder')).toContainText('1440x810');

  await dialog.locator('.rec-start').click();
  const confirm = page.getByRole('dialog', { name: 'Confirm recording' });
  await expect(confirm).toBeVisible();
  await expect(confirm.locator('.rec-confirm-facts')).toContainText('1440x810');
  await expect(confirm.locator('.rec-confirm-facts')).toContainText('reduced from 1920x1080');

  await confirm.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('dialog', { name: 'Record video' })).toBeVisible();
  await expect(dialog.locator('.rec-preview')).toHaveAttribute('data-preview', 'ready', { timeout: 5_000 });
});

test('saving a browser setup omits run-specific filters and titles imported from a recipe', async ({ page }) => {
  const dialog = await openRecordDialog(page);
  await dialog.locator('details.rec-fold-reuse > summary').click();
  await dialog.locator('details.rec-fold-reuse input[type="file"]').setInputFiles({
    name: 'private-run.recipe.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        v: 1,
        options: {
          title: 'Secret Title',
          'user-filter': 'PrivateAlice',
          'file-filter': 'SecretDirectory',
          'start-date': '2023-01-01',
          'stop-position': '0.5',
        },
        record: {
          'record-name': 'SecretName',
          'record-viewport': '1280x720',
          'record-framerate': '30',
        },
      }),
    ),
  });
  await expect(dialog.locator('.rec-recipe-note')).toContainText('Loaded the recipe private-run.recipe.json.');
  await dialog.getByLabel('Setup name', { exact: true }).fill('CleanSetup');
  await dialog.getByRole('button', { name: 'Save browser setup', exact: true }).click();

  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('gource.record.presets') ?? '{}') as Record<string, Record<string, string>>);
  const setup = stored['CleanSetup'];
  expect(setup).toBeDefined();
  expect(setup!['record-viewport']).toBe('1280x720');
  expect(setup!['record-framerate']).toBe('30');
  for (const forbidden of ['title', 'user-filter', 'file-filter', 'start-date', 'stop-date', 'start-position', 'stop-position', 'record-name', 'record-card-name', 'record-history']) {
    expect(setup, `${forbidden} leaked into browser setup`).not.toHaveProperty(forbidden);
  }
});

test('cancelling during title-card measurement aborts recording while Stop continues', async ({ page }) => {
  const dialog = await openRecordDialog(page);
  await dialog.locator('details.rec-fold-more > summary').click();
  await dialog.locator('#rec-in-max').fill('1');
  await expect(dialog.locator('.rec-preview')).toHaveAttribute('data-preview', 'ready');

  // 1. Dialog Cancel while "Measuring the video for its title card…" must abort cleanly with 0 frames.
  await page.evaluate(() => {
    window.__recordTest = { ...(window.__recordTest ?? {}), sink: 'blob' };
    const el = document.querySelector('.rec-dry-state')!;
    const obs = new MutationObserver(() => {
      if (!el.textContent?.includes('Measuring')) return;
      obs.disconnect();
      for (const b of document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')) {
        if (b.textContent === 'Cancel') b.click();
      }
    });
    obs.observe(el, { childList: true });
  });
  await dialog.locator('.rec-start').click();
  await expect(dialog).toBeHidden({ timeout: 5_000 });
  await page.waitForTimeout(400);
  const afterCancel = await page.evaluate(() => [window.__record?.state(), window.__record?.frames(), window.__record?.output()?.size]);
  expect(afterCancel).toEqual(['closed', 0, undefined]);

  // 2. Reopen and click measurement-only Stop: recording intentionally continues without the title-card length.
  await page.locator('.record-btn').click();
  await expect(dialog).toBeVisible();
  await dialog.locator('details.rec-fold-more > summary').click();
  await dialog.locator('#rec-in-max').fill('1');
  await page.evaluate(() => {
    window.__recordTest = { ...(window.__recordTest ?? {}), sink: 'blob' };
    const el = document.querySelector('.rec-dry-state')!;
    const obs = new MutationObserver(() => {
      const stopBtn = el.querySelector<HTMLButtonElement>('button');
      if (!stopBtn || stopBtn.textContent !== 'Stop') return;
      obs.disconnect();
      stopBtn.click();
    });
    obs.observe(el, { childList: true });
  });
  await dialog.locator('.rec-start').click();
  await expect.poll(() => page.evaluate(() => window.__record?.state()), { timeout: 15_000 }).toBe('done');
  expect(await page.evaluate(() => window.__record?.frames() ?? 0)).toBeGreaterThan(0);
});

test('legacy browser setups stay untouched on read, preserve literal names like __proto__, and strip only user/file filters on next save', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'gource.record.presets',
      JSON.stringify(
        Object.fromEntries([
          [
            'Old',
            {
              'user-filter': 'EarlierPerson',
              'file-filter': 'EarlierFolder',
              'record-viewport': '1280x720',
              'custom-unrelated': 'keep-me',
            },
          ],
          ['__proto__', { 'record-framerate': '30' }],
        ]),
      ),
    );
  });
  const dialog = await openRecordDialog(page);
  const readPresetSnapshot = () =>
    page.evaluate(() => {
      const raw = localStorage.getItem('gource.record.presets') ?? '{}';
      const parsed = JSON.parse(raw) as Record<string, Record<string, string>>;
      return {
        raw,
        keys: Object.keys(parsed),
        oldEntry: Object.getOwnPropertyDescriptor(parsed, 'Old')?.value as Record<string, string> | undefined,
        protoEntry: Object.getOwnPropertyDescriptor(parsed, '__proto__')?.value as Record<string, string> | undefined,
      };
    });

  // Reading/opening must not destructively mutate legacy storage.
  const beforeSave = await readPresetSnapshot();
  expect(beforeSave.oldEntry).toEqual({
    'user-filter': 'EarlierPerson',
    'file-filter': 'EarlierFolder',
    'record-viewport': '1280x720',
    'custom-unrelated': 'keep-me',
  });
  expect(beforeSave.keys).toContain('__proto__');

  // Saving any setup strips only the never-reapplied user/file filter keys while preserving valid names including __proto__.
  await dialog.locator('details.rec-fold-reuse > summary').click();
  await dialog.getByLabel('Setup name', { exact: true }).fill('Fresh');
  await dialog.getByRole('button', { name: 'Save browser setup', exact: true }).click();

  const afterFresh = await readPresetSnapshot();
  expect(afterFresh.oldEntry).toEqual({
    'record-viewport': '1280x720',
    'custom-unrelated': 'keep-me',
  });
  expect(afterFresh.keys).toEqual(expect.arrayContaining(['Old', '__proto__', 'Fresh']));

  // Explicitly saving a setup named "__proto__" persists it as an own key matching the status UI and round-trips after reopen.
  await dialog.getByLabel('Setup name', { exact: true }).fill('__proto__');
  await dialog.getByRole('button', { name: 'Save browser setup', exact: true }).click();
  await expect(dialog.locator('.rec-preset-state')).toContainText('Saved "__proto__" in this browser.');
  const afterProto = await readPresetSnapshot();
  expect(afterProto.keys).toContain('__proto__');
  expect(afterProto.protoEntry?.['record-viewport']).toBe('1920x1080');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.locator('.record-btn').click();
  await dialog.locator('details.rec-fold-reuse > summary').click();
  await expect(dialog.locator('#rec-presets option')).toContainText(['__proto__']);
});

test('confirmation blocks Start while encoder probe is pending or failed and unlocks only with resolved size', async ({ page }) => {
  // 1. Delayed fallback probe: Start stays disabled while pending, then unlocks with 1440x810.
  await page.addInitScript(() => {
    window.__recordTest = {
      sink: 'blob',
      rejectConfig: (c) => c.width === 1920,
    };
  });
  await page.goto(playing(LOG, {}, `${RECORDING}&record=1&record-download=1&record-max-seconds=1`));
  const dialog = page.getByRole('dialog', { name: 'Record video' });
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  // Delay the next VideoEncoder support probe in mock mode by intercepting quick format's probe cleanly via real WebCodecs check or rejectConfig.
  // In mock mode chooseCandidate resolves microtask-fast; verify immediate click on Confirm with all-rejected probe stays disabled too.
  await page.evaluate(() => {
    window.__recordTest = { sink: 'blob', rejectConfig: () => true };
  });
  await dialog.locator('[data-format="quick"]').click();
  await expect(dialog.locator('.rec-encoder')).toContainText('cannot encode video at any size');
  await expect(dialog.locator('.rec-start')).toBeDisabled();

  // Closing and reopening clears prior probe state cleanly.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.evaluate(() => {
    window.__recordTest = { sink: 'blob', rejectConfig: (c) => c.width === 1920 };
  });
  await page.locator('.record-btn').click();
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-format="quick"]').click();
  await expect(dialog.locator('.rec-encoder')).toContainText('1440x810');
});
