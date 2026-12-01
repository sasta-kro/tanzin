import { expect, test, type Page, type Request } from '@playwright/test';
import {
  ALICE,
  DAVE,
  bottomNav,
  clearPlayEvents,
  expectAudioPlaying,
  holdConversionSlot,
  markAudioElement,
  sidebarNav,
  signInThroughUi,
} from './helpers';

// Collects every media stream request the page issues, so preload behavior
// and its suppression are measured on the real network path.
function trackMediaRequests(page: Page): Request[] {
  const requests: Request[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/v1/media/tracks/')) {
      requests.push(request);
    }
  });
  return requests;
}

// All navigation after playback starts stays inside the SPA: a full reload
// would stop the persistent player this suite is verifying.
async function openSettings(page: Page): Promise<void> {
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('quality-settings').waitFor();
}

async function setQuality(page: Page, mode: string): Promise<void> {
  await openSettings(page);
  await page.getByTestId(`quality-${mode}`).getByRole('radio').check();
}

async function openQueue(page: Page): Promise<void> {
  await sidebarNav(page, 'nav-queue').click();
  await page.getByTestId('now-playing-hero').waitFor();
}

async function openHistory(page: Page): Promise<void> {
  await sidebarNav(page, 'nav-history').click();
  await expect(page.getByRole('heading', { name: 'Listening history' })).toBeVisible();
}

test.describe('quality, lyrics and playback recovery', () => {
  // The device quality choice survives reloads and drives converted delivery.
  test('quality preference persists and a converted source plays with lyrics', async ({ page }) => {
    test.setTimeout(180_000);
    clearPlayEvents(['alice']);
    await signInThroughUi(page, ALICE);

    await page.goto('/settings');
    await page.getByTestId('quality-standard').getByRole('radio').check();
    await page.reload();
    await page.getByTestId('quality-settings').waitFor();
    await expect(page.getByTestId('quality-standard').getByRole('radio')).toBeChecked();
    await expect(page.getByTestId('quality-original').getByRole('radio')).not.toBeChecked();

    // The FLAC fixture exceeds the Standard ceiling even for a FLAC-capable
    // browser, so playing it must convert visibly.
    await page.goto('/search');
    await page.getByTestId('search-input').fill('Wool');
    await page.getByTestId('album-card').filter({ hasText: 'Wool and Neon' }).first().click();
    await expect(page.getByTestId('album-title')).toHaveText('Wool and Neon');
    await page.getByTestId('play-album').click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);

    await openQueue(page);
    await expect(page.getByTestId('delivery-badge')).toHaveText('Converted to MP3 at 128 kbps');
    await expect(page.getByTestId('delivery-seek-hint')).toContainText('Seeking works fully once the conversion is cached');

    // Synced lyrics highlight against the player clock.
    await page.getByTestId('lyrics-panel').waitFor();
    const firstActive = await page.getByTestId('lyrics-active').textContent();
    expect(firstActive).not.toBe('');

    // Buffered conversion output still seeks: wait for the buffer to cover
    // the target before jumping.
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const audio = document.querySelector('audio');
          if (audio == null) return 0;
          return audio.buffered.length > 0 ? audio.buffered.end(audio.buffered.length - 1) : 0;
        }),
      { timeout: 20_000, intervals: [500, 1000, 2000] })
      .toBeGreaterThan(95);

    const seek = page.getByTestId('seek-lg');
    const box = await seek.boundingBox();
    if (box == null) throw new Error('seek bar missing');
    await seek.click({ position: { x: Math.round(box.width * 0.6), y: Math.round(box.height / 2) } });
    await expect(page.getByTestId('lyrics-active')).not.toHaveText(firstActive ?? '');

    // Manual scrolling away pauses the follow and offers the way back. The
    // seek's programmatic centering holds a short grace window first.
    await page.waitForTimeout(1_200);
    await page.getByTestId('lyrics-scroll').hover();
    // The seek pinned the container at its bottom edge, so scrolling up is
    // the direction with room left.
    await page.mouse.wheel(0, -600);
    await expect(page.getByTestId('lyrics-return')).toBeVisible();
    await page.getByTestId('lyrics-return').click();
    await expect(page.getByTestId('lyrics-return')).toBeHidden();

    // Listening below the threshold stays uncounted despite the seeks.
    await openHistory(page);
    await expect(page.getByTestId('history-row').filter({ hasText: 'Wool and Neon' })).toHaveCount(0);
    await expect(page.getByTestId('history-row')).toHaveCount(0);
  });

  // A source change mid-track keeps the occurrence: two segments of real
  // listening across a quality switch report exactly one play event.
  test('quality switch mid-track preserves the play event boundary', async ({ page }) => {
    test.setTimeout(180_000);
    clearPlayEvents(['dave']);
    await signInThroughUi(page, DAVE);

    await page.goto('/search');
    await page.getByTestId('search-input').fill('Copper');
    await page
      .getByTestId('track-row')
      .filter({ hasText: 'Copper Kettle' })
      .first()
      .getByRole('button', { name: 'Play Copper Kettle', exact: true })
      .click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);

    // First listening segment under the Original default (direct source).
    await page.waitForTimeout(6_000);

    // Switching to Data saver reloads the same track from the converted
    // source at its position. The occurrence continues across the swap.
    await setQuality(page, 'datasaver');
    await openQueue(page);
    await expect(page.getByTestId('delivery-badge')).toHaveText('Converted to MP3 at 64 kbps');
    await expectAudioPlaying(page);
    await page.waitForTimeout(6_000);

    // Copper Kettle qualifies at 7.5 seconds: the two segments must have
    // merged into exactly one event, not zero from a reset and not two from
    // a duplicate.
    await openHistory(page);
    await expect(page.getByTestId('history-row').filter({ hasText: 'Copper Kettle' })).toHaveCount(1);
    await expect(page.getByTestId('history-row')).toHaveCount(1);
  });

  // One-track preloading follows reduced-data rules: buffered ahead under a
  // ceiling the source fits, suppressed for Data saver, never reported as a
  // listen.
  test('preloading follows the selected quality and never counts as listening', async ({ page }) => {
    test.setTimeout(180_000);
    clearPlayEvents(['alice']);
    await signInThroughUi(page, ALICE);

    await page.goto('/settings');
    await page.getByTestId('quality-standard').getByRole('radio').check();

    // The Tideglass MP3 album sits within the Standard ceiling, so every
    // track is direct and the likely next track may buffer ahead.
    await page.goto('/search');
    await page.getByTestId('search-input').fill('Tideglass');
    await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();

    const requests = trackMediaRequests(page);

    await page.getByTestId('play-album').click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);

    await page.getByTestId('play-album').click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);

    // The current track streams immediately; the next entry buffers behind it.
    await expect
      .poll(() => requests.length, { timeout: 15_000, intervals: [500, 1000, 2000] })
      .toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(4_000);
    const withPreload = requests.length;
    if (withPreload < 2) throw new Error('expected the next track to preload');

    // Data saver suppresses preloading entirely: switching quality reloads
    // the current track (now converted above the 64 kbps ceiling) and no
    // further media request may appear for the upcoming entry.
    await setQuality(page, 'datasaver');
    await openQueue(page);
    await page.waitForTimeout(4_000);
    // Exactly the reload of the current track may land after the switch.
    await expect
      .poll(() => requests.length, { timeout: 6_000, intervals: [500, 1000] })
      .toBeLessThanOrEqual(withPreload + 1);
    expect(requests.length).toBeLessThanOrEqual(withPreload + 1);

    // Neither the preloaded entry nor the partial listens may reach history.
    await openHistory(page);
    await expect(page.getByTestId('history-row').filter({ hasText: 'Tideglass' })).toHaveCount(0);
    await expect(page.getByTestId('history-row').filter({ hasText: 'Low Water Light' })).toHaveCount(0);
    await expect(page.getByTestId('history-row')).toHaveCount(0);
  });

  // Lyrics are optional: the full player stays usable when a track has none,
  // at phone width as well as desktop width.
  test('missing lyrics keep the player usable at mobile width', async ({ page }) => {
    test.setTimeout(120_000);
    clearPlayEvents(['alice']);
    await signInThroughUi(page, ALICE);

    await page.goto('/search');
    await page.getByTestId('search-input').fill('North Pier');
    await page
      .getByTestId('track-row')
      .filter({ hasText: 'North Pier' })
      .first()
      .getByRole('button', { name: 'Play North Pier', exact: true })
      .click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);

    await openQueue(page);
    await expect(page.getByTestId('lyrics-empty')).toBeVisible();
    await expect(page.getByTestId('lyrics-scroll')).toHaveCount(0);
    await expect(page.getByTestId('delivery-status')).toHaveCount(0);

    // Transport stays fully usable without lyrics.
    await page.getByTestId('now-playing-hero').getByTestId('play-pause-lg').click();
    await expect
      .poll(async () => (await page.evaluate(() => (document.querySelector('audio') as HTMLAudioElement | null)?.paused ?? true)))
      .toBe(true);
    await page.getByTestId('now-playing-hero').getByTestId('play-pause-lg').click();

    // Phone width keeps the now playing surface and lyrics together.
    await page.setViewportSize({ width: 390, height: 844 });
    await bottomNav(page, 'nav-search').click();
    await page.getByTestId('search-input').fill('Tideglass');
    await page
      .getByTestId('track-row')
      .filter({ hasText: 'Tideglass' })
      .first()
      .getByRole('button', { name: 'Play Tideglass', exact: true })
      .click();
    await expectAudioPlaying(page);
    // The compact player stays present at phone width while browsing.
    await expect(page.getByTestId('compact-player')).toBeVisible();
    await page.getByTestId('compact-player').getByRole('link').click();
    await page.getByTestId('now-playing-hero').waitFor();
    await page.getByTestId('lyrics-panel').waitFor();
    await expect(page.getByTestId('lyrics-active')).toBeVisible();
  });
});

test.describe('playback recovery surfaces', () => {
  // A conversion at the capacity bound answers the browser with a busy
  // outcome that keeps its retry control, and a released slot lets the same
  // occurrence resume from the converted source.
  test('a busy conversion surfaces a retryable outcome', async ({ page }) => {
    test.setTimeout(180_000);
    const { request } = page;
    await signInThroughUi(page, ALICE);
    await setQuality(page, 'datasaver');

    // The holder occupies the single conversion slot from inside the
    // compose network for the whole failed-load window.
    await page.goto('/search');
    await page.getByTestId('search-input').fill('Wool');
    await page.getByTestId('album-card').filter({ hasText: 'Wool and Neon' }).first().click();
    await expect(page.getByTestId('album-title')).toHaveText('Wool and Neon');
    const trackId = await resolveFirstTrackId(page, 'Wool and Neon');
    // The longer Standard stream sustains backpressure even when cached.
    const release = await holdConversionSlot(request, trackId);
    const activeConversions = async () => {
      const info = await request.get(`/api/v1/tracks/${trackId}/media?quality=datasaver`);
      if (!info.ok()) throw new Error(`Media information failed with status ${info.status()}`);
      return (await info.json()).conversionsActive;
    };

    try {
      await expect.poll(activeConversions).toBe(1);
      await page.getByTestId('play-album').click();
      await page.waitForSelector('audio', { state: 'attached' });

      await sidebarNav(page, 'nav-queue').click();
      await page.getByTestId('now-playing-hero').waitFor();

      // The failed media load must land in the busy state with its retry
      // control, not a generic failure.
      await expect(page.getByTestId('playback-error-busy')).toHaveText('Conversion is busy. Retry shortly.');
      await expect(page.getByTestId('playback-error')).toContainText('Retry');

      // Releasing the slot lets the same occurrence resume with a converted
      // stream and the honest cold-seek hint.
      release();
      await expect.poll(activeConversions).toBe(0);
      await page.getByTestId('playback-error').getByRole('button', { name: 'Retry' }).click();
      await expectAudioPlaying(page);
      await expect(page.getByTestId('delivery-badge')).toHaveText('Converted to MP3 at 64 kbps');
      await expect(page.getByTestId('delivery-seek-hint')).toContainText('Seeking works fully once the conversion is cached');
    } finally {
      release();
    }
  });

  // Advancing to a buffered entry must not reset the listener's audio
  // output state to native defaults.
  test('advancing to the preloaded track keeps volume and mute', async ({ page }) => {
    test.setTimeout(120_000);
    await signInThroughUi(page, ALICE);

    await page.goto('/search');
    await page.getByTestId('search-input').fill('Tideglass');
    await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
    const requests = trackMediaRequests(page);
    await page.getByTestId('play-album').click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);
    await expect.poll(() => new Set(requests.map((request) => new URL(request.url()).pathname)).size).toBe(2);
    await markAudioElement(page);

    // Low volume plus mute through the real controls.
    await page.getByTestId('volume').fill('0.25');
    await page.getByTestId('mute').click();
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const audio = document.querySelector('audio');
          return audio == null ? null : { volume: audio.volume, muted: audio.muted };
        }),
      )
      .toEqual({ volume: 0.25, muted: true });

    await page.getByTestId('next').click();
    await page.waitForSelector('audio', { state: 'attached' });
    await expectAudioPlaying(page);
    await expect(page.locator('audio')).not.toHaveAttribute('data-marker', 'tanzin-persistent');
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const audio = document.querySelector('audio');
          return audio == null ? null : { volume: audio.volume, muted: audio.muted };
        }),
      )
      .toEqual({ volume: 0.25, muted: true });
  });
});

// Resolves the opaque track identifier of the first search result row for a
// title, from the same DOM state the player uses.
async function resolveFirstTrackId(page: Page, title: string): Promise<string> {
  const value = await page
    .getByTestId('track-row')
    .filter({ hasText: title })
    .first()
    .getAttribute('data-track-id');
  if (value == null || value === '') throw new Error(`no track row with data-track-id for ${title}`);
  return value;
}
