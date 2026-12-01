import { expect, test } from '@playwright/test';
import { ALICE, expectAudioPlaying, markAudioElement, sidebarNav, signInThroughUi } from './helpers';

test('song links reveal static lyrics and catalog context without stopping audio', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Tideglass');
  const row = page.getByTestId('track-row').filter({ has: page.getByRole('link', { name: 'Tideglass', exact: true }) });
  await row.getByRole('button', { name: 'Play Tideglass', exact: true }).click();
  await expectAudioPlaying(page);
  await markAudioElement(page);

  const playNext = row.getByRole('button', { name: 'Play Tideglass next' });
  await expect(playNext.locator('svg')).toHaveAttribute('width', '20');
  await playNext.hover();
  const tooltip = page.getByTestId('tooltip');
  await expect(tooltip).toHaveCount(0);
  await expect(tooltip).toHaveText('Play next');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);

  const dock = page.getByTestId('player-bar-desktop');
  for (const testid of ['lyrics-toggle', 'open-queue', 'mute']) {
    await expect(dock.getByTestId(testid).locator('svg')).toHaveAttribute('width', '20');
  }
  const playButton = await dock.getByTestId('play-pause').boundingBox();
  const disc = await dock.locator('.play-pause-disc').boundingBox();
  const seek = await dock.getByTestId('seek').boundingBox();
  expect(playButton?.width).toBe(44);
  expect(disc?.width).toBe(40);
  if (disc == null || seek == null) throw new Error('Player controls are missing');
  expect(seek.y - disc.y - disc.height).toBeGreaterThan(8);

  await page.getByTestId('track-row-title').filter({ hasText: /^Tideglass$/ }).click();
  await expect(page).toHaveURL(/\/tracks\/tr-/);
  const songUrl = page.url();
  await expect(page.getByTestId('track-title')).toHaveText('Tideglass');
  await expect(page.getByTestId('track-lyrics-line')).toHaveCount(8);
  await page.getByTestId('track-lyrics-expand').click();
  await expect(page.getByTestId('track-lyrics-line')).toHaveCount(10);
  await expect(page.getByTestId('track-lyrics')).toContainText('Rest comes with the undertow');
  await expect(page.getByTestId('track-lyrics').locator('button')).toHaveCount(0);
  await expect(page.getByTestId('track-artist-section')).toBeVisible();
  await expect(page.getByTestId('track-album-section')).toBeVisible();

  await page.getByTestId('main-scroll').evaluate((main) => main.scrollTo(0, main.scrollHeight));
  await expect(page.getByTestId('play-track-sticky')).toBeInViewport();
  await expectAudioPlaying(page);
  await expect(page.locator('audio')).toHaveAttribute('data-marker', 'tanzin-persistent');

  await sidebarNav(page, 'nav-library').click();
  await dock.getByTestId('dock-track-artwork').click();
  await expect(page).toHaveURL(songUrl);
  await sidebarNav(page, 'nav-home').click();
  await dock.getByTestId('dock-track-title').click();
  await expect(page).toHaveURL(songUrl);
  await page.setViewportSize({ width: 320, height: 780 });
  await page.getByTestId('compact-open-queue').click();
  await expect(page.getByRole('heading', { name: 'Now playing' })).toBeVisible();
  await page.getByTestId('queue-row-title').first().getByRole('link').click();
  await expect(page).toHaveURL(songUrl);
  await page.getByTestId('compact-track-link').click();
  await expect(page).toHaveURL(songUrl);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await expect(page.locator('audio')).toHaveAttribute('data-marker', 'tanzin-persistent');
});

test('a direct song URL handles missing lyrics and unavailable tracks', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const response = await page.request.get('/api/v1/search', { params: { q: 'North Pier' } });
  expect(response.ok()).toBe(true);
  const body: { tracks: Array<{ id: string; title: string }> } = await response.json();
  const track = body.tracks.find(({ title }) => title === 'North Pier');
  if (track == null) throw new Error('Missing North Pier fixture');
  await page.goto(`/tracks/${track.id}`);
  await expect(page.getByTestId('track-title')).toHaveText('North Pier');
  await expect(page.getByTestId('lyrics-empty')).toBeVisible();
  await expect(page.getByTestId('play-track')).toBeEnabled();
  await expect(page.getByTestId('player-bar')).toHaveCount(0);
  await page.goto('/tracks/tr-bogus');
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
});
