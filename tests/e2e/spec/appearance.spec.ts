import { expect, test } from '@playwright/test';
import { ALICE, expectAudioPlaying, markAudioElement, signInThroughUi } from './helpers';

test('Rose dark is the default and appearance persists through playback and reload', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await signInThroughUi(page, ALICE);
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-palette', 'sakura');
  await expect(root).toHaveAttribute('data-mode', 'dark');

  const cover = page.getByTestId('featured-album').locator('img');
  await expect(cover).toBeVisible();
  await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await page.getByTestId('featured-play').click();
  await expectAudioPlaying(page);
  await markAudioElement(page);
  await page.getByRole('button', { name: 'Light mode' }).click();
  await expect(root).toHaveAttribute('data-mode', 'light');
  await expect(cover).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(cover).toBeVisible();
  await page.getByTestId('nav-settings').click();
  const light = page.getByRole('radio', { name: 'Light', exact: true });
  await expect(light).toBeChecked();
  await page.getByRole('radio', { name: /^Lavender/ }).check();
  await expect(root).toHaveAttribute('data-palette', 'lavender');
  await expect(page.locator('audio')).toHaveAttribute('data-marker', 'tanzin-persistent');
  await expectAudioPlaying(page);

  await page.getByTestId('compact-player').getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Now playing' })).toBeVisible();
  await expect(page.getByTestId('player-bar')).toHaveCount(0);
  await expect(page.getByTestId('seek-lg')).toBeVisible();
  await expectAudioPlaying(page);
  await page.getByTestId('nav-settings').click();

  await page.reload();
  await expect(root).toHaveAttribute('data-palette', 'lavender');
  await expect(root).toHaveAttribute('data-mode', 'light');
  await expect(light).toBeChecked();
  const system = page.getByRole('radio', { name: 'System', exact: true });
  await system.check();
  await expect(root).toHaveAttribute('data-mode', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(root).toHaveAttribute('data-mode', 'dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#251827');
  await page.reload();
  await expect(system).toBeChecked();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveAttribute('data-mode', 'light');
});
