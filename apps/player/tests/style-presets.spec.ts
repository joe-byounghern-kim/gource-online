// SPDX-License-Identifier: GPL-3.0-or-later

// Built-in styles (#183) on the placeholder engine: the panel's picker and its states, what a style leaves alone, the
// keyboard, the remembered choice, `?preset=`, and the same styles in the record dialog.

import { expect, test, type Locator, type Page } from '@playwright/test';

import { SMALL_LOG, engineCalls, playing, setOptionCalls } from './mock-engine';

async function openViewer(page: Page, options: Record<string, string> = {}, query = 'mock=1') {
  await page.route('**/small.log', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: SMALL_LOG }));
  // A new document each time: only the fragment would change otherwise.
  await page.goto('about:blank');
  await page.goto(playing('/small.log', options, query));
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(page.locator('.seek')).toBeEnabled();
}

async function openStyles(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Settings' }).click();
  const group = page.getByRole('group', { name: 'Style' });
  await expect(group).toBeVisible();
  return group;
}

const choice = (group: Locator, name: string) => group.getByRole('radio', { name, exact: true });
/** The options in the page's link. */
const link = (page: Page) => new URLSearchParams(new URL(page.url()).hash.slice(1));
const linkOptions = (page: Page) => [...link(page).keys()].filter((key) => key.startsWith('o.'));
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('gource.style.v1'));
/** Clicks the panel's chip that hides the mouse, in its section. */
async function clickMouseChip(page: Page): Promise<void> {
  const panel = page.locator('#control-panel');
  await panel.locator('details[data-section="visibility"]').evaluate((d) => ((d as HTMLDetailsElement).open = true));
  await panel.locator('label.toggle-chip', { hasText: /^Mouse$/ }).click();
}

test('the picker sets every style option, shows Custom after a change, and Default puts Gource\'s look back', async ({ page }) => {
  await openViewer(page);
  const style = await openStyles(page);
  await expect(choice(style, 'Default')).toBeChecked();
  await expect(style.locator('.style-intent')).toHaveText('Gource\'s own look.');
  await expect(choice(style, 'Custom')).toBeHidden();

  let before = (await setOptionCalls(page)).length;
  await choice(style, 'Calm').check();
  await expect(choice(style, 'Calm')).toBeChecked();
  expect((await setOptionCalls(page)).slice(before)).toEqual([
    ['bloom-intensity', '0.3'],
    ['time-scale', '0.5'],
    ['disable-auto-rotate', 'true'],
    ['max-user-speed', '250'],
    ['hide', 'filenames,progress'],
  ]);
  await expect(style.locator('.style-intent')).toHaveText('Slow and quiet, for a background or a long watch.');
  // The controls, the speed menu, the seek bar (Gource's progress bar), the link and the stored choice follow.
  await expect(page.locator('[data-option="bloom-intensity"]')).toHaveValue('0.3');
  await expect(page.locator('[data-hide="filenames"]')).toBeChecked();
  await expect(page.locator('select.speed')).toHaveValue('slow');
  await expect(page.locator('.seek-wrap')).toHaveClass(/is-concealed/);
  // No style hides the mouse pointer.
  await expect(page.locator('[data-hide="mouse"]')).not.toBeChecked();
  await expect(page.locator('.gource-canvas')).not.toHaveClass(/hide-cursor/);
  await expect.poll(() => link(page).get('o.time-scale')).toBe('0.5');
  expect(link(page).get('o.hide')).toBe('filenames,progress');
  expect(await stored(page)).toBe('calm');

  // Any option a style sets, changed: Custom, a state and not a choice.
  await page.locator('[data-option="bloom-intensity"]').fill('1');
  await expect(choice(style, 'Custom')).toBeChecked();
  await expect(choice(style, 'Custom')).toBeDisabled();
  await expect(style.locator('.style-intent')).toHaveText('Your own settings.');
  expect(await stored(page)).toBe('calm');

  // Another style sets its own values and puts back the defaults of the rest.
  before = (await setOptionCalls(page)).length;
  await choice(style, 'Clear').check();
  await expect(choice(style, 'Clear')).toBeChecked();
  await expect(choice(style, 'Custom')).toBeHidden();
  expect((await setOptionCalls(page)).slice(before)).toEqual([
    ['bloom-intensity', '0.4'],
    ['time-scale', '1'],
    ['max-user-speed', '500'],
    ['hide', ''],
    ['key', 'true'],
    ['font-scale', '1.2'],
    ['dir-name-depth', '2'],
    ['highlight-dirs', 'true'],
  ]);
  await expect(page.locator('[data-option="font-scale"]')).toHaveValue('1.2');
  await expect(page.locator('[data-option="key"]')).toBeChecked();
  await expect(page.locator('.seek-wrap')).not.toHaveClass(/is-concealed/);

  before = (await setOptionCalls(page)).length;
  await choice(style, 'Default').check();
  await expect(choice(style, 'Default')).toBeChecked();
  expect((await setOptionCalls(page)).slice(before)).toEqual([
    ['bloom-intensity', '0.75'],
    ['disable-auto-rotate', 'false'],
    ['key', 'false'],
    // Gource's automatic font scale, which only an empty value brings back.
    ['font-scale', ''],
    ['dir-name-depth', '0'],
    ['highlight-dirs', 'false'],
  ]);
  await expect(page.locator('[data-option="font-scale"]')).toHaveValue('1');
  await expect.poll(() => linkOptions(page)).toEqual([]);
  expect(await stored(page)).toBe('default');
});

test('a style leaves the title, filters, the colour seed, pull requests, AI styling and hidden bloom and avatars alone, and never re-simulates', async ({ page }) => {
  // Hidden bloom (the flashing note's advice) and custom avatars (viewer#182) are the viewer's.
  const own = { title: 'Gource history', 'file-filter': 'vendor/', 'hash-seed': '7', 'pull-request-mode': 'full', 'ai-style': 'hat', hide: 'bloom,pull-requests,decorations,avatars' };
  await openViewer(page, own);
  const style = await openStyles(page);
  await expect(choice(style, 'Default')).toBeChecked();

  const restarts = (await engineCalls(page, 'restart')).length;
  const before = (await setOptionCalls(page)).length;
  await choice(style, 'Abstract').check();
  await expect(choice(style, 'Abstract')).toBeChecked();
  expect((await setOptionCalls(page)).slice(before)).toEqual([
    ['background-colour', '000000'],
    ['bloom-intensity', '1.5'],
    ['elasticity', '0.5'],
    ['hide', 'date,usernames,filenames,dirnames,progress,bloom,pull-requests,decorations,avatars'],
  ]);
  expect((await engineCalls(page, 'restart')).length).toBe(restarts);
  await expect(page.locator('[data-hide="bloom"]')).toBeChecked();
  await expect(page.locator('[data-hide="avatars"]')).toBeChecked();
  await expect(page.locator('[data-hide="mouse"]')).not.toBeChecked();
  await expect(page.locator('.gource-canvas')).not.toHaveClass(/hide-cursor/);
  // Abstract's bloom is strong: the flashing note shows with it.
  await expect(style.locator('.style-flash')).toBeVisible();
  await expect(style.locator('.style-flash')).toContainText('beams and bloom can flash');
  await expect.poll(() => link(page).get('o.bloom-intensity')).toBe('1.5');
  for (const [name, value] of Object.entries(own)) {
    if (name !== 'hide') expect(link(page).get(`o.${name}`), name).toBe(value);
  }
  await expect(page.locator('#opt-show-decorations')).not.toBeChecked();

  await choice(style, 'Default').check();
  await expect(style.locator('.style-flash')).toBeHidden();
  await expect.poll(() => link(page).get('o.hide')).toBe('bloom,pull-requests,decorations,avatars');
  expect(link(page).get('o.bloom-intensity')).toBeNull();
});

test('the mouse is the viewer\'s: no style hides it, and one the viewer hid stays hidden whatever the style', async ({ page }) => {
  // A link that hides only the mouse sets no style: the remembered style joins it.
  await openViewer(page);
  await choice(await openStyles(page), 'Calm').check();
  await openViewer(page, { hide: 'mouse' });
  expect(await setOptionCalls(page)).toEqual(expect.arrayContaining([
    ['time-scale', '0.5'],
    ['hide', 'filenames,progress,mouse'],
  ]));
  const style = await openStyles(page);
  await expect(choice(style, 'Calm')).toBeChecked();
  await expect(page.locator('.gource-canvas')).toHaveClass(/hide-cursor/);

  // Every choice keeps it hidden, and still shows as itself.
  for (const name of ['Clear', 'Abstract', 'Default']) {
    await choice(style, name).check();
    await expect(choice(style, name)).toBeChecked();
    await expect(page.locator('[data-hide="mouse"]')).toBeChecked();
    await expect(page.locator('.gource-canvas')).toHaveClass(/hide-cursor/);
  }
  await expect.poll(() => link(page).get('o.hide')).toBe('mouse');

  // Shown again by the viewer, the mouse is no change of style.
  await clickMouseChip(page);
  await expect(page.locator('.gource-canvas')).not.toHaveClass(/hide-cursor/);
  await expect(choice(style, 'Default')).toBeChecked();
  await choice(style, 'Abstract').check();
  await expect(page.locator('.gource-canvas')).not.toHaveClass(/hide-cursor/);
  await expect(page.locator('[data-hide="mouse"]')).not.toBeChecked();
});

test('a link made while Calm hid the mouse opens in Calm with the mouse still hidden', async ({ page }) => {
  await openViewer(page, { 'time-scale': '0.5', 'bloom-intensity': '0.3', 'disable-auto-rotate': 'true', 'max-user-speed': '250', hide: 'filenames,progress,mouse' });
  const style = await openStyles(page);
  await expect(choice(style, 'Calm')).toBeChecked();
  await expect(page.locator('[data-hide="mouse"]')).toBeChecked();
  await expect(page.locator('.gource-canvas')).toHaveClass(/hide-cursor/);
  // The viewer shows the mouse with its own chip, and the view stays Calm.
  await clickMouseChip(page);
  await expect(page.locator('.gource-canvas')).not.toHaveClass(/hide-cursor/);
  await expect(choice(style, 'Calm')).toBeChecked();
  await expect.poll(() => link(page).get('o.hide')).toBe('filenames,progress');
});

test('the picker is a labelled group of radios that the keyboard chooses from', async ({ page }) => {
  await openViewer(page);
  const style = await openStyles(page);
  await expect(style).toHaveAccessibleDescription('Gource\'s own look.');
  // From the panel's close button, Tab reaches the chosen style; the arrow keys choose.
  await page.getByRole('button', { name: 'Close settings' }).focus();
  await page.keyboard.press('Tab');
  await expect(choice(style, 'Default')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(choice(style, 'Calm')).toBeChecked();
  await expect(choice(style, 'Calm')).toBeFocused();
  await expect(page.locator('select.speed')).toHaveValue('slow');
  await page.keyboard.press('ArrowRight');
  await expect(choice(style, 'Clear')).toBeChecked();
  await page.keyboard.press('ArrowRight');
  await expect(choice(style, 'Abstract')).toBeChecked();
  await expect(style).toHaveAccessibleDescription('Shape and motion only, no text.');
  // Custom is never chosen: the arrows go round the four choices.
  await page.keyboard.press('ArrowRight');
  await expect(choice(style, 'Default')).toBeChecked();
  expect(await stored(page)).toBe('default');
});

test('a style the engine refuses part-way puts back exactly what was there', async ({ page }) => {
  // An explicit font scale of 1, not Gource's automatic one: it must come back as 1.
  await openViewer(page, { 'font-scale': '1' });
  const style = await openStyles(page);
  await expect(choice(style, 'Default')).toBeChecked();
  const href = page.url();
  await page.evaluate(() => {
    const app = window.__gource!.app;
    const set = app.set_option.bind(app);
    app.set_option = (name: string, value: string) => {
      if (name === 'highlight-dirs') throw new Error('refused for the test');
      return set(name, value);
    };
  });
  const before = (await setOptionCalls(page)).length;
  // A click, not check(): the refused choice does not stay chosen.
  await choice(style, 'Clear').click();
  await expect(style.locator('.control-error')).toHaveText('refused for the test');
  await expect(choice(style, 'Default')).toBeChecked();
  expect((await setOptionCalls(page)).slice(before)).toEqual([
    ['bloom-intensity', '0.4'],
    ['disable-auto-rotate', 'true'],
    ['key', 'true'],
    ['font-scale', '1.2'],
    ['dir-name-depth', '2'],
    // highlight-dirs refused: the others go back, last first.
    ['dir-name-depth', '0'],
    ['font-scale', '1'],
    ['key', 'false'],
    ['disable-auto-rotate', 'false'],
    ['bloom-intensity', '0.75'],
  ]);
  await expect(page.locator('[data-option="font-scale"]')).toHaveValue('1');
  await expect(page.locator('[data-option="key"]')).not.toBeChecked();
  await expect(page.locator('select.speed')).toHaveValue('normal');
  expect(page.url()).toBe(href);
  expect(await stored(page)).toBeNull();
});

test('the remembered style opens a log that sets no style; a link with a style of its own shows that one', async ({ page }) => {
  await openViewer(page);
  await choice(await openStyles(page), 'Abstract').check();
  expect(await stored(page)).toBe('abstract');

  // Applied with the link's options, before the log starts, and the link holds it from then on.
  await openViewer(page, { title: 'Next' });
  expect(await setOptionCalls(page)).toEqual(expect.arrayContaining([
    ['bloom-intensity', '1.5'],
    ['background-colour', '000000'],
    ['hide', 'date,usernames,filenames,dirnames,progress'],
    ['title', 'Next'],
  ]));
  const methods = (await engineCalls(page)).map((c) => c.method);
  expect(methods.lastIndexOf('set_option')).toBeLessThan(methods.indexOf('begin_log'));
  await expect(choice(await openStyles(page), 'Abstract')).toBeChecked();
  await expect.poll(() => link(page).get('o.bloom-intensity')).toBe('1.5');

  // A link that hides only what a style leaves alone (custom avatars) sets no style: it gets the remembered one too.
  await openViewer(page, { hide: 'avatars' });
  expect(await setOptionCalls(page)).toEqual(expect.arrayContaining([
    ['bloom-intensity', '1.5'],
    ['hide', 'date,usernames,filenames,dirnames,progress,avatars'],
  ]));
  await expect(choice(await openStyles(page), 'Abstract')).toBeChecked();

  // A link that sets a style option shows the view it was made with; a speed is one, though no part of the look.
  await openViewer(page, { 'seconds-per-day': '1' });
  expect((await setOptionCalls(page)).map(([name]) => name)).not.toContain('bloom-intensity');
  await expect(choice(await openStyles(page), 'Default')).toBeChecked();
  await openViewer(page, { 'user-scale': '2' });
  expect((await setOptionCalls(page)).map(([name]) => name)).not.toContain('bloom-intensity');
  await expect(choice(await openStyles(page), 'Custom')).toBeChecked();
  expect(await stored(page)).toBe('abstract');
});

test('?preset= opens a link in that style, whose link then holds the options; an unknown name is ignored', async ({ page }) => {
  await openViewer(page, {}, 'mock=1&preset=clear');
  expect(await setOptionCalls(page)).toEqual(expect.arrayContaining([
    ['key', 'true'],
    ['font-scale', '1.2'],
    ['dir-name-depth', '2'],
    ['highlight-dirs', 'true'],
  ]));
  await expect(choice(await openStyles(page), 'Clear')).toBeChecked();
  // The link drops the parameter for the options themselves, so the view survives a reload and later changes.
  await expect.poll(() => new URL(page.url()).search).toBe('?mock=1');
  expect(link(page).get('o.font-scale')).toBe('1.2');
  // A link's style is not the viewer's choice.
  expect(await stored(page)).toBeNull();
  await page.reload();
  await expect(page.locator('[data-screen="viewer"]')).toBeVisible();
  await expect(choice(await openStyles(page), 'Clear')).toBeChecked();

  // The link's hidden avatars join the style's own hidden elements.
  await openViewer(page, { hide: 'avatars' }, 'mock=1&preset=calm');
  expect(await setOptionCalls(page)).toEqual(expect.arrayContaining([
    ['time-scale', '0.5'],
    ['hide', 'filenames,progress,avatars'],
  ]));
  await expect(choice(await openStyles(page), 'Calm')).toBeChecked();

  await openViewer(page, {}, 'mock=1&preset=loud');
  await expect(choice(await openStyles(page), 'Default')).toBeChecked();
  expect((await setOptionCalls(page)).map(([name]) => name)).not.toContain('time-scale');
});

test('the record dialog offers the built-in styles beside the saved presets', async ({ page }) => {
  await page.goto(playing('/samples/ai-coauthors.log', {}, 'mock=1&mock-record=1'));
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 });
  await page.locator('.record-btn').click();
  const dialog = page.locator('.rec-dialog');
  const presets = dialog.locator('#rec-presets');
  await expect(presets.locator('optgroup[label="Built-in styles"] option')).toHaveText(['Default', 'Calm', 'Clear', 'Abstract']);
  await expect(presets.locator('optgroup[label="Saved presets"]')).toHaveCount(0);
  const del = dialog.locator('.rec-presets').getByRole('button', { name: 'Delete' });
  const shown = (label: string) => dialog.getByLabel(label, { exact: true });

  await presets.selectOption({ label: 'Abstract' });
  await expect(presets.locator('option:checked')).toHaveText('Abstract');
  for (const label of ['Date', 'User names', 'File names', 'Directory names']) await expect(shown(label)).not.toBeChecked();
  await expect(shown('Bloom')).toBeChecked();
  // The flashing note stays with Abstract's strong bloom.
  await expect(dialog).toContainText('The video can contain flashing (beams and bloom)');
  await expect(del).toBeDisabled();

  await presets.selectOption({ label: 'Calm' });
  await expect(dialog.locator('#rec-in-timeScale')).toHaveValue('0.5');
  await expect(shown('Date')).toBeChecked();
  await expect(shown('File names')).not.toBeChecked();

  // A preset saved after a style keeps the style's other options, and gives them back.
  await dialog.getByLabel('Preset name').fill('quiet');
  await dialog.getByRole('button', { name: 'Save preset' }).click();
  const saved = async () => JSON.parse((await page.evaluate(() => localStorage.getItem('gource.record.presets'))) ?? '{}') as Record<string, Record<string, string>>;
  expect((await saved())['quiet']).toMatchObject({
    'time-scale': '0.5',
    'bloom-intensity': '0.3',
    'max-user-speed': '250',
    'disable-auto-rotate': 'true',
    'background-colour': '1A1A1A',
    'font-scale': '',
  });
  await expect(presets.locator('optgroup[label="Saved presets"] option')).toHaveText(['quiet']);

  await presets.selectOption({ label: 'Default' });
  await expect(dialog.locator('#rec-in-timeScale')).toHaveValue('1');
  await presets.selectOption('quiet');
  await expect(dialog.locator('#rec-in-timeScale')).toHaveValue('0.5');
  await expect(del).toBeEnabled();
  await dialog.getByLabel('Preset name').fill('copy');
  await dialog.getByRole('button', { name: 'Save preset' }).click();
  expect((await saved())['copy']).toEqual((await saved())['quiet']);
});

test('record dialog: a style keeps what the viewer hid; a saved preset replaces a style; Current view gives the live look back', async ({ page }) => {
  await page.goto(playing('/samples/ai-coauthors.log', { hide: 'bloom,avatars' }, 'mock=1&mock-record=1'));
  await expect(page.locator('.record-btn')).toHaveAttribute('aria-disabled', 'false', { timeout: 15_000 });
  await page.locator('.record-btn').click();
  const dialog = page.locator('.rec-dialog');
  const presets = dialog.locator('#rec-presets');
  const shown = (label: string) => dialog.getByLabel(label, { exact: true });
  const saved = async () => JSON.parse((await page.evaluate(() => localStorage.getItem('gource.record.presets'))) ?? '{}') as Record<string, Record<string, string>>;
  const save = async (name: string) => {
    await dialog.getByLabel('Preset name').fill(name);
    await dialog.getByRole('button', { name: 'Save preset' }).click();
    await expect(dialog.locator('.rec-preset-state')).toHaveText(`Saved "${name}".`);
    return (await saved())[name]!;
  };
  const hidden = (values: Record<string, string>) => values['hide']!.split(',').filter((e) => e !== '');

  // The form starts from the live view.
  await expect(presets.locator('option:checked')).toHaveText('Current view');
  const start = await save('start');
  expect(hidden(start)).toEqual(['bloom', 'avatars']);

  // Abstract hides its elements and keeps the viewer's hidden bloom and custom avatars.
  await presets.selectOption({ label: 'Abstract' });
  for (const label of ['Date', 'User names', 'File names', 'Directory names', 'Bloom']) await expect(shown(label)).not.toBeChecked();
  if (await shown('Custom avatars').count()) await expect(shown('Custom avatars')).not.toBeChecked();
  const abstract = await save('abstract');
  expect(hidden(abstract)).toEqual(expect.arrayContaining(['date', 'usernames', 'filenames', 'dirnames', 'bloom', 'avatars']));
  expect(abstract).toMatchObject({ 'background-colour': '000000', 'bloom-intensity': '1.5', elasticity: '0.5' });

  // A preset saved without a style, chosen after one, has none of the style's options.
  await presets.selectOption('start');
  expect(await save('start-again')).toEqual(start);

  // Current view: the live view's look again, after a style.
  await presets.selectOption({ label: 'Calm' });
  await expect(dialog.locator('#rec-in-timeScale')).toHaveValue('0.5');
  await presets.selectOption({ label: 'Current view' });
  await expect(dialog.locator('#rec-in-timeScale')).toHaveValue('1');
  expect(await save('back')).toEqual(start);

  // A saved preset brings back its look, never the options of a run it may hold.
  await page.evaluate((values) => {
    const stored = JSON.parse(localStorage.getItem('gource.record.presets') ?? '{}');
    stored['run'] = { ...values, 'bloom-intensity': '2', 'stop-position': '0.5', 'file-filter': 'vendor/' };
    localStorage.setItem('gource.record.presets', JSON.stringify(stored));
  }, start);
  await presets.selectOption({ label: 'Clear' });
  await presets.selectOption('run');
  const run = await save('run-check');
  expect(run['bloom-intensity']).toBe('2');
  expect(run).not.toHaveProperty('stop-position');
  expect(run).not.toHaveProperty('file-filter');
  // Clear's own options are gone with it.
  expect(run).not.toHaveProperty('font-scale');
  expect(run['key']).toBe('false');
});
