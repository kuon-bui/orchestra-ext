// Decisions of the G3 driver (run-g3.mjs) that do not need an IDE, kept here so they can be unit-tested. The retry
// and resume rules are G2's (scripts/g2/driver-logic.mjs).

/**
 * Did VS Code show the task created in IntelliJ, and its state changes, without a reload (criterion shared-board)?
 * `states` are the states the driver read from the task card on the VS Code board, in order, from the first time
 * the card showed; `timeOriginAtStart`/`AtEnd` are `performance.timeOrigin` of the board webview before the task was
 * created and at the end, which changes when the webview reloads.
 *
 * @param {{ timeOriginAtStart?: number; timeOriginAtEnd?: number; states: string[] }} watch
 */
export function liveUpdateSeen(watch) {
  const noReload = watch.timeOriginAtStart !== undefined && watch.timeOriginAtStart === watch.timeOriginAtEnd;
  return noReload && new Set(watch.states).size >= 2;
}

/**
 * Clicks "Allow once" on the IntelliJ board. The question shows on every board, so someone may answer it elsewhere
 * (seen in a real run: answered in VS Code) between the driver seeing it and clicking: then the button is gone and
 * the click times out. That is reported as `gone` (the driver logs it and carries on; criterion intellij-permissions
 * grades who answered), and any other failed click is rethrown.
 *
 * @param {{ click: () => Promise<void>; stillShown: () => Promise<boolean> }} o
 * @returns {Promise<'answered' | 'gone'>}
 */
export async function clickPermission(o) {
  try {
    await o.click();
    return 'answered';
  } catch (err) {
    if (!(await o.stillShown())) return 'gone';
    throw err;
  }
}
