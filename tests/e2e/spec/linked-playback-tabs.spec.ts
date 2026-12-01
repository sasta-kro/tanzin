import { expect, test, type Page } from '@playwright/test';
import { ALICE, audioFacts, expectAudioPlaying, sidebarNav, signInThroughUi } from './helpers';

async function playFixtureAlbum(page: Page): Promise<void> {
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Tideglass');
  await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
  await page.getByTestId('play-album').click();
  await expectAudioPlaying(page);
}

test('a second idle tab asks before joining, then transfers active playback on Play', async ({ page, context }) => {
  await signInThroughUi(page, ALICE);
  const follower = await context.newPage();
  await follower.goto('/');
  const dialog = follower.getByTestId('tab-playback-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: /Tanzin is open in another tab/ })).toBeVisible();
  expect((await audioFacts(follower)).paused).toBe(true);
  await dialog.getByRole('button', { name: 'Use same player' }).click();
  await expect(dialog).toHaveCount(0);

  await playFixtureAlbum(page);
  const observer = await context.newPage();
  await observer.goto('/');
  const activeDialog = observer.getByTestId('tab-playback-dialog');
  await expect(activeDialog.getByTestId('tab-playback-peer-state')).toContainText(/playing/i);
  await activeDialog.getByRole('button', { name: 'Use same player' }).click();
  expect((await audioFacts(observer)).paused).toBe(true);
  await expect(observer.getByTestId('remote-audio-note')).toBeVisible();

  const beforeSeek = (await audioFacts(page)).currentTime;
  const seek = follower.getByTestId('seek');
  for (let step = 0; step < 8; step += 1) await seek.press('ArrowRight');
  await expect.poll(async () => (await audioFacts(page)).currentTime).toBeGreaterThan(beforeSeek + 4);
  const previousTrack = (await audioFacts(page)).src;
  await follower.getByTestId('next').click();
  await expect.poll(async () => (await audioFacts(page)).src).not.toBe(previousTrack);
  await expectAudioPlaying(page);
  expect((await audioFacts(follower)).paused).toBe(true);
  expect((await audioFacts(observer)).paused).toBe(true);

  const original = await audioFacts(page);
  expect(original.src).toContain('/api/v1/media/tracks/');
  expect((await audioFacts(follower)).paused).toBe(true);
  await expect(follower.getByTestId('remote-audio-note')).toBeVisible();
  const transfer = follower.getByTestId('play-pause');
  await expect(transfer).toHaveAccessibleName('Play in this tab');
  await transfer.click();
  await expectAudioPlaying(follower);
  await expect.poll(async () => (await audioFacts(page)).paused).toBe(true);
  expect((await audioFacts(observer)).paused).toBe(true);
  await expect(transfer).toHaveAccessibleName('Pause');
  const moved = await audioFacts(follower);
  expect(moved.src).toBe(original.src);
  expect(moved.currentTime).toBeGreaterThanOrEqual(original.currentTime - 0.25);

  await page.close();
  await expectAudioPlaying(follower);
  await transfer.click();
  await expect.poll(async () => (await audioFacts(follower)).paused).toBe(true);
});

test('a new tab can play separately while a third tab joins the paused shared player', async ({ page, context }) => {
  await signInThroughUi(page, ALICE);
  await playFixtureAlbum(page);
  await page.getByTestId('play-pause').click();
  await expect.poll(async () => (await audioFacts(page)).paused).toBe(true);

  const separate = await context.newPage();
  await separate.goto('/');
  const separateDialog = separate.getByTestId('tab-playback-dialog');
  await expect(separateDialog.getByTestId('tab-playback-peer-track')).toBeVisible();
  await expect(separateDialog.getByTestId('tab-playback-peer-state')).toContainText(/paused/i);
  await separateDialog.getByRole('button', { name: 'Play separately' }).click();
  expect((await audioFacts(separate)).paused).toBe(true);
  await playFixtureAlbum(separate);
  expect((await audioFacts(page)).paused).toBe(true);

  const joined = await context.newPage();
  await joined.goto('/');
  const joinDialog = joined.getByTestId('tab-playback-dialog');
  await expect(joinDialog.getByTestId('tab-playback-peer-state')).toContainText(/paused/i);
  await joinDialog.getByRole('button', { name: 'Use same player' }).click();
  expect((await audioFacts(joined)).paused).toBe(true);
  await expect(joined.getByTestId('remote-audio-note')).toHaveCount(0);
  await joined.getByTestId('play-pause').click();
  await expectAudioPlaying(joined);
  await expectAudioPlaying(separate);
  expect((await audioFacts(page)).paused).toBe(true);

  await joined.close();
  await page.getByTestId('play-pause').click();
  await expectAudioPlaying(page);
  await expectAudioPlaying(separate);
});
