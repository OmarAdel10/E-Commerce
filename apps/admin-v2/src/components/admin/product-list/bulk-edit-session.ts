import { hasBulkEditChanges, type BulkEditBaseline, type BulkEditDraft } from "./bulk-edit-baseline";

/**
 * One row's edit session: the row the merchant received, and what they changed
 * since.
 *
 * The baseline is the row the grid showed when the merchant started editing
 * it, together with the revision that row carried. It never moves while the
 * session is open: a refetch that brings a newer row (another admin's write)
 * must not rebase the session, or the merchant's diff would be taken against
 * values they never saw. The write stays guarded by the baseline revision, so
 * the newer row is refused instead of overwritten.
 */
export interface BulkEditSession {
  /** The row the merchant received, and the revision it came from. */
  baseline: BulkEditBaseline;
  /** What the merchant typed. */
  draft: BulkEditDraft;
}

/**
 * Starts (or continues) a row's edit session.
 *
 * The first keystroke opens the session on the row the grid received. Every
 * later keystroke continues the open session: the baseline stays pinned to the
 * row the merchant received, even when the grid has since refetched a newer
 * row.
 *
 * A row the grid no longer holds (deleted, or moved to the trash, between the
 * render and the keystroke) has no session to start: the edit is ignored
 * instead of editing a row that is not there.
 *
 * @param received The row the grid received, with its revision.
 * @param patch The cell the merchant changed.
 * @param current The session already open for this row, when there is one.
 */
export const startBulkEditSession = (
  received: BulkEditBaseline | undefined,
  patch: Partial<BulkEditDraft>,
  current?: BulkEditSession,
): BulkEditSession | null => {
  if (current) return { baseline: current.baseline, draft: { ...current.draft, ...patch } };
  if (!received) return null;
  return { baseline: received, draft: { ...received.draft, ...patch } };
};

/**
 * True when the session changed something the server does not hold yet.
 *
 * @param session The row's session.
 * @param skuIds The shipped SKU ids to compare stock and weight for.
 */
export const bulkEditSessionDirty = (session: BulkEditSession, skuIds: string[]): boolean =>
  hasBulkEditChanges(session.draft, session.baseline.draft, skuIds);

/**
 * Moves the baseline forward after a write the server accepted.
 *
 * The baseline then holds the values the server holds, so a retry sends only
 * what the server still misses. The draft keeps what the merchant typed.
 *
 * @param session The row's session.
 * @param acknowledged The row values the server accepted.
 * @param revision The revision the server moved to.
 */
export const advanceBulkEditSession = (
  session: BulkEditSession,
  acknowledged: BulkEditDraft,
  revision: number,
): BulkEditSession => ({
  baseline: { draft: acknowledged, revision },
  draft: session.draft,
});
