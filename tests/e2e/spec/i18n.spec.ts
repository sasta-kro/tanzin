import { expect, test, type Page } from '@playwright/test';
import {
  ALICE,
  ADMIN,
  clearPlayEvents,
  expectAudioPlaying,
  markAudioElement,
  sidebarNav,
  signInThroughUi,
} from './helpers';

// Interface internationalization journeys: detection, persistence, the
// pre-sign-in and Settings pickers, fallback behavior, playback continuity
// across a language change, plural and date rendering, and catalog text
// preservation. English stays the deterministic default.

const LANGUAGE_STORAGE_KEY = 'tanzin.language';

const MARKS = {
  en: { login: 'Sign in', home: 'Recently added', library: 'Library', settings: 'Settings', admin: 'Access console', queue: 'Now playing' },
  th: { login: 'เข้าสู่ระบบ', home: 'เพิ่มล่าสุด', library: 'คลังเพลง', settings: 'การตั้งค่า', admin: 'คอนโซลการเข้าถึง', queue: 'กำลังเล่น' },
  my: { login: 'အကောင့်ဝင်ရန်', home: 'လတ်တလောထည့်ထားသမျှ', library: 'သီချင်းတိုက်', settings: 'ဆက်တင်များ', admin: 'ဝင်ရောက်ခွင့် ထိန်းချုပ်စင်', queue: 'လက်ရှိဖွင့်နေသည်' },
  ru: { login: 'Вход', home: 'Недавно добавлено', library: 'Библиотека', settings: 'Настройки', admin: 'Консоль доступа', queue: 'Сейчас играет' },
} as const;

type LanguageCode = keyof typeof MARKS;

async function expectLanguage(page: Page, code: LanguageCode): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('lang', code);
}

async function selectPreAuthLanguage(page: Page, code: LanguageCode): Promise<void> {
  await page.getByTestId('language-select').selectOption(code);
}

async function switchSettingsLanguage(page: Page, code: LanguageCode): Promise<void> {
  await page.getByTestId(`language-${code}`).getByRole('radio').check();
}

test('fresh device defaults to English', async ({ page }) => {
  await page.goto('/login');
  await expectLanguage(page, 'en');
  await expect(page.getByRole('heading', { name: MARKS.en.login })).toBeVisible();
  await expect(page.getByLabel('Language')).toBeVisible();
});

test.describe('browser language detection', () => {
  test.describe('supported', () => {
    test.use({ locale: 'th-TH' });

    test('a supported browser language applies on a fresh device', async ({ page }) => {
      await page.goto('/login');
      await expectLanguage(page, 'th');
      await expect(page.getByRole('heading', { name: MARKS.th.login })).toBeVisible();
    });
  });

  test.describe('unsupported', () => {
    // French is deliberately not one of the offered languages.
    test.use({ locale: 'fr-FR' });

    test('an unsupported browser language falls back to English', async ({ page }) => {
      await page.goto('/login');
      await expectLanguage(page, 'en');
      await expect(page.getByRole('heading', { name: MARKS.en.login })).toBeVisible();
    });
  });
});

test('an unsupported stored language falls back to English', async ({ page }) => {
  await page.addInitScript((key) => window.localStorage.setItem(key, 'fr'), LANGUAGE_STORAGE_KEY);
  await page.goto('/login');
  await expectLanguage(page, 'en');
  await expect(page.getByRole('heading', { name: MARKS.en.login })).toBeVisible();
});

test('the pre-sign-in picker switches without a reload and persists', async ({ page }) => {
  await page.goto('/login');
  await selectPreAuthLanguage(page, 'ru');
  await expectLanguage(page, 'ru');
  await expect(page.getByRole('heading', { name: MARKS.ru.login })).toBeVisible();
  // The account fields and submit control follow immediately.
  await expect(page.getByLabel('Имя учетной записи')).toBeVisible();
  await expect(page.getByTestId('login-submit')).toHaveText('Войти');

  // The explicit choice survives a reload before sign-in.
  await page.reload();
  await expectLanguage(page, 'ru');
  await expect(page.getByRole('heading', { name: MARKS.ru.login })).toBeVisible();
  const stored = await page.evaluate((key) => window.localStorage.getItem(key), LANGUAGE_STORAGE_KEY);
  expect(stored).toBe('ru');
});

test('redeem surfaces follow the selected language', async ({ page }) => {
  await page.addInitScript((key) => window.localStorage.setItem(key, 'th'), LANGUAGE_STORAGE_KEY);
  await page.goto('/redeem');
  await expectLanguage(page, 'th');
  await expect(page.getByRole('heading', { name: 'ใช้คำเชิญ' })).toBeVisible();
  await expect(page.getByLabel('โทเคนคำเชิญ')).toBeVisible();
  // The picker is available before sign-in here too.
  await selectPreAuthLanguage(page, 'my');
  await expect(page.getByRole('heading', { name: 'ဖိတ်ကြားချက်ကို အသုံးပြုရန်' })).toBeVisible();
  await selectPreAuthLanguage(page, 'en');
});

test('Settings language change keeps playback running', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  await page.getByTestId('featured-play').click();
  await expectAudioPlaying(page);
  await markAudioElement(page);

  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'ru');
  await expectLanguage(page, 'ru');
  // The shell retried nothing: the same audio element keeps advancing.
  const marker = await page.evaluate(() => document.querySelector('audio')?.dataset.marker);
  expect(marker).toBe('tanzin-persistent');
  await expectAudioPlaying(page);

  // Sidebar navigation names follow without a reload.
  await expect(page.locator('aside').getByTestId('nav-library')).toHaveText('Библиотека');
  await expect(page.locator('aside').getByTestId('nav-liked')).toContainText('Понравившиеся треки');

  // Now playing keeps its transport and localized labels.
  await page.getByTestId('open-queue').click();
  await expect(page.getByRole('heading', { name: MARKS.ru.queue })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Следующий трек' }).first()).toBeVisible();
  await expectAudioPlaying(page);
});

test('catalog facts stay in their original script across languages', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  const featuredTitle = await page.locator('#featured-title').innerText();

  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'th');
  await sidebarNav(page, 'nav-home').click();
  // The album name is catalog data, never translated.
  await expect(page.locator('#featured-title')).toHaveText(featuredTitle);
  await expect(page.getByTestId('featured-play')).toHaveText(/เล่นอัลบั้ม/);

  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'en');
});

test('Russian plural counts on playlists', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'ru');

  await sidebarNav(page, 'nav-library').click();
  await expect(page.getByRole('heading', { name: MARKS.ru.library })).toBeVisible();
  await page.getByTestId('playlist-name-input').fill('Плейлист проверки');
  await page.getByTestId('playlist-create').click();
  await page.getByTestId('playlist-title').waitFor();

  // Zero and one use the Russian one form.
  await expect(page.getByTestId('playlist-count')).toHaveText('0 треков');
  await page.getByTestId('playlist-toggle-add').click();
  await page.getByTestId('playlist-add-search').fill('Copper');
  await page.getByRole('button', { name: /Добавить Copper Kettle в плейлист/ }).click();
  await expect(page.getByTestId('playlist-count')).toHaveText('1 трек');
  await page.getByTestId('playlist-add-search').fill('Static');
  await page.getByRole('button', { name: /Добавить Static Bouquet в плейлист/ }).click();
  await expect(page.getByTestId('playlist-count')).toHaveText('2 трека');

  // Cleanup keeps shared fixture state tidy for later runs.
  await page.getByTestId('playlist-delete').click();
  await page.getByRole('heading', { name: MARKS.ru.library }).waitFor();
  await switchSettingsLanguageOnLibrary(page, 'en');
});

// Settings is reachable from the library route through the header icon.
async function switchSettingsLanguageOnLibrary(page: Page, code: LanguageCode): Promise<void> {
  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, code);
}

test('Burmese and Thai render counts and dates per locale', async ({ page }) => {
  test.setTimeout(120_000);
  clearPlayEvents(['alice']);
  await signInThroughUi(page, ALICE);

  // Seed one qualified listen so the history surface has a row to render;
  // the parity checks below read its unit string and day label. Copper
  // Kettle is a short fixture track, so its occurrence qualifies quickly
  // where the featured album would need half of a long duration.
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
  await page.waitForTimeout(10_000);

  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'my');

  await sidebarNav(page, 'nav-library').click();
  await expect(page.getByRole('heading', { name: MARKS.my.library })).toBeVisible();
  // The count's digits must equal the browser's own Intl rendering of the
  // same number for Burmese, whatever digit script this engine carries.
  // Wait for the liked summary to resolve past its placeholder first.
  const likedCountText = page.getByTestId('quick-liked-count');
  await expect(likedCountText).toContainText(/[0-9၀-၉๐-๙]/);
  const countText = await likedCountText.innerText();
  const countMatchesIntl = await page.evaluate((text) => {
    const scripts = ['0123456789', '၀၁၂၃၄၅၆၇၈၉', '๐๑๒๓๔๕๖๗๘๙', '٠١٢٣٤٥٦٧٨٩', '০১২৩৪৫৬৭৮৯'];
    const digits = [...text].filter((ch) => scripts.some((script) => script.includes(ch)));
    if (digits.length === 0) return false;
    const value = Number(
      digits.map((ch) => String(scripts.find((script) => script.includes(ch))?.indexOf(ch) ?? 0)).join(''),
    );
    return text.includes(new Intl.NumberFormat('my').format(value));
  }, countText);
  expect(countMatchesIntl).toBe(true);

  await page.getByTestId('nav-history').click();
  await expect(page.getByRole('heading', { name: 'နားဆင်မှုမှတ်တမ်း' })).toBeVisible();
  // The seconds unit string equals the browser's own narrow unit format.
  const historyRows = page.locator('[data-testid="history-row"]');
  await expect(historyRows.first()).toBeVisible();
  const seconds = await historyRows.locator('.timecode').last().innerText();
  const secondsMatchesIntl = await page.evaluate((text) => {
    const scripts = ['0123456789', '၀၁၂၃၄၅၆၇၈၉', '๐๑๒๓๔๕๖၇๘၉', '٠١٢٣٤٥٦٧٨٩', '০১২৩৪৫৬৭৮৯'];
    const digits = [...text].filter((ch) => scripts.some((script) => script.includes(ch)));
    if (digits.length === 0) return false;
    const value = Number(
      digits.map((ch) => String(scripts.find((script) => script.includes(ch))?.indexOf(ch) ?? 0)).join(''),
    );
    const formatted = new Intl.NumberFormat('my', { style: 'unit', unit: 'second', unitDisplay: 'narrow' }).format(value);
    return text.replace(/\s/g, '').endsWith(formatted.replace(/\s/g, ''));
  }, seconds);
  expect(secondsMatchesIntl).toBe(true);

  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'th');
  await page.getByTestId('nav-history').click();
  await expect(page.getByRole('heading', { name: 'ประวัติการฟัง' })).toBeVisible();
  const thDay = await page.locator('[data-testid="history-day"]').first().innerText();
  expect(thDay).toMatch(/[฀-๿]/);

  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'en');
});

test('all four locales cover the admin surface', async ({ page }) => {
  await page.goto('/login');
  for (const code of ['en', 'th', 'my', 'ru'] as const) {
    await selectPreAuthLanguage(page, code);
    await expectLanguage(page, code);
    await page.getByTestId('login-username').fill(ADMIN.username);
    await page.getByTestId('login-password').fill(ADMIN.password);
    await page.getByTestId('login-submit').click();
    await page.getByTestId('main-scroll').waitFor();

    await page.goto('/admin');
    await expect(page.getByRole('heading', { name: MARKS[code].admin })).toBeVisible();
    await expect(page.getByTestId('admin-account-filter')).toBeVisible();
    // The settings surface is also reachable in this language.
    await page.getByTestId('nav-settings').click();
    await expect(page.getByRole('heading', { name: MARKS[code].settings, exact: true })).toBeVisible();
    await expect(page.getByTestId('language-settings')).toBeVisible();

    // Sign out returns to the localized pre-auth picker.
    const desktop = page.getByTestId('logout');
    const mobile = page.getByTestId('logout-mobile');
    if (await mobile.isVisible()) {
      await mobile.click();
    } else {
      await desktop.click();
    }
    await page.getByTestId('login-username').waitFor();
  }
});

test('home, library and settings headings in all four locales', async ({ page }) => {
  await page.goto('/login');
  for (const code of ['en', 'th', 'my', 'ru'] as const) {
    await selectPreAuthLanguage(page, code);
    await page.getByTestId('login-username').fill(ALICE.username);
    await page.getByTestId('login-password').fill(ALICE.password);
    await page.getByTestId('login-submit').click();
    await page.getByTestId('main-scroll').waitFor();

    await expectLanguage(page, code);
    await expect(page.getByRole('heading', { name: MARKS[code].home }).first()).toBeVisible();
    await sidebarNav(page, 'nav-library').click();
    await expect(page.getByRole('heading', { name: MARKS[code].library, exact: true })).toBeVisible();
    await page.getByTestId('nav-settings').click();
    await expect(page.getByRole('heading', { name: MARKS[code].settings, exact: true })).toBeVisible();

    const desktop = page.getByTestId('logout');
    const mobile = page.getByTestId('logout-mobile');
    if (await mobile.isVisible()) {
      await mobile.click();
    } else {
      await desktop.click();
    }
    await page.getByTestId('login-username').waitFor();
  }
});

test('no raw translation keys leak into the visible surfaces', async ({ page }) => {
  await signInThroughUi(page, ALICE);
  for (const code of ['th', 'my', 'ru'] as const) {
    await page.getByTestId('nav-settings').click();
    await switchSettingsLanguage(page, code);
    for (const path of ['/', '/library', '/liked', '/history', '/settings', '/queue']) {
      await page.goto(path);
      await expectLanguage(page, code);
      const body = await page.locator('#root').innerText();
      expect(body, `${code} ${path}`).not.toMatch(/[a-z]+\.[a-z][A-Za-z]+\./);
    }
  }
  await page.getByTestId('nav-settings').click();
  await switchSettingsLanguage(page, 'en');
});
