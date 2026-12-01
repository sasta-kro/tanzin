import { expect, test } from '@playwright/test';
import { ALICE, ORIGIN, expectAudioPlaying, sidebarNav, signInThroughUi } from './helpers';

test('nested playlists support combined tag playback', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const headers = { Origin: ORIGIN };
  const suffix = Date.now().toString(36);
  const parentName = `Tag test parent ${suffix}`;
  const childName = `Tag test child ${suffix}`;
  const sharedTag = `Instrumentals ${suffix}`;
  const childTag = `Focus ${suffix}`;
  const created: string[] = [];

  const trackId = async (title: string): Promise<string> => {
    const response = await page.request.get('/api/v1/search', { params: { q: title } });
    expect(response.status()).toBe(200);
    const body: { tracks: Array<{ id: string; title: string }> } = await response.json();
    const track = body.tracks.find((entry) => entry.title === title);
    if (track == null) throw new Error(`Missing fixture track ${title}`);
    return track.id;
  };
  const createPlaylist = async (name: string, trackIds: string[]): Promise<string> => {
    const response = await page.request.post('/api/v1/playlists', { headers, data: { name } });
    expect(response.status()).toBe(201);
    const { id, revision }: { id: string; revision: string } = await response.json();
    created.push(id);
    const update = await page.request.put(`/api/v1/playlists/${id}/tracks`, {
      headers,
      data: { revision, trackIds },
    });
    expect(update.status()).toBe(200);
    return id;
  };

  try {
    const wool = await trackId('Wool and Neon');
    const copper = await trackId('Copper Kettle');
    const bouquet = await trackId('Static Bouquet');
    const parent = await createPlaylist(parentName, [wool, copper]);
    const child = await createPlaylist(childName, [copper, bouquet, bouquet]);
    const taggedParent = await page.request.put(`/api/v1/playlists/${parent}/organization`, {
      headers,
      data: { tags: [sharedTag] },
    });
    expect(taggedParent.status()).toBe(200);

    await page.goto(`/playlists/${child}`);
    await page.getByTestId('playlist-organize').click();
    await page.getByTestId('playlist-parent-select').selectOption(parent);
    for (const label of [sharedTag.toLowerCase(), childTag]) {
      await page.getByTestId('playlist-tag-input').fill(label);
      await page.getByTestId('playlist-tag-add').click();
    }
    await page.getByTestId('playlist-organization-save').click();
    await expect(page.getByTestId('playlist-organization')).toHaveCount(0);
    await expect(page.getByTestId('playlist-count')).toHaveText('3 tracks');
    await expect(page.getByTestId('playlist-parent').getByRole('link', { name: parentName })).toBeVisible();
    await page.getByTestId('playlist-parent').getByRole('link', { name: parentName }).click();
    await expect(page.getByTestId('playlist-subplaylists').getByRole('link', { name: new RegExp(childName) })).toBeVisible();

    await sidebarNav(page, 'nav-library').click();
    await expect(page.getByTestId('playlist-children').getByRole('link', { name: new RegExp(childName) })).toBeVisible();
    const panel = page.getByTestId('playlist-tag-filter');
    await panel.getByRole('button', { name: new RegExp(`^${sharedTag}$`, 'i') }).click();
    await expect(panel.getByText('3 combined tracks')).toBeVisible();
    await panel.getByRole('button', { name: childTag, exact: true }).click();
    await panel.getByRole('radio', { name: 'All selected tags' }).check();
    await expect(panel.getByText('2 combined tracks')).toBeVisible();

    const shuffle = page.getByTestId('tag-filter-shuffle');
    await shuffle.click();
    await expectAudioPlaying(page);
    const transportShuffle = page.getByTestId('shuffle');
    await expect(transportShuffle).toHaveAttribute('aria-pressed', 'true');
    await shuffle.click();
    await expect(transportShuffle).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('tag-filter-play').click();
    await expect(transportShuffle).toHaveAttribute('aria-pressed', 'false');
    await sidebarNav(page, 'nav-queue').click();
    await expect(page.getByTestId('queue-row-title')).toHaveText(['Copper Kettle', 'Static Bouquet']);
    await expectAudioPlaying(page);
    await page.getByTestId('clear-queue').click();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/playlists/${child}`);
    await page.getByTestId('playlist-organize').click();
    await expect(page.getByTestId('playlist-parent-select')).toHaveValue(parent);
    await expect(page.getByTestId('playlist-tags')).toContainText(childTag);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally {
    for (const id of created.reverse()) {
      const response = await page.request.delete(`/api/v1/playlists/${id}`, { headers });
      expect(response.status()).toBe(204);
    }
  }
});
