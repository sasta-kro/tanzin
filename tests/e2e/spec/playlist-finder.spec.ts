import { expect, test } from '@playwright/test';
import { ALICE, ORIGIN, sidebarNav, signInThroughUi } from './helpers';

test('playlist name search distinguishes nested matches and restores the library on phones', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const headers = { Origin: ORIGIN };
  const suffix = Date.now().toString(36);
  const sharedName = `Finder mix ${suffix}`;
  const created: string[] = [];
  const makePlaylist = async (name: string): Promise<string> => {
    const response = await page.request.post('/api/v1/playlists', { headers, data: { name } });
    expect(response.status()).toBe(201);
    const { id }: { id: string } = await response.json();
    created.push(id);
    return id;
  };

  try {
    const parentNames = [`Finder road ${suffix}`, `Finder study ${suffix}`];
    const parents = [await makePlaylist(parentNames[0]), await makePlaylist(parentNames[1])];
    const children = [await makePlaylist(sharedName), await makePlaylist(sharedName)];
    for (const [index, id] of children.entries()) {
      const response = await page.request.put(`/api/v1/playlists/${id}/organization`, {
        headers,
        data: { parent: parents[index], tags: [`Finder ${suffix}`] },
      });
      expect(response.status()).toBe(200);
    }

    await sidebarNav(page, 'nav-library').click();
    await page.reload();
    const search = page.getByRole('textbox', { name: 'Find a playlist' });
    await expect(search).toBeVisible();
    await search.fill(`  MIX ${suffix.toUpperCase()}  `);
    const results = page.getByTestId('playlist-finder-results');
    await expect(results.getByRole('link')).toHaveCount(2);
    for (const [index, name] of parentNames.entries()) {
      await expect(results.getByRole('link').filter({ hasText: name })).toHaveAttribute('href', `/playlists/${children[index]}`);
    }
    const tagFilter = page.getByTestId('playlist-tag-filter');
    await expect(tagFilter.getByRole('button', { name: `Finder ${suffix}` })).toBeVisible();

    await page.setViewportSize({ width: 320, height: 780 });
    await search.fill('x'.repeat(140));
    await expect(page.getByTestId('playlist-finder-empty')).toBeVisible();
    await expect.poll(() => page.getByTestId('main-scroll').evaluate((main) => main.scrollWidth - main.clientWidth))
      .toBeLessThanOrEqual(0);
    await page.getByTestId('playlist-finder-clear').click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await expect(results).toHaveCount(0);
    await expect(page.getByTestId('playlist-children').getByRole('link').filter({ hasText: sharedName })).toHaveCount(2);

    await search.fill(sharedName);
    await search.press('Escape');
    await expect(search).toHaveValue('');
    await search.fill(parentNames[1]);
    await search.press('Enter');
    await expect(page.getByTestId('playlist-title')).toHaveText(parentNames[1]);
  } finally {
    for (const id of created.reverse()) {
      const response = await page.request.delete(`/api/v1/playlists/${id}`, { headers });
      expect(response.status()).toBe(204);
    }
  }
});
