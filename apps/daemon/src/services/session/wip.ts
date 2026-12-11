import { countTicketsInPhase, getTicket, updateTicket } from "../../stores/ticket.store.js";
import { getProjectById } from "../../stores/project.store.js";
import { getDatabase } from "../../stores/db.js";
import type Database from "better-sqlite3";
import { eventBus } from "../../utils/event-bus.js";
import { getPhaseConfig } from "./phase-config.js";
import type { SessionService } from "./index.js";

const EXCLUDED_PHASES = ["Ideas", "Done"];

/** Tracks phases currently being drained to prevent re-entrant cascades. */
const drainingPhases = new Set<string>();

export function isPhaseAtWipLimit(projectId: string, phase: string): boolean {
  if (EXCLUDED_PHASES.includes(phase)) return false;

  const project = getProjectById(projectId);
  const limit = project?.wipLimits?.[phase];
  if (!limit) return false;

  const count = countTicketsInPhase(projectId, phase);
  return count >= limit;
}

export function getWipStatus(
  projectId: string,
  phase: string
): { current: number; limit: number | null; atLimit: boolean } {
  const project = getProjectById(projectId);
  const limit = project?.wipLimits?.[phase] ?? null;
  const count = countTicketsInPhase(projectId, phase);
  return {
    current: count,
    limit,
    atLimit: limit !== null && count >= limit,
  };
}

/**
 * The queued card the drain may move into a phase that has room, or null.
 *
 * Oldest first, as before, and never a blocked one (blocked-holds.ts): a card blocked
 * while it waited in the queue stays queued until it is unblocked, and it does not hold
 * up the cards behind it, which is why it is filtered here rather than refused after
 * being picked.
 */
export function nextQueuedTicketId(
  db: Database.Database,
  projectId: string,
  phase: string
): string | null {
  const rows = db
    .prepare(
      `SELECT id FROM tickets
       WHERE project_id = ? AND pending_phase = ? AND archived = 0 AND blocked = 0
       ORDER BY updated_at ASC
       LIMIT 1`
    )
    .all(projectId, phase) as { id: string }[];
  return rows.length === 0 ? null : rows[0].id;
}

export function setupWipDrainListener(sessionService: SessionService): void {
  eventBus.on(
    "ticket:moved",
    async (data: { projectId: string; ticketId: string; from: string; to: string }) => {
      const { projectId, from: departedPhase } = data;

      // Re-entrancy guard: draining a pending ticket emits ticket:moved,
      // which would trigger this handler again. Skip if already draining.
      const drainKey = `${projectId}:${departedPhase}`;
      if (drainingPhases.has(drainKey)) return;

      const project = getProjectById(projectId);
      const limit = project?.wipLimits?.[departedPhase];
      if (!limit) return;

      const pendingTicketId = nextQueuedTicketId(getDatabase(), projectId, departedPhase);
      if (!pendingTicketId) return;

      const currentCount = countTicketsInPhase(projectId, departedPhase);
      if (currentCount >= limit) return;

      const pendingTicket = getTicket(projectId, pendingTicketId);
      const oldPhase = pendingTicket.phase;

      console.log(
        `[wipDrain] Space opened in ${departedPhase}, advancing ticket ${pendingTicketId}`
      );

      drainingPhases.add(drainKey);
      try {
        const ticket = await updateTicket(projectId, pendingTicketId, {
          phase: departedPhase,
          pendingPhase: null,
        });

        eventBus.emit("ticket:updated", { projectId, ticket });
        eventBus.emit("ticket:moved", {
          projectId,
          ticketId: pendingTicketId,
          from: oldPhase,
          to: departedPhase,
        });

        const phaseConfig = await getPhaseConfig(projectId, departedPhase);
        if (phaseConfig?.workers && phaseConfig.workers.length > 0) {
          if (project?.path) {
            sessionService
              .spawnForTicket(projectId, pendingTicketId, departedPhase, project.path)
              .catch((error: Error) => {
                console.error(
                  `[wipDrain] Failed to spawn session for ${pendingTicketId}: ${error.message}`
                );
              });
          }
        }
      } finally {
        drainingPhases.delete(drainKey);
      }
    }
  );
}
