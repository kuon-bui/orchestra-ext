// The board's JCEF page in the IntelliJ sandbox, over the Chrome DevTools Protocol (`ide.browser.jcef.debug.port`).
import net from 'node:net';
import { chromium } from 'playwright';

/** The board's URL in the plugin (BoardResources.kt: `http://orchestra.localhost/…?host=intellij`). */
export const BOARD_URL_PREFIX = 'http://orchestra.localhost/';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A TCP port that was free a moment ago, for the JCEF debug port. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Waits for the CDP endpoint, connects Playwright to it and returns the board page once it shows the board
 * (`[data-testid="newTaskButton"]`). `alive()` is checked on every poll so a dead IDE fails fast.
 *
 * @param {number} port
 * @param {{ timeoutMs?: number; alive?: () => boolean; log?: (msg: string) => void }} [o]
 * @returns {Promise<{ browser: import('playwright').Browser; page: import('playwright').Page }>}
 */
export async function connectBoard(port, o = {}) {
  const deadline = Date.now() + (o.timeoutMs ?? 10 * 60_000);
  const endpoint = `http://127.0.0.1:${port}`;
  let lastError = 'no CDP endpoint yet';
  while (Date.now() < deadline) {
    if (o.alive && !o.alive()) throw new Error('the IntelliJ sandbox exited before the board came up');
    try {
      const res = await fetch(`${endpoint}/json/version`);
      if (res.ok) break;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await sleep(2_000);
  }
  if (Date.now() >= deadline) throw new Error(`JCEF CDP endpoint ${endpoint} did not come up: ${lastError}`);
  o.log?.(`JCEF CDP endpoint up at ${endpoint}`);

  const browser = await chromium.connectOverCDP(endpoint, { timeout: 60_000 });
  // The board page shows within seconds of the endpoint: a bounded wait, with what CDP and Playwright see, instead of
  // waiting for the whole deadline when Playwright never lists it (seen with a second JCEF page open).
  const boardDeadline = Math.min(deadline, Date.now() + 2 * 60_000);
  let lastReport = Date.now();
  while (Date.now() < boardDeadline) {
    if (Date.now() - lastReport > 15_000) {
      lastReport = Date.now();
      const seen = browser.contexts().flatMap((c) => c.pages().map((p) => p.url()));
      o.log?.(`Still waiting for the board page; Playwright sees ${JSON.stringify(seen)}`);
    }
    if (o.alive && !o.alive()) throw new Error('the IntelliJ sandbox exited before the board came up');
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (!page.url().startsWith(BOARD_URL_PREFIX)) continue;
        const ready = await page
          .locator('[data-testid="newTaskButton"]')
          .count()
          .catch(() => 0);
        if (ready > 0) return { browser, page };
      }
    }
    await sleep(1_000);
  }
  const urls = browser.contexts().flatMap((c) => c.pages().map((p) => p.url()));
  const targets = await fetch(`${endpoint}/json`)
    .then((r) => r.json())
    .then((list) => list.map((t) => `${t.type} ${t.url}`))
    .catch((err) => [`(no /json: ${err instanceof Error ? err.message : err})`]);
  throw new Error(`no board page on ${endpoint} (Playwright pages: ${JSON.stringify(urls)}; CDP targets: ${JSON.stringify(targets)})`);
}
