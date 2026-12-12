/**
 * A blocked card stays where it is until somebody unblocks it.
 *
 * The blocked flag was a mark and nothing more. On 2026-12-11 a ChalkUp card, CHA-25, was
 * blocked by its own Spec worker nineteen seconds into Spec, with a blocked-reason: line
 * saying why: the work it described had no promise to elaborate. The worker exited 0, as
 * its instructions tell it to, and the daemon advanced the card out of Spec anyway, then
 * out of Build and out of Gate, and it arrived in Review still blocked and with nothing
 * built. The flag's only force was the red border the board draws round it.
 *
 * So the daemon's own legs read the flag now. Two paths move a card without a hand:
 * a worker's exit advancing it to the next phase, and the WIP drain moving a queued card
 * into a column that has room. Both ask this before they move one.
 *
 * A hand is not stopped. A person dragging a blocked card has seen the red border and
 * chosen to, and that is the same rule the description route keeps for a hand.
 */

/** Whether the daemon must leave this card where it stands rather than advance it. */
export function isHeldByBlock(ticket: { blocked?: boolean | null } | null | undefined): boolean {
  return Boolean(ticket?.blocked);
}
