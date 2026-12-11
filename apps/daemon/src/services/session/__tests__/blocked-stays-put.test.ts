// First import, and it must stay first: this suite opens a real database, and this points
// the Cannon's home at a directory of its own so the live installation's board is never
// opened (stores/__tests__/helpers/test-home.ts says why it has to be a module).
import { TEST_HOME, removeTestHome } from "../../../stores/__tests__/helpers/test-home.js";

import { describe, it, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert";
import { EventEmitter } from "node:events";

import type { TicketPhase } from "../../../types/ticket.types.js";

/**
 * A blocked card stays in the phase it was blocked in.
 *
 * Reproduced on the Mini on 2026-12-11 with ChalkUp's CHA-25: its Spec worker set the
 * blocked flag nineteen seconds in, with a blocked-reason: line, and exited 0; the daemon
 * advanced it out of Spec, Build and Gate, and it reached Review blocked and with nothing
 * built. The rule is blocked-holds.ts; these assert the two places the daemon moves a card
 * on its own legs ask it.
 *
 * getNextEnabledPhase is the first thing the transition reads after its guards, so whether
 * it was reached is whether the card would have moved. The module is replaced to count the
 * calls and answer "no next phase", which ends an unguarded transition without a template.
 */

const nextPhaseCalls: Array<{ projectId: string; phase: string }> = [];

mock.module("../phase-config.js", {
  namedExports: {
    orderedPhases: async () => [],
    isPhaseAutomated: async () => false,
    getPhaseConfig: async () => null,
    getNextPhase: async () => null,
    resolveTargetPhase: async (_p: string, phase: string) => phase,
    getNextEnabledPhase: async (projectId: string, phase: string) => {
      nextPhaseCalls.push({ projectId, phase });
      return null;
    },
    phaseRequiresWorktree: async () => false,
  },
});

const { isHeldByBlock } = await import("../blocked-holds.js");
const { SessionService } = await import("../session.service.js");
const { initDatabase, getDatabase } = await import("../../../stores/db.js");

type Transition = (
  projectId: string,
  ticketId: string,
  completedPhase: TicketPhase,
  projectPath: string
) => Promise<void>;

function transitionOf(service: InstanceType<typeof SessionService>): Transition {
  // Private on the class, and the path under test: a worker's exit reaches it through
  // the executor's callbacks, and this calls it the way they do.
  const fn = (service as unknown as { handlePhaseTransition: Transition }).handlePhaseTransition;
  return fn.bind(service);
}

function phaseOf(ticketId: string): string {
  const row = getDatabase()
    .prepare("SELECT phase FROM tickets WHERE id = ?")
    .get(ticketId) as { phase: string };
  return row.phase;
}

describe("isHeldByBlock", () => {
  it("holds a blocked card", () => {
    assert.strictEqual(isHeldByBlock({ blocked: true }), true);
  });

  it("does not hold a card that is not blocked", () => {
    assert.strictEqual(isHeldByBlock({ blocked: false }), false);
    assert.strictEqual(isHeldByBlock({}), false);
  });

  it("does not hold on no evidence", () => {
    // An unreadable ticket is not evidence of a block, the same reasoning the stale
    // guard gives: refusing on nothing would strand every card the store cannot read.
    assert.strictEqual(isHeldByBlock(null), false);
    assert.strictEqual(isHeldByBlock(undefined), false);
  });
});

describe("a worker's exit does not advance a blocked card", () => {
  const project = "chalkup-test";
  let transition: Transition;

  before(() => {
    initDatabase();
    const file = (getDatabase() as unknown as { name: string }).name;
    assert.ok(file.startsWith(TEST_HOME), `opened ${file}, expected it under ${TEST_HOME}`);
    getDatabase()
      .prepare(
        `INSERT INTO projects (id, path, display_name, slug, registered_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(project, "/tmp/chalkup-test", "ChalkUp test", "chalkup-test", "2026-12-11T17:00:00.000Z");
    const insert = getDatabase().prepare(
      `INSERT INTO tickets (id, project_id, title, phase, created_at, updated_at, blocked, blocked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run("CHA-25", project, "Blocked by its Spec worker", "Spec",
               "2026-12-11T17:17:22.380Z", "2026-12-11T17:17:41.206Z", 1, "2026-12-11T17:17:41.206Z");
    insert.run("CHA-26", project, "Not blocked", "Spec",
               "2026-12-11T17:17:22.380Z", "2026-12-11T17:17:22.380Z", 0, null);
    transition = transitionOf(new SessionService(new EventEmitter()));
  });

  after(() => {
    removeTestHome();
  });

  beforeEach(() => {
    nextPhaseCalls.length = 0;
  });

  it("leaves a blocked card in the phase it was blocked in, and never looks for the next one", async () => {
    await transition(project, "CHA-25", "Spec" as TicketPhase, "/tmp/chalkup-test");
    assert.strictEqual(phaseOf("CHA-25"), "Spec");
    assert.deepStrictEqual(nextPhaseCalls, []);
  });

  it("carries on into the normal path for a card that is not blocked", async () => {
    // The guard must not swallow live completions: this one reaches the next-phase
    // lookup, which is the step the blocked card above never got to.
    await transition(project, "CHA-26", "Spec" as TicketPhase, "/tmp/chalkup-test");
    assert.deepStrictEqual(nextPhaseCalls, [{ projectId: project, phase: "Spec" }]);
  });

  it("lets the card go on once it is unblocked", async () => {
    getDatabase().prepare("UPDATE tickets SET blocked = 0, blocked_at = NULL WHERE id = ?").run("CHA-25");
    await transition(project, "CHA-25", "Spec" as TicketPhase, "/tmp/chalkup-test");
    assert.deepStrictEqual(nextPhaseCalls, [{ projectId: project, phase: "Spec" }]);
  });
});
