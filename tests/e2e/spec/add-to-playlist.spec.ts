import { expect, test } from '@playwright/test';
import { ALICE, ORIGIN, audioFacts, expectAudioPlaying, markAudioElement, signInThroughUi } from './helpers';

// Authenticated journey for the add-to-playlist chooser: desktop entry from
// a track row, append order and duplicates through the explicit add-again
// path, same-name nested destinations resolving by id, focus return, and
// the compact row menu on phones. Runs against the local Compose stack and
// cleans up every playlist it creates.

interface PlaylistDetailJson {
  id: string;
  revision: string;
  trackCount: number;
  tracks: Array<{ id: string }>;
}

const ALBUM_NAME = 'Tideglass';

test('the desktop chooser appends by id, keeps order and duplicates, and returns focus', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const headers = { Origin: ORIGIN };
  const suffix = Date.now().toString(36);
  const sharedName = `Journey mix ${suffix}`;
  const created: string[] = [];
  const makePlaylist = async (name: string): Promise<string> => {
    const response = await page.request.post('/api/v1/playlists', { headers, data: { name } });
    expect(response.status()).toBe(201);
    const { id }: { id: string } = await response.json();
    created.push(id);
    return id;
  };
  const detail = async (id: string): Promise<PlaylistDetailJson> => {
    const response = await page.request.get(`/api/v1/playlists/${id}`, { headers });
    expect(response.status()).toBe(200);
    return (await response.json()) as PlaylistDetailJson;
  };

  try {
    // Two destinations share a name: one nested under its parent, one flat.
    const nestParent = await makePlaylist(`Journey nest ${suffix}`);
    const nestedChild = await makePlaylist(sharedName);
    const organized = await page.request.put(`/api/v1/playlists/${nestedChild}/organization`, {
      headers,
      data: { parent: nestParent, tags: [] },
    });
    expect(organized.status()).toBe(200);
    const flatTwin = await makePlaylist(sharedName);
    // A destination that already holds the target track, so the journey
    // exercises the duplicate path with prior order intact.
    const keeps = await makePlaylist(`Journey keeps ${suffix}`);

    const albumsResponse = await page.request.get('/api/v1/albums?limit=12', { headers });
    expect(albumsResponse.status()).toBe(200);
    const { albums }: { albums: Array<{ id: string; name: string }> } = await albumsResponse.json();
    const album = albums.find((entry) => entry.name === ALBUM_NAME);
    expect(album, `fixture album ${ALBUM_NAME}`).toBeDefined();
    const albumResponse = await page.request.get(`/api/v1/albums/${album!.id}`, { headers });
    const albumDetail = (await albumResponse.json()) as { tracks: Array<{ id: string; title: string }> };
    const target = albumDetail.tracks[0];
    const prior = albumDetail.tracks[1];

    const seedView = await detail(keeps);
    const seeded = await page.request.put(`/api/v1/playlists/${keeps}/tracks`, {
      headers,
      data: { trackIds: [prior.id, target.id], revision: seedView.revision },
    });
    expect(seeded.status()).toBe(200);

    await page.goto(`/albums/${album!.id}`);
    const row = page.locator(`[data-testid="track-row"][data-track-id="${target.id}"]`);
    await expect(row).toBeVisible();
    // The created playlists must be visible to the chooser's list query.
    await page.reload();
    await row.getByRole('button', { name: `Play ${target.title}`, exact: true }).click();
    await expectAudioPlaying(page);
    await markAudioElement(page);
    const playing = await audioFacts(page);

    const trigger = row.getByTestId('track-add-to-playlist');
    await trigger.click();
    const dialog = page.getByTestId('add-to-playlist-dialog');
    await expect(dialog).toBeVisible();

    // The live stream keeps advancing on the same audio element while
    // the dialog owns Space.
    await dialog.focus();
    await page.keyboard.press('Space');
    await expect(dialog).toBeVisible();
    await expectAudioPlaying(page);
    expect(await audioFacts(page)).toMatchObject({
      marker: playing.marker,
      paused: false,
      src: playing.src,
    });

    // The track is already present: the state shows and only an explicit
    // add-again appends, keeping prior positions and the duplicate.
    const search = dialog.getByTestId('add-to-playlist-search');
    await search.fill(`keeps ${suffix}`);
    await search.press('Enter');
    await expect(dialog.getByTestId('add-to-playlist-present')).toContainText(target.title);
    await dialog.getByTestId('add-to-playlist-add').click();
    await expect(dialog.getByTestId('add-to-playlist-added')).toBeVisible();
    const keepsDetail = await detail(keeps);
    expect(keepsDetail.tracks.map((entry) => entry.id)).toEqual([prior.id, target.id, target.id]);
    await dialog.getByTestId('add-to-playlist-done').click();
    await expect(dialog).toHaveCount(0);
    // Closing hands focus back to the trigger that opened the chooser.
    await expect(trigger).toBeFocused();

    // Same-name destinations: the nested twin carries its parent context,
    // and choosing it appends to exactly that id, not the flat twin.
    await trigger.click();
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('add-to-playlist-search').fill(sharedName);
    const options = dialog.getByTestId('add-to-playlist-options').getByTestId('add-to-playlist-option');
    await expect(options).toHaveCount(2);
    await options.filter({ hasText: `Journey nest ${suffix}` }).click();
    await expect(dialog.getByTestId('add-to-playlist-destination')).toHaveText(sharedName);
    await expect(dialog.getByTestId('add-to-playlist-confirm')).toContainText(`Journey nest ${suffix}`);
    await dialog.getByTestId('add-to-playlist-add').click();
    await expect(dialog.getByTestId('add-to-playlist-added')).toBeVisible();
    const nestedDetail = await detail(nestedChild);
    expect(nestedDetail.tracks.map((entry) => entry.id)).toEqual([target.id]);
    const flatDetail = await detail(flatTwin);
    expect(flatDetail.tracks).toEqual([]);
  } finally {
    for (const id of created.reverse()) {
      const response = await page.request.delete(`/api/v1/playlists/${id}`, { headers });
      expect(response.status()).toBe(204);
    }
  }
});

test('the mobile row menu reaches the chooser at 320 and 390', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('tanzin.appearance', JSON.stringify({ palette: 'lavender', mode: 'light' }));
  });
  await signInThroughUi(page, ALICE);
  const headers = { Origin: ORIGIN };
  const suffix = Date.now().toString(36);
  const created: string[] = [];
  const makePlaylist = async (name: string): Promise<string> => {
    const response = await page.request.post('/api/v1/playlists', { headers, data: { name } });
    expect(response.status()).toBe(201);
    const { id }: { id: string } = await response.json();
    created.push(id);
    return id;
  };
  const detail = async (id: string): Promise<PlaylistDetailJson> => {
    const response = await page.request.get(`/api/v1/playlists/${id}`, { headers });
    expect(response.status()).toBe(200);
    return (await response.json()) as PlaylistDetailJson;
  };

  try {
    const keeps = await makePlaylist(`Journey pocket ${suffix}`);
    const albumsResponse = await page.request.get('/api/v1/albums?limit=12', { headers });
    const { albums }: { albums: Array<{ id: string; name: string }> } = await albumsResponse.json();
    const album = albums.find((entry) => entry.name === ALBUM_NAME);
    expect(album, `fixture album ${ALBUM_NAME}`).toBeDefined();
    const albumResponse = await page.request.get(`/api/v1/albums/${album!.id}`, { headers });
    const albumDetail = (await albumResponse.json()) as { tracks: Array<{ id: string }> };
    const target = albumDetail.tracks[0];

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 780 });
      await page.goto(`/albums/${album!.id}`);
      if (width === 320) {
        // The chooser's list query must see the created playlist.
        await page.reload();
      }
      const row = page.locator(`[data-testid="track-row"][data-track-id="${target.id}"]`);
      await expect(row).toBeVisible();
      const direct = row.getByTestId('track-add-to-playlist');
      await expect(direct).not.toBeVisible();
      const menuTrigger = row.getByTestId('track-row-menu');
      await menuTrigger.click();
      const menu = page.getByTestId('track-row-menu-list');
      await expect(menu).toBeVisible();

      const dialog = page.getByTestId('add-to-playlist-dialog');
      if (width === 320) {
        // The full append travels through the menu at the narrowest width.
        await menu.getByTestId('track-row-menu-add-to-playlist').click();
        await expect(dialog).toBeVisible();
        const search = dialog.getByTestId('add-to-playlist-search');
        await search.fill(`pocket ${suffix}`);
        await search.press('Enter');
        await dialog.getByTestId('add-to-playlist-add').click();
        await expect(dialog.getByTestId('add-to-playlist-added')).toBeVisible();
        const keepsDetail = await detail(keeps);
        expect(keepsDetail.tracks.map((entry) => entry.id)).toEqual([target.id]);
        await dialog.getByTestId('add-to-playlist-done').click();
      } else {
        // Escape from the chooser hands focus back to the row's menu
        // trigger.
        await menu.getByTestId('track-row-menu-add-to-playlist').click();
        await expect(dialog).toBeVisible();
        await page.keyboard.press('Escape');
      }
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('track-row-menu-list')).toHaveCount(0);
      await expect(menuTrigger).toBeFocused();
    }
  } finally {
    for (const id of created.reverse()) {
      const response = await page.request.delete(`/api/v1/playlists/${id}`, { headers });
      expect(response.status()).toBe(204);
    }
  }
});
