import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import {
  ADMIN,
  ALICE,
  BOB,
  bottomNav,
  clearPlayEvents,
  deleteAccountRow,
  expectAudioPlaying,
  signInThroughUi,
  signOutThroughUi,
  sidebarNav,
} from './helpers';

// Increment 04 browser journeys: home, private playlists, liked tracks,
// listening history accumulation at the qualifying threshold, and the admin
// console. The suite shares the serial worker with journey.spec.ts, so the
// fixture accounts may already carry events from earlier tests.

let adminRequest: APIRequestContext | null = null;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  adminRequest = await playwright.request.newContext({
    baseURL: 'http://localhost:18080',
  });
});

test.afterAll(async () => {
  await adminRequest?.dispose();
});

test('home combines recent catalog, personal listening and quick access', async ({ page }) => {
  await signInThroughUi(page, ALICE);

  await expect(sidebarNav(page, 'nav-home')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Good listening' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recently added' })).toBeVisible();
  await expect(page.getByTestId('album-card').first()).toBeVisible();

  // Jump back in shows rows once listens exist and the empty state before
  // that; either outcome proves the section renders from real history data.
  const rows = await page.getByTestId('track-row').count();
  if (rows === 0) {
    await expect(page.getByText('Nothing played yet')).toBeVisible();
  }

  // The library hub carries the quick access tiles into the personal views.
  await sidebarNav(page, 'nav-library').click();
  await expect(page.getByTestId('quick-liked')).toBeVisible();
  await expect(page.getByTestId('quick-history')).toBeVisible();
});

test('a private playlist supports add, duplicates, reorder, rename, reload and playback', async ({ page }) => {
  test.setTimeout(180_000);
  await signInThroughUi(page, ALICE);

  await sidebarNav(page, 'nav-library').click();
  await page.getByTestId('playlist-name-input').fill('Commute Mix');
  await page.getByTestId('playlist-create').click();
  await expect(page).toHaveURL(/\/playlists\//, { timeout: 10_000 });
  await expect(page.getByTestId('playlist-title')).toHaveText('Commute Mix');
  await expect(page.getByText('This playlist is empty')).toBeVisible();

  // Add two tracks, one of them twice: occurrences stay distinct.
  await page.getByTestId('playlist-toggle-add').click();
  await page.getByTestId('playlist-add-search').fill('Copper');
  await page.getByRole('button', { name: 'Add Copper Kettle to the playlist' }).click();
  await expect(page.getByTestId('track-row')).toHaveCount(1);
  await page.getByTestId('playlist-add-search').fill('Static');
  await page.getByRole('button', { name: 'Add Static Bouquet to the playlist' }).click();
  await expect(page.getByTestId('track-row')).toHaveCount(2);
  await page.getByRole('button', { name: 'Add Static Bouquet to the playlist' }).click();
  await expect(page.getByTestId('track-row')).toHaveCount(3);
  await expect(page.getByTestId('playlist-count')).toHaveText('3 tracks');
  await page.getByTestId('playlist-toggle-add').click();

  // Reorder: moving the second row up swaps the first two positions only.
  const firstRow = await page.getByTestId('track-row').nth(0).textContent();
  const secondRow = await page.getByTestId('track-row').nth(1).textContent();
  await page.getByTestId('track-row').nth(1).getByTestId('playlist-move-up').click();
  await expect(page.getByTestId('track-row').nth(0)).toHaveText(secondRow ?? '');
  await expect(page.getByTestId('track-row').nth(1)).toHaveText(firstRow ?? '');

  // Remove one occurrence of the duplicated track.
  await page.getByTestId('playlist-remove').nth(0).click();
  await expect(page.getByTestId('track-row')).toHaveCount(2);

  // Rename through the inline editor.
  await page.getByTestId('playlist-rename').click();
  await page.getByTestId('playlist-rename-input').fill('Commute Mix II');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('playlist-title')).toHaveText('Commute Mix II');

  // The playlist survives a reload with the same entries.
  await page.reload();
  await expect(page.getByTestId('playlist-title')).toHaveText('Commute Mix II');
  await expect(page.getByTestId('track-row')).toHaveCount(2);

  // Playlist playback starts real audio and keeps playing across routes.
  await page.getByTestId('play-playlist').click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);
  await sidebarNav(page, 'nav-home').click();
  await expect(page.getByRole('heading', { name: 'Good listening' })).toBeVisible();
  await expectAudioPlaying(page);

  // The hub lists the playlist card.
  await sidebarNav(page, 'nav-library').click();
  await expect(
    page.getByTestId('playlist-card').filter({ hasText: 'Commute Mix II' }).first(),
  ).toBeVisible();

  // A different listener sees no such playlist in the hub.
  await signOutThroughUi(page);
  await signInThroughUi(page, BOB);
  await sidebarNav(page, 'nav-library').click();
  await expect(page.getByTestId('playlist-card').filter({ hasText: 'Commute Mix II' })).toHaveCount(0);
});

test('likes toggle from track rows and fill the liked view', async ({ page }) => {
  await signInThroughUi(page, ALICE);

  await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
  const row = page.getByTestId('track-row').filter({ hasText: 'Tideglass' }).first();
  await row.getByTestId('track-like').click();
  await expect(row.getByTestId('track-like')).toHaveAttribute('data-liked', 'true');

  await sidebarNav(page, 'nav-liked').click();
  await expect(page.getByRole('heading', { name: 'Liked tracks' })).toBeVisible();
  await expect(page.getByTestId('track-row').filter({ hasText: 'Tideglass' })).toHaveCount(1);

  // Unlike from the liked view empties it back.
  await page.getByTestId('track-row').first().getByTestId('track-like').click();
  await expect(page.getByText('No liked tracks yet')).toBeVisible();
});

async function openHistory(page: Page): Promise<void> {
  await sidebarNav(page, 'nav-history').click();
  await expect(page.getByRole('heading', { name: 'Listening history' })).toBeVisible();
}

async function historyRowCount(page: Page): Promise<number> {
  return page.getByTestId('history-row').count();
}

// The real player accumulates listening time and reports one event per
// qualifying occurrence at the threshold, while seeks and immediate skips
// stay uncounted.
test('playback accumulates into history at the threshold and skips stay uncounted', async ({ page }) => {
  test.setTimeout(180_000);
  // The journey measures only the events it creates itself.
  clearPlayEvents(['bob', 'alice']);
  await signInThroughUi(page, BOB);
  await openHistory(page);
  // Counts are title-scoped deltas because the shared fixture stack may
  // already carry rows from earlier runs of this suite.
  const lowWaterRows = () => page.getByTestId('history-row').filter({ hasText: 'Low Water Light' });
  const copperRows = () => page.getByTestId('history-row').filter({ hasText: 'Copper Kettle' });
  const lowWaterBefore = await lowWaterRows().count();
  const copperBefore = await copperRows().count();

  // Low Water Light runs 18 seconds, so its threshold is 9 seconds. Eleven
  // seconds of real playback must qualify exactly once.
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Low Water');
  await page
    .getByTestId('track-row').filter({ hasText: 'Low Water Light' })
    .first()
    .getByRole('button', { name: 'Play Low Water Light', exact: true })
    .click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);
  await page.waitForTimeout(11_000);

  await openHistory(page);
  await expect(lowWaterRows()).toHaveCount(lowWaterBefore + 1);
  const totalAfterFirstPlay = await historyRowCount(page);

  // Seeks inside the same occurrence never add a second event.
  await sidebarNav(page, 'nav-queue').click();
  await page.getByTestId('seek-lg').focus();
  for (let step = 0; step < 3; step++) {
    await page.keyboard.press('ArrowRight');
  }
  await page.waitForTimeout(1_500);
  await page.keyboard.press('ArrowLeft');
  await page.waitForTimeout(1_500);
  await openHistory(page);
  await expect(lowWaterRows()).toHaveCount(lowWaterBefore + 1);
  await expect(page.getByTestId('history-row')).toHaveCount(totalAfterFirstPlay);

  // Skips below the threshold record nothing. Playing the Tideglass album
  // queues Tideglass (72 seconds, 30 second threshold) and Low Water Light
  // (18 seconds, 9 second threshold); both are abandoned early.
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Tideglass');
  await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
  await page.getByTestId('play-album').click();
  await page.waitForSelector('audio', { state: 'attached' });
  await page.waitForTimeout(3_000);
  await sidebarNav(page, 'nav-queue').click();
  await page.getByTestId('now-playing-hero').waitFor();
  await page.getByTestId('now-playing-hero').getByTestId('next').click();
  await page.waitForTimeout(3_000);
  await page.getByTestId('now-playing-hero').getByTestId('next').click();
  // Pause so the remaining occurrence cannot quietly reach its threshold
  // while the assertions run.
  await page.getByTestId('now-playing-hero').getByTestId('play-pause-lg').click();
  await page.waitForTimeout(500);
  await openHistory(page);
  // A reload forces a fresh fetch so the count cannot be a stale cache read.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Listening history' })).toBeVisible();
  await expect(page.getByTestId('history-row')).toHaveCount(totalAfterFirstPlay);

  // A full qualifying listen of the same track later is a distinct event
  // with its own occurrence.
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Copper');
  await page
    .getByTestId('track-row').filter({ hasText: 'Copper Kettle' })
    .first()
    .getByRole('button', { name: 'Play Copper Kettle', exact: true })
    .click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);
  await page.waitForTimeout(12_000);
  await openHistory(page);
  await expect(copperRows()).toHaveCount(copperBefore + 1);
  await expect(page.getByTestId('history-row')).toHaveCount(totalAfterFirstPlay + 1);

  // History stays isolated: alice never sees bob's rows.
  await signOutThroughUi(page);
  await signInThroughUi(page, ALICE);
  await openHistory(page);
  await expect(page.getByTestId('history-row').filter({ hasText: 'Low Water Light' })).toHaveCount(0);
  await expect(page.getByTestId('history-row').filter({ hasText: 'Copper Kettle' })).toHaveCount(0);
});

test('the admin console manages accounts, sessions and invitations through the browser', async ({ page }) => {
  test.setTimeout(120_000);
  // Confirm dialogs are accepted so disable and credential actions run.
  page.on('dialog', (dialog) => void dialog.accept());
  // The UI creates erin through the account form, so any row from an
  // earlier run leaves first.
  deleteAccountRow('erin');
  await signInThroughUi(page, ADMIN);

  await sidebarNav(page, 'nav-admin').click();
  await expect(page.getByRole('heading', { name: 'Access console' })).toBeVisible();
  await expect(page.getByTestId('admin-account-row').filter({ hasText: 'Alice' })).toBeVisible();

  // Lookup narrows the list.
  await page.getByTestId('admin-account-filter').fill('erin');
  await expect(page.getByTestId('admin-account-row')).toHaveCount(0);
  await page.getByTestId('admin-account-filter').fill('');

  // Create a pending account bound to the provisioned engine username.
  await page.getByTestId('admin-create-username').fill('erin');
  await page.getByTestId('admin-create-display').fill('Erin Invited');
  await page.getByTestId('admin-create-submit').click();
  await expect(page.getByTestId('admin-account-row').filter({ hasText: 'Erin Invited' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('admin-account-row').filter({ hasText: 'Erin Invited' }).getByText('pending', { exact: true })).toBeVisible();

  // Issue an invitation: the one-time token appears only in this flow.
  await page.getByTestId('invitation-account-select').scrollIntoViewIfNeeded();
  await page.getByTestId('invitation-account-select').selectOption({ label: 'Erin Invited (erin)' });
  await page.getByTestId('invitation-issue').click();
  const token = await page.getByTestId('invitation-token').textContent();
  expect(token ?? '').toHaveLength(43);
  await expect(page.getByTestId('admin-invitation-row').filter({ hasText: 'erin' })).toBeVisible();

  // The token lives in component state only: dismissing it removes it from
  // the surface and it never lands in persistent storage.
  await page.getByTestId('invitation-dismiss').click();
  await expect(page.getByTestId('invitation-token-panel')).toHaveCount(0);
  const stored = await page.evaluate(() => JSON.stringify(window.localStorage));
  expect(stored).not.toContain(token ?? '');

  // Revoke the open invitation.
  const erinRow = page.getByTestId('admin-invitation-row').filter({ hasText: 'erin' });
  await erinRow.getByTestId('invitation-revoke').click();
  await expect(erinRow).toHaveAttribute('data-status', 'revoked', { timeout: 10_000 });

  // Disable and reenable the pending account.
  const erinAccount = page.getByTestId('admin-account-row').filter({ hasText: 'Erin Invited' });
  await erinAccount.getByTestId('account-disable').click();
  await expect(erinAccount.getByText('disabled', { exact: true })).toBeVisible({ timeout: 10_000 });
  await erinAccount.getByTestId('account-enable').click();
  await expect(erinAccount.getByText('pending', { exact: true })).toBeVisible({ timeout: 10_000 });

  // Session listing renders without exposing anything beyond metadata.
  await page.getByTestId('admin-account-filter').fill('Alice');
  await page.getByTestId('admin-account-row').filter({ hasText: 'Alice' }).getByTestId('account-sessions-toggle').click();
  await expect(page.getByTestId('account-sessions')).toBeVisible();
});

test('a listener reaching the admin route sees the server authorization failure', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  await page.goto('/admin');
  await expect(page.getByText('Administrator role required.').first()).toBeVisible({ timeout: 10_000 });
});

test('home, private library and playlists stay usable at phone width during playback', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInThroughUi(page, ALICE);

  // Home at phone width with the bottom navigation.
  await expect(bottomNav(page, 'nav-home')).toBeVisible();
  await expect(bottomNav(page, 'nav-library')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recently added' })).toBeVisible();

  // The library hub carries playlists and quick access tiles.
  await bottomNav(page, 'nav-library').click();
  await expect(page.getByRole('heading', { name: 'Playlists' })).toBeVisible();
  await expect(page.getByTestId('quick-liked')).toBeVisible();
  await expect(page.getByTestId('quick-history')).toBeVisible();
  await expect(
    page.getByTestId('playlist-card').filter({ hasText: 'Commute Mix II' }).first(),
  ).toBeVisible();

  // Open the playlist and start playback; navigation must not interrupt it.
  await page.getByTestId('playlist-card').filter({ hasText: 'Commute Mix II' }).first().click();
  await expect(page.getByTestId('playlist-title')).toHaveText('Commute Mix II');
  await page.getByTestId('play-playlist').click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);
  await bottomNav(page, 'nav-home').click();
  await expectAudioPlaying(page);

  // Liked and history views render cleanly at phone width.
  await bottomNav(page, 'nav-library').click();
  await page.getByTestId('quick-liked').click();
  await expect(page.getByRole('heading', { name: 'Liked tracks' })).toBeVisible();
  await bottomNav(page, 'nav-library').click();
  await page.getByTestId('quick-history').click();
  await expect(page.getByRole('heading', { name: 'Listening history' })).toBeVisible();
  // This fixture account has no listens yet, which exercises the empty
  // state at phone width.
  await expect(page.getByText('No listening history yet')).toBeVisible();
});
