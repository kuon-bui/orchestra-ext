// IDE and webview helpers for run-g2.mjs (Playwright `_electron`, VS Code and Antigravity IDE).
import { TESTIDS } from '../../packages/web-ui/src/testids.ts';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** CSS selector for a web-ui data-testid. */
export const tid = (id) => `[data-testid="${id}"]`;

/**
 * Walks every frame of the IDE window (the board is an iframe nested inside the webview host iframe) and
 * returns the one that renders the Orchestra board, i.e. contains `[data-testid="newTaskButton"]`.
 * Retries until `timeoutMs` (default 30 s).
 *
 * @param {import('playwright').Page} page
 * @param {number} [timeoutMs]
 * @returns {Promise<import('playwright').Frame>}
 */
export async function findOrchestraFrame(page, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const found = await frame
        .locator(tid(TESTIDS.newTaskButton))
        .count()
        .catch(() => 0);
      if (found > 0) return frame;
    }
    await sleep(250);
  }
  const frames = [];
  for (const f of page.frames()) {
    const body = await f
      .evaluate(() => document.body?.innerHTML.slice(0, 300) ?? '')
      .catch((err) => `<${err.message.split('\n')[0]}>`);
    frames.push({ url: f.url().slice(0, 100), body });
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for the Orchestra webview frame with ${tid(TESTIDS.newTaskButton)}; ` +
      `frames: ${JSON.stringify(frames)}`,
  );
}

/** Closes modal dialogs and overlays a fresh profile may show (onboarding, notifications) with Escape. */
export async function dismissOverlays(page) {
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(200);
  }
}

/**
 * Runs a workbench command through the command palette. The quick-input box is filled directly, so it does not
 * matter which part of the window (chat input, editor) had the keyboard focus. Returns false when the palette
 * did not open or the command did not show up.
 *
 * @param {import('playwright').Page} page
 * @param {string} label command palette label, e.g. "Orchestra: Open Board"
 */
export async function runPaletteCommand(page, label) {
  const widget = page.locator('.quick-input-widget');
  for (const key of ['F1', 'Control+Shift+P']) {
    await dismissOverlays(page);
    await page.keyboard.press(key);
    try {
      await widget.waitFor({ state: 'visible', timeout: 5_000 });
    } catch {
      continue;
    }
    const input = widget.locator('input').first();
    await input.fill(`>${label}`);
    const row = widget.locator('.monaco-list-row', { hasText: label }).first();
    try {
      await row.waitFor({ state: 'visible', timeout: 10_000 });
    } catch {
      await page.keyboard.press('Escape');
      continue;
    }
    // Enter runs the focused (first, best-matching) row; a mouse click on the row can be intercepted by
    // overlays some IDEs draw over the quick input (seen on Antigravity IDE).
    await input.press('Enter');
    try {
      await widget.waitFor({ state: 'hidden', timeout: 5_000 });
    } catch {
      await page.keyboard.press('Escape');
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Opens the Orchestra board (activity-bar view container `orchestra`, webview view `orchestra.board`) and returns
 * its frame. Tries the `Orchestra: Open Board` command first, then the Orchestra status bar item, which runs the
 * same command.
 *
 * @param {import('playwright').Page} page
 * @param {(msg: string) => void} log
 */
export async function openBoard(page, log) {
  const attempts = [
    async () => {
      log('Opening the board with the command palette (Orchestra: Open Board)...');
      if (!(await runPaletteCommand(page, 'Orchestra: Open Board'))) throw new Error('command not found');
    },
    async () => {
      log('Opening the board with the Orchestra status bar item...');
      await dismissOverlays(page);
      await page.locator('.statusbar-item', { hasText: 'Orchestra' }).first().click({ timeout: 10_000 });
    },
  ];
  let lastError;
  for (const attempt of attempts) {
    try {
      await attempt();
      return await findOrchestraFrame(page, 30_000);
    } catch (err) {
      lastError = err;
      log(`  failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Could not open the Orchestra board: ${lastError instanceof Error ? lastError.message : lastError}`);
}

/**
 * Looks in the IDE DOM for an open editor tab whose editor shows an `orchestra-git:` resource (the left side of
 * the diff opened by `ide.openDiff`). Monaco stores the model URI of every editor in `data-uri`. Returns the
 * tab's label and that URI, or null.
 *
 * @param {import('playwright').Page} page
 */
export async function findOrchestraGitTab(page) {
  return page.evaluate(() => {
    for (const group of document.querySelectorAll('.editor-group-container')) {
      const editor = group.querySelector('.monaco-editor[data-uri^="orchestra-git:"]');
      if (!editor) continue;
      const tab = group.querySelector('.tabs-container .tab.active') ?? group.querySelector('.title-label');
      const label = tab?.getAttribute('aria-label') || tab?.textContent?.trim() || '';
      return { label, resource: editor.getAttribute('data-uri') ?? '' };
    }
    return null;
  });
}

/** Polls `findOrchestraGitTab` until it finds the diff tab or `timeoutMs` passes. */
export async function waitForOrchestraGitTab(page, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await findOrchestraGitTab(page).catch(() => null);
    if (found) return found;
    await sleep(250);
  }
  return null;
}

/** Tab labels and editor URIs currently in the IDE DOM, for diagnostics when the diff tab is not found. */
export async function describeEditors(page) {
  return page.evaluate(() => ({
    tabs: [...document.querySelectorAll('.tabs-container .tab')].map((t) => ({
      label: t.getAttribute('aria-label'),
      active: t.classList.contains('active'),
    })),
    editors: [...document.querySelectorAll('.monaco-editor[data-uri]')].map((e) => e.getAttribute('data-uri')),
  }));
}
