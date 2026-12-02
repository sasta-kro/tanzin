import { execFileSync, spawn } from 'node:child_process';
import { expect, type APIRequestContext, type Page } from '@playwright/test';

// Test-only fixture credentials mirroring scripts/bootstrap.sh.
export const BASE = 'http://localhost:18080';
export const ORIGIN = 'http://localhost:18080';
export const ADMIN = { username: 'admin', password: 'tanzin-admin-local' };
export const ALICE = { username: 'alice', password: 'tanzin-alice-local' };
export const DAVE = { username: 'dave', password: 'tanzin-dave-local' };
export const BOB = { username: 'bob', password: 'tanzin-bob-local' };

const repoRoot = new URL('../../..', import.meta.url).pathname;

// Returns the invited account to its pre-invitation state through the same
// controlled operator SQL path the Go integration suite uses. When no row
// exists yet, the admin API creates the pending account.
export async function preparePendingInvitedAccount(
  request: APIRequestContext,
  account: { username: string; password: string },
  displayName: string,
): Promise<void> {
  const sql = [
    `DELETE FROM invitations WHERE user_id IN (SELECT id FROM users WHERE navidrome_username = '${account.username}');`,
    `UPDATE users SET status = 'pending', credential_epoch = 0, activated_at = NULL WHERE navidrome_username = '${account.username}';`,
    `DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE navidrome_username = '${account.username}');`,
  ].join('\n');
  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      repoRoot + 'compose.yml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'tanzin',
      '-d',
      'tanzin',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { stdio: 'pipe' },
  );

  const cookie = await loginViaApi(request, ADMIN);
  const listResponse = await request.get(`${BASE}/api/v1/admin/accounts`, {
    headers: { Cookie: cookie },
  });
  const list = (await listResponse.json()) as { accounts: Array<{ id: string; username: string }> };
  const existing = list.accounts.find((entry) => entry.username === account.username);
  if (existing != null) return;
  const createResponse = await request.post(`${BASE}/api/v1/admin/accounts`, {
    headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: ORIGIN },
    data: { username: account.username, displayName },
  });
  if (createResponse.status() !== 201) {
    throw new Error(`creating pending account ${account.username} failed: ${createResponse.status()}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Removes one account's Tanzin row through the same controlled operator SQL
// path, so a browser journey that creates the account through the admin UI
// starts from a clean slate on reused stacks.
export function deleteAccountRow(username: string): void {
  const sql = `DELETE FROM users WHERE navidrome_username = '${username}';`;
  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      repoRoot + 'compose.yml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'tanzin',
      '-d',
      'tanzin',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { stdio: 'pipe' },
  );
}

export type HistoryEvent = { occurrenceId: string; track: { title: string } };

// Compare recent occurrence IDs so each run preserves existing listens.
export async function readPlayEvents(request: APIRequestContext, cookie?: string): Promise<HistoryEvent[]> {
  const response = await request.get(`${BASE}/api/v1/me/history?limit=50`, {
    headers: cookie == null ? undefined : { Cookie: cookie },
  });
  expect(response.ok()).toBe(true);
  const { events }: { events: HistoryEvent[] } = await response.json();
  return events;
}

export async function observeNewPlayEvents(request: APIRequestContext): Promise<() => Promise<string[]>> {
  const baseline = new Set((await readPlayEvents(request)).map((event) => event.occurrenceId));
  return async () => (await readPlayEvents(request))
    .filter((event) => !baseline.has(event.occurrenceId))
    .map((event) => event.track.title);
}

// Rate-limited calls retry until the per-minute window clears; other runs on
// the shared loopback address (integration probes) may have just filled it.
async function withLimiterRetry(operation: () => Promise<{ status(): number }>, describe: string): Promise<void> {
  const deadline = Date.now() + 70_000;
  let last = 0;
  for (;;) {
    const response = await operation();
    last = response.status();
    if (last !== 429 || Date.now() > deadline) break;
    await sleep(3000);
  }
  if (last !== 200 && last !== 201) {
    throw new Error(`${describe} failed with status ${last}`);
  }
}

export async function loginViaApi(
  request: APIRequestContext,
  account: { username: string; password: string },
): Promise<string> {
  let cookie: string | null = null;
  await withLimiterRetry(async () => {
    const response = await request.post(`${BASE}/api/v1/auth/login`, {
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      data: { username: account.username, password: account.password },
    });
    if (response.status() === 200) {
      const setCookie = response.headersArray().find((header) => header.name.toLowerCase() === 'set-cookie');
      if (setCookie != null) {
        cookie = (setCookie.value.split(';')[0] as string) ?? null;
      }
    }
    return response;
  }, `api login as ${account.username}`);
  if (cookie == null) {
    throw new Error('login issued no session cookie');
  }
  return cookie;
}

// Issues a fresh invitation for a pending account; issuing supersedes the
// account's other open invitations.
export async function issueInvitation(
  request: APIRequestContext,
  username: string,
): Promise<string> {
  const cookie = await loginViaApi(request, ADMIN);
  const listResponse = await request.get(`${BASE}/api/v1/admin/accounts`, {
    headers: { Cookie: cookie },
  });
  const list = (await listResponse.json()) as { accounts: Array<{ id: string; username: string }> };
  const account = list.accounts.find((entry) => entry.username === username);
  if (account == null) throw new Error(`no pending account ${username}`);

  let token: string | null = null;
  await withLimiterRetry(async () => {
    const issueResponse = await request.post(`${BASE}/api/v1/admin/invitations`, {
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: ORIGIN },
      data: { accountId: account.id, expiresInHours: 1 },
    });
    if (issueResponse.status() === 201) {
      const issued = (await issueResponse.json()) as { token: string };
      token = issued.token;
    }
    return issueResponse;
  }, `issuing invitation for ${username}`);
  if (token == null) {
    throw new Error('invitation response carried no token');
  }
  return token;
}

// Revokes every live session of one account through the admin API.
export async function revokeAllSessions(request: APIRequestContext, username: string): Promise<void> {
  const cookie = await loginViaApi(request, ADMIN);
  const listResponse = await request.get(`${BASE}/api/v1/admin/accounts`, {
    headers: { Cookie: cookie },
  });
  const list = (await listResponse.json()) as { accounts: Array<{ id: string; username: string }> };
  const account = list.accounts.find((entry) => entry.username === username);
  if (account == null) return;

  const sessionsResponse = await request.get(`${BASE}/api/v1/admin/accounts/${account.id}/sessions`, {
    headers: { Cookie: cookie },
  });
  const sessions = (await sessionsResponse.json()) as { sessions: Array<{ id: string }> };
  for (const session of sessions.sessions) {
    await request.delete(`${BASE}/api/v1/admin/accounts/${account.id}/sessions/${session.id}`, {
      headers: { Cookie: cookie, Origin: ORIGIN },
    });
  }
}

// Signs in through the browser UI.
export async function signInThroughUi(page: Page, account: { username: string; password: string }): Promise<void> {
  await page.goto('/login');
  await page.getByTestId('login-username').fill(account.username);
  await page.getByTestId('login-password').fill(account.password);
  await withLimiterRetry(async () => {
    const [response] = await Promise.all([
      page.waitForResponse((candidate) =>
        candidate.request().method() === 'POST' &&
        new URL(candidate.url()).pathname === '/api/v1/auth/login'),
      page.getByTestId('login-submit').click(),
    ]);
    return response;
  }, `browser login as ${account.username}`);
  // The shell renders regardless of viewport; the nav surfaces differ.
  await page.getByTestId('main-scroll').waitFor();
}

// Navigation locators scoped to their surface: the desktop sidebar and the
// mobile bottom bar both render nav items (the inactive one stays in the DOM
// but hidden).
export function sidebarNav(page: Page, testid: string) {
  return page.locator('aside').getByTestId(testid);
}

export function bottomNav(page: Page, testid: string) {
  return page.locator('nav[aria-label="Primary"]').getByTestId(testid);
}

export async function signOutThroughUi(page: Page): Promise<void> {
  // The control lives in the sidebar on desktop and in the header on mobile.
  const desktop = page.getByTestId('logout');
  const mobile = page.getByTestId('logout-mobile');
  if (await mobile.isVisible()) {
    await mobile.click();
  } else {
    await desktop.click();
  }
  await page.getByTestId('login-username').waitFor();
}

export interface AudioFacts {
  marker: string | null;
  paused: boolean;
  src: string;
  currentTime: number;
}

// Reads the single audio element's identity and playback facts.
export async function audioFacts(page: Page): Promise<AudioFacts> {
  return page.evaluate(() => {
    const audio = document.querySelector('audio');
    if (audio == null) {
      return { marker: null, paused: true, src: '', currentTime: 0 };
    }
    return {
      marker: (audio as { dataset: { marker?: string } }).dataset.marker ?? null,
      paused: audio.paused,
      src: audio.getAttribute('src') ?? '',
      currentTime: audio.currentTime,
    };
  });
}

export async function markAudioElement(page: Page): Promise<void> {
  await page.evaluate(() => {
    const audio = document.querySelector('audio');
    if (audio != null) {
      audio.dataset.marker = 'tanzin-persistent';
    }
  });
}

// Waits until the audio element reports unpaused playback and advancing time.
export async function expectAudioPlaying(page: Page): Promise<void> {
  // The play() promise resolves asynchronously after the element appears;
  // poll briefly before declaring the player paused.
  await expect
    .poll(
      async () => (await audioFacts(page)).paused,
      { timeout: 5_000, intervals: [100, 250, 500] },
    )
    .toBe(false);
  const before = (await audioFacts(page)).currentTime;
  await expect.poll(async () => {
    const audio = await audioFacts(page);
    return audio.paused ? 0 : audio.currentTime - before;
  }, { timeout: 8000, intervals: [100, 250, 500] }).toBeGreaterThan(0);
}

// Holds the single conversion slot from inside the compose network, where
// real TCP backpressure applies: a host-side client cannot hold it through
// Docker Desktop's forwarded port, which buffers whole responses. The caller
// must run release() to remove the container deterministically.
export async function holdConversionSlot(
  request: APIRequestContext,
  trackId: string,
  maxSeconds = 30,
): Promise<() => void> {
  const cookie = await loginViaApi(request, ALICE);
  const ps = execFileSync('docker', ['compose', '-f', repoRoot + 'compose.yml', 'ps', '-q', 'api'], {
    stdio: 'pipe',
  });
  const containerID = ps.toString().trim();
  if (containerID === '') throw new Error('api container is not running');
  const networks = execFileSync(
    'docker',
    ['inspect', '-f', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', containerID],
    { stdio: 'pipe' },
  )
    .toString()
    .trim()
    .split(' ');
  const network = networks[0];
  if (network == null || network === '') throw new Error('api container has no compose network');

  const name = `tanzin-e2e-holder-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const child = spawn(
    'docker',
    [
      'run', '--rm', '--name', name, '--network', network, 'curlimages/curl:8.17.0',
      '--limit-rate', '10k', '--max-time', String(maxSeconds), '-sS', '-o', '/dev/null',
      // loginViaApi already returns the full name=value cookie pair.
      '-H', `Cookie: ${cookie}`,
      `http://api:8080/api/v1/media/tracks/${trackId}?quality=standard`,
    ],
    { stdio: 'ignore' },
  );
  child.unref();
  return () => {
    try {
      execFileSync('docker', ['rm', '-f', name], { stdio: 'pipe' });
    } catch {
      // Already gone (self-terminated at --max-time).
    }
  };
}
