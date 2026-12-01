import { expect, test, type APIRequestContext } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  ALICE,
  DAVE,
  audioFacts,
  bottomNav,
  expectAudioPlaying,
  issueInvitation,
  markAudioElement,
  preparePendingInvitedAccount,
  revokeAllSessions,
  sidebarNav,
  signInThroughUi,
  signOutThroughUi,
} from './helpers';

let adminRequest: APIRequestContext | null = null;
let invitationToken: string;

// Transport controls live in the now-playing hero and in the persistent
// player bar; tests that interact on the queue route target the hero.
function hero(page: Page) {
  return page.getByTestId('now-playing-hero');
}

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ playwright }) => {
  adminRequest = await playwright.request.newContext({
    baseURL: 'http://localhost:18080',
  });
  await preparePendingInvitedAccount(adminRequest, DAVE, 'Dave Invited');
  invitationToken = await issueInvitation(adminRequest, DAVE.username);
});

test.afterAll(async () => {
  await adminRequest?.dispose();
});

test('invitation redemption activates the account and the sign-in flow works', async ({ page }) => {
  await page.goto('/');
  // Unauthenticated access lands on the sign-in view.
  await expect(page).toHaveURL(/\/login/);

  await page.goto('/redeem');
  await page.getByTestId('redeem-token').fill(invitationToken);
  await page.getByTestId('redeem-username').fill(DAVE.username);
  await page.getByTestId('redeem-password').fill(DAVE.password);
  await page.getByTestId('redeem-submit').click();

  // The token was consumed once; the form must not retain it anywhere.
  await expect(page.getByTestId('redeem-success')).toContainText(DAVE.username);
  expect(await page.getByTestId('redeem-token').count()).toBe(0);
  const stored = await page.evaluate(() => JSON.stringify(window.localStorage));
  expect(stored).not.toContain(invitationToken);
  expect(page.url()).not.toContain(encodeURIComponent(invitationToken));
});

test('signing in opens the catalog, an album plays real audio, and playback survives navigation', async ({ page }) => {
  await signInThroughUi(page, DAVE);
  await expect(page.getByTestId('sidebar-user-name')).toContainText('Dave');

  // The library card play action loads the album detail and starts it
  // without opening the album page first.
  await expect(page.getByTestId('album-card').first()).toBeVisible();
  await page.getByTestId('album-card-play').first().click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);

  // The fixture catalog fits one bounded page, so the library offers no
  // continuation control.
  await sidebarNav(page, 'nav-library').click();
  await expect(page.getByTestId('album-card').first()).toBeVisible();
  await expect(page.getByTestId('load-more-albums')).toHaveCount(0);
  await expect(page.getByTestId('load-more-artists')).toHaveCount(0);

  // Browse the library and open an album.
  await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
  await expect(page.getByTestId('album-title')).toHaveText('Tideglass');
  await expect(page.getByTestId('track-row')).toHaveCount(4);

  // Play the album and verify a real, advancing audio stream.
  await page.getByTestId('play-album').click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);

  // Mark the audio element, navigate elsewhere, and verify the same element
  // keeps playing. Advancement is polled: a freshly started track can still
  // be filling its first buffer when a single sample would see a frozen
  // clock.
  await markAudioElement(page);
  const before = await audioFacts(page);
  await sidebarNav(page, 'nav-library').click();
  await page.getByTestId('album-card').first().waitFor();
  const after = await audioFacts(page);
  expect(after.marker).toBe('tanzin-persistent');
  expect(after.paused).toBe(false);
  expect(after.src).toBe(before.src);
  await expect
    .poll(async () => (await audioFacts(page)).currentTime - before.currentTime, { timeout: 8_000 })
    .toBeGreaterThan(0);
});

test('seek, duplicate queue entries, play next, reorder, skip, shuffle and repeat behave deterministically', async ({ page }) => {
  await signInThroughUi(page, DAVE);

  // Reach the long FLAC album through search.
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Wool');
  await page.getByTestId('album-card').filter({ hasText: 'Wool and Neon' }).first().waitFor();
  await page.getByTestId('album-card').filter({ hasText: 'Wool and Neon' }).first().click();
  await expect(page.getByTestId('album-title')).toHaveText('Wool and Neon');
  await page.getByTestId('play-album').click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);

  // Keyboard seek: arrow steps on the rail advance playback audibly.
  const beforeSeek = (await audioFacts(page)).currentTime;
  await page.getByTestId('seek').focus();
  for (let step = 0; step < 4; step++) {
    await page.keyboard.press('ArrowRight');
  }
  await page.waitForTimeout(400);
  const afterSeek = (await audioFacts(page)).currentTime;
  expect(afterSeek).toBeGreaterThanOrEqual(beforeSeek + 3);

  // Duplicate queue entries: play next creates a second distinct occurrence.
  await page.getByRole('button', { name: 'Play Static Bouquet next' }).click();
  await page.getByRole('button', { name: 'Add Copper Kettle to queue' }).click();
  await sidebarNav(page, 'nav-queue').click();
  await expect(page.getByTestId('queue-row')).toHaveCount(5);
  await expect(page.getByTestId('queue-row').filter({ hasText: 'Static Bouquet' })).toHaveCount(2);

  // Reorder: moving the second row up swaps the two positions only.
  const firstTitle = await page.getByTestId('queue-row-title').nth(0).textContent();
  const secondTitle = await page.getByTestId('queue-row-title').nth(1).textContent();
  await page.getByTestId('queue-row').nth(1).getByTestId('queue-move-up').click();
  expect(await page.getByTestId('queue-row-title').nth(0).textContent()).toBe(secondTitle);
  expect(await page.getByTestId('queue-row-title').nth(1).textContent()).toBe(firstTitle);

  // Skip lands on the entry after the current one in play order. After the
  // move the current entry sits at rows[1], so the skip target is rows[2].
  const skipTarget = await page.getByTestId('queue-row-title').nth(2).textContent();
  await page.getByTestId('now-playing-hero').getByTestId('next').click();
  await expect(page.getByTestId('now-playing-title')).toHaveText(skipTarget ?? '');

  // Shuffle keeps every entry, current first; disabling restores the album
  // insertion order, discarding manual reorders. Repeat cycles through its
  // modes and back off.
  const orderBeforeShuffle = await page.getByTestId('queue-row-title').allTextContents();
  await hero(page).getByTestId('shuffle').click();
  await expect(hero(page).getByTestId('shuffle')).toHaveAttribute('aria-pressed', 'true');
  const orderShuffled = await page.getByTestId('queue-row-title').allTextContents();
  expect(orderShuffled.slice().sort()).toEqual(orderBeforeShuffle.slice().sort());
  expect(orderShuffled[0]).toBe(orderBeforeShuffle[0]);
  await hero(page).getByTestId('shuffle').click();
  await expect(hero(page).getByTestId('shuffle')).toHaveAttribute('aria-pressed', 'false');
  expect(await page.getByTestId('queue-row-title').allTextContents()).toEqual([
    'Wool and Neon',
    'Static Bouquet',
    'Static Bouquet',
    'Copper Kettle',
    'Copper Kettle',
  ]);
  await hero(page).getByTestId('repeat').click();
  await expect(hero(page).getByTestId('repeat')).toHaveAttribute('aria-pressed', 'true');
  await hero(page).getByTestId('repeat').click();
  await hero(page).getByTestId('repeat').click();
  await expect(hero(page).getByTestId('repeat')).toHaveAttribute('aria-pressed', 'false');

  // Removing one non-current occurrence leaves playback and the other queue
  // entries intact. After the skip the current entry sits at rows[2].
  const rowsBeforeRemoval = await page.getByTestId('queue-row').count();
  await page.getByTestId('queue-row').nth(0).getByTestId('queue-remove').click();
  await expect(page.getByTestId('queue-row')).toHaveCount(rowsBeforeRemoval - 1);

  // Playback continues while the queue is being edited.
  await expectAudioPlaying(page);

  // Reload restores the queue and position without autoplay. The saved
  // position applies once the audio metadata loads, so poll for it. The
  // position must first establish past a timeupdate tick: reloading within
  // the first quarter second of the freshly skipped track persists 0, and
  // restoring 0 legitimately restarts it.
  await expect
    .poll(async () => (await audioFacts(page)).currentTime, { timeout: 8_000 })
    .toBeGreaterThan(1);
  const factsBeforeReload = await audioFacts(page);
  await page.reload();
  await expect(page.getByTestId('queue-row')).toHaveCount(rowsBeforeRemoval - 1);
  await expect(page.getByTestId('queue-row').nth(0)).toBeVisible();
  await expect.poll(async () => (await audioFacts(page)).currentTime, { timeout: 10_000 }).toBeGreaterThan(0);
  const restored = await audioFacts(page);
  expect(restored.paused).toBe(true);
  expect(Math.abs(restored.currentTime - factsBeforeReload.currentTime)).toBeLessThan(15);

  // Resuming playback after restore continues near the restored position.
  await page.getByTestId('play-pause-lg').click();
  await expectAudioPlaying(page);
});

test('an externally revoked session recovers visibly and an account switch clears prior state', async ({ page }) => {
  await signInThroughUi(page, DAVE);
  await sidebarNav(page, 'nav-library').click();
  await page.getByTestId('album-card').first().waitFor();

  // The admin revokes every live session of dave out of band.
  await revokeAllSessions(adminRequest, DAVE.username);

  // The next catalog request reports the lost session and returns to the
  // sign-in view with a visible explanation. The identity cache alone would
  // not hit the network, so a real search request drives the check.
  await sidebarNav(page, 'nav-search').click();
  await page.getByTestId('search-input').fill('Wool');
  await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
  await expect(page.getByText('The session ended. Sign in again to continue.')).toBeVisible();

  // Sign in as the other fixture account; the previous account's queue,
  // queries and audio must be gone.
  await signInThroughUi(page, ALICE);
  await sidebarNav(page, 'nav-queue').click();
  await expect(page.getByText('The queue is empty')).toBeVisible();
  const facts = await audioFacts(page);
  expect(facts.paused).toBe(true);
  expect(facts.src).toBe('');
  const storageKeys = await page.evaluate(() => Object.keys(window.localStorage).filter((key) => key.startsWith('tanzin.player.')));
  expect(storageKeys).toHaveLength(0);
});

test('narrow layout keeps the compact player, queue view and keyboard controls usable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInThroughUi(page, ALICE);

  // Start playback from the album page.
  await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
  await page.getByTestId('play-album').click();
  await page.waitForSelector('audio', { state: 'attached' });
  await expectAudioPlaying(page);

  // The desktop sidebar and wide player bar stay out of the way; the compact
  // player and bottom navigation carry playback and primary navigation.
  await expect(page.getByTestId('player-bar-desktop')).toBeHidden();
  await expect(page.getByTestId('compact-player')).toBeVisible();
  await expect(bottomNav(page, 'nav-search')).toBeVisible();

  // The compact player's queue control opens the full now-playing view with
  // seek and queue; the artwork and title lead to the song page instead.
  await page.getByTestId('compact-open-queue').click();
  await expect(page).toHaveURL(/\/queue/);
  await expect(page.getByTestId('now-playing-hero')).toBeVisible();
  await expect(page.getByTestId('seek-lg')).toBeVisible();
  await expect(page.getByTestId('queue-list')).toBeVisible();

  // Keyboard: space toggles playback when focus rests on the page surface.
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.focus();
  });
  await page.keyboard.press(' ');
  await page.waitForTimeout(300);
  expect((await audioFacts(page)).paused).toBe(true);
  await page.keyboard.press(' ');
  await page.waitForTimeout(300);
  expect((await audioFacts(page)).paused).toBe(false);

  // Tab order reaches the transport controls with visible focus.
  await page.getByTestId('seek-lg').focus();
  await page.keyboard.press('Tab');
  const focused = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
  expect(['play-pause-lg', 'shuffle', 'previous', 'next', 'repeat']).toContain(focused);

  await signOutThroughUi(page);
  await expect(page.getByTestId('login-username')).toBeVisible();
});
