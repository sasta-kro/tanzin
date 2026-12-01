import { expect, test } from '@playwright/test';
import { ALICE, ORIGIN, sidebarNav, signInThroughUi } from './helpers';

test('sidebar icons and controls keep the same anchors across widths and appearances', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const headers = { Origin: ORIGIN };
  const name = `Sidebar layout ${Date.now().toString(36)}`;
  const created = await page.request.post('/api/v1/playlists', { headers, data: { name } });
  expect(created.status()).toBe(201);
  const { id }: { id: string } = await created.json();

  try {
    await page.reload();
    await sidebarNav(page, 'nav-search').click();
    await page.getByTestId('search-input').fill('Tideglass');
    await page.getByTestId('album-card').filter({ hasText: 'Tideglass' }).first().click();
    await page.getByTestId('play-album').click();
    await sidebarNav(page, 'nav-queue').click();

    const sidebar = page.getByTestId('listening-sidebar');
    const shortcut = sidebar.getByRole('link', { name, exact: true });
    const queue = sidebar.getByTestId('nav-queue');
    const toggle = sidebar.getByTestId('nav-collapse');
    const logout = sidebar.getByTestId('logout');
    await expect(shortcut).toBeVisible();
    await expect(queue).toHaveAttribute('aria-current', 'page');
    await expect(queue.locator('.sidebar-count')).toHaveText(/^[1-9]\d*$/);
    await logout.evaluate((button) => button.setAttribute('data-layout-marker', 'original'));
    const anchors = () => sidebar.locator('.shell-brand > svg, .sidebar-link > svg, .shell-tool > svg').evaluateAll((icons) =>
      icons.map((icon) => {
        const box = icon.getBoundingClientRect();
        return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
      }),
    );
    const expandedDark = await anchors();
    expect(expandedDark.length).toBeGreaterThanOrEqual(11);
    expect(new Set(expandedDark.map(([x]) => x)).size).toBe(1);

    await toggle.press('Enter');
    await expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(shortcut).toBeVisible();
    await expect(queue.locator('.sidebar-count')).toBeVisible();
    await expect(logout).toHaveAttribute('data-layout-marker', 'original');
    await expect.poll(anchors).toEqual(expandedDark);

    await sidebar.getByRole('button', { name: 'Light mode' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
    await expect.poll(anchors).toEqual(expandedDark);
    await toggle.press('Enter');
    await expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    await expect(logout).toHaveAttribute('data-layout-marker', 'original');
    await expect.poll(anchors).toEqual(expandedDark);

    const divider = page.locator('[role="separator"][aria-controls="listening-sidebar"]');
    const width = Number(await divider.getAttribute('aria-valuenow'));
    await divider.press('ArrowRight');
    await expect(divider).toHaveAttribute('aria-valuenow', String(width + 24));
    await expect.poll(anchors).toEqual(expandedDark);
    await shortcut.click();
    await expect(shortcut).toHaveAttribute('aria-current', 'page');
  } finally {
    const response = await page.request.delete(`/api/v1/playlists/${id}`, { headers });
    expect(response.status()).toBe(204);
  }
});
