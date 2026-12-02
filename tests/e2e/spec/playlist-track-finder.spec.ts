import { expect, test } from '@playwright/test';
import { ALICE, ORIGIN, audioFacts, expectAudioPlaying, signInThroughUi } from './helpers';

test('playlist track search keeps duplicate positions and readable mobile titles', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const headers = { Origin: ORIGIN };
  const response = await page.request.post('/api/v1/playlists', {
    headers,
    data: { name: `Track finder ${Date.now().toString(36)}` },
  });
  expect(response.status()).toBe(201);
  const playlist: { id: string; revision: string } = await response.json();

  try {
    const albumsResponse = await page.request.get('/api/v1/albums?limit=12');
    expect(albumsResponse.ok()).toBe(true);
    const { albums }: { albums: Array<{ id: string; name: string }> } = await albumsResponse.json();
    const album = albums.find((entry) => entry.name === 'Tideglass');
    expect(album).toBeDefined();
    const albumResponse = await page.request.get(`/api/v1/albums/${album!.id}`);
    expect(albumResponse.ok()).toBe(true);
    const { tracks }: { tracks: Array<{ id: string; title: string }> } = await albumResponse.json();
    const [firstNeighbor, target, secondNeighbor] = tracks;
    const seeded = await page.request.put(`/api/v1/playlists/${playlist.id}/tracks`, {
      headers,
      data: {
        revision: playlist.revision,
        trackIds: [target.id, firstNeighbor.id, target.id, secondNeighbor.id],
      },
    });
    expect(seeded.status()).toBe(200);

    await page.goto(`/playlists/${playlist.id}`);
    const input = page.getByTestId('playlist-track-finder-input');
    const rows = page.getByTestId('track-row');
    await expect(rows).toHaveCount(4);
    await input.fill(` ${target.title.toUpperCase()} `);
    await expect(rows).toHaveCount(2);
    await rows.nth(1).getByRole('button', { name: `Play ${target.title}`, exact: true }).click();
    await expectAudioPlaying(page);
    await page.getByTestId('next').click();
    await expect.poll(async () => (await audioFacts(page)).src).toContain(secondNeighbor.id);

    await page.setViewportSize({ width: 320, height: 780 });
    await expect.poll(() => rows.first().getByTestId('track-row-title').evaluate((link) => link.parentElement!.clientWidth))
      .toBeGreaterThanOrEqual(100);
    await rows.nth(1).getByTestId('playlist-remove').click();
    await expect(rows).toHaveCount(1);
    const detail = await page.request.get(`/api/v1/playlists/${playlist.id}`);
    expect(detail.ok()).toBe(true);
    const updated: { tracks: Array<{ id: string }> } = await detail.json();
    expect(updated.tracks.map((track) => track.id)).toEqual([target.id, firstNeighbor.id, secondNeighbor.id]);

    await input.fill('no matching track');
    await expect(page.getByTestId('playlist-track-finder-empty')).toBeVisible();
    await input.press('Escape');
    await expect(rows).toHaveCount(3);
    await expect.poll(() => rows.first().getByTestId('track-row-title').evaluate((link) => link.parentElement!.clientWidth))
      .toBeGreaterThanOrEqual(100);
    await expect.poll(() => page.getByTestId('main-scroll').evaluate((main) => main.scrollWidth - main.clientWidth))
      .toBeLessThanOrEqual(0);
  } finally {
    const deleted = await page.request.delete(`/api/v1/playlists/${playlist.id}`, { headers });
    expect(deleted.status()).toBe(204);
  }
});
