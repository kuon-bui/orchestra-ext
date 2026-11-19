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
