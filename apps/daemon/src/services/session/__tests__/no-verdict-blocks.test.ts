import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";

import type { TicketPhase } from "../../../types/ticket.types.js";
import type { Phase } from "../../../types/template.types.js";
import type { OrchestrationState } from "../../../types/orchestration.types.js";

/**
 * The card blocks when the Gate's runner docks no verdict.
 *
 * The unit above this one (loops/__tests__/ralph-loop-no-verdict.test.ts) asserts the
 * decision; this one asserts what the executor does with it: the ticket is blocked, with
 * the loop named, and the phase is not advanced. No database is initialised in this test
 * process, so the stores the path touches are mocked and the rest is injected.
 */

const savedStates: OrchestrationState[] = [];
const feedbackStatuses: Array<{ id: string; status: string }> = [];

mock.module("../worker-state.js", {
  namedExports: {
    getWorkerState: async () => currentState,
    saveWorkerState: async (_p: string, _t: string, state: OrchestrationState) => {
      savedStates.push(state);
    },
    initWorkerState: () => {
      throw new Error("initWorkerState must not run on a completion");
    },
    clearWorkerState: async () => {},
    createAgentState: (id: string) => ({ id, type: "agent" }),
    createRalphLoopState: (id: string) => ({ id, type: "ralphLoop", iteration: 1, workerIndex: 0, activeWorker: null }),
    createTaskLoopState: () => {
      throw new Error("createTaskLoopState must not run in this test");
    },
    prepareForRecovery: (s: OrchestrationState) => s,
  },
});

mock.module("../ticket-logger.js", {
  namedExports: {
    logToDaemon: async () => {},
    savePrompt: async () => {},
    closeTicketLogger: () => {},
  },
});

mock.module("../../../stores/ralph-feedback.store.js", {
  namedExports: {
    createRalphFeedback: () => null,
    getRalphFeedback: () => null,
    getRalphFeedbackForLoop: () => ({ id: "fb-1" }),
    updateRalphFeedbackStatus: (id: string, status: string) => {
      feedbackStatuses.push({ id, status });
      return null;
    },
    deleteRalphFeedback: () => false,
    addRalphIteration: () => null,
    getRalphIterations: () => [],
    getLatestRalphIteration: () => null,
    deleteRalphFeedbackForPhases: () => 0,
    createRalphFeedbackStore: () => {
      throw new Error("createRalphFeedbackStore must not run in this test");
    },
  },
});

const { handleAgentCompletion } = await import("../worker-executor.js");

const gatePhase: Phase = {
  id: "Gate",
  name: "Gate",
  description: "Machine column",
  requiresWorktree: true,
  workers: [
    {
      id: "gate-loop",
      type: "ralphLoop",
      maxAttempts: 1,
      workers: [{ id: "gate-runner", type: "agent", source: "agents/runner.md" }],
    },
  ],
  transitions: { next: "Review" },
};

let currentState: OrchestrationState;

const blocked: Array<{ ticketId: string; reason: string }> = [];
const advanced: string[] = [];

function callbacks() {
  return {
    spawnAgent: async () => {
      advanced.push("spawnAgent");
      return "sess_none";
    },
    spawnAnswerBot: async () => {
      advanced.push("spawnAnswerBot");
    },
    onPhaseComplete: async () => {
      advanced.push("onPhaseComplete");
    },
    onTicketBlocked: async (_projectId: string, ticketId: string, reason: string) => {
      blocked.push({ ticketId, reason });
    },
  };
}

function completion(verdict: { approved: boolean; feedback?: string } | null) {
  return handleAgentCompletion(
    "proj",
    "CHA-99",
    "Gate" as TicketPhase,
    "/tmp/project",
    0,
    "agents/runner.md",
    verdict,
    callbacks(),
    {
      getCurrentPhase: async () => "Gate" as TicketPhase,
      readQuestion: () => null,
      getPhaseConfig: async () => gatePhase,
    }
  );
}

describe("a Gate whose runner docked no verdict", () => {
  beforeEach(() => {
    blocked.length = 0;
    advanced.length = 0;
    savedStates.length = 0;
    feedbackStatuses.length = 0;
    currentState = {
      phaseId: "Gate",
      workerIndex: 0,
      activeWorker: { id: "gate-loop", type: "ralphLoop", iteration: 1, workerIndex: 0, activeWorker: null },
      updatedAt: new Date().toISOString(),
    };
  });

  it("blocks the card, names the loop, and advances nothing", async () => {
    await completion(null);

    assert.strictEqual(blocked.length, 1, "the card is blocked exactly once");
    assert.strictEqual(blocked[0].ticketId, "CHA-99");
    assert.match(blocked[0].reason, /gate-loop/);
    assert.match(blocked[0].reason, /without a verdict/);
    assert.deepStrictEqual(advanced, [], "nothing is spawned and no phase completes");
    assert.deepStrictEqual(savedStates, [], "a blocked card saves no new worker state");
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "no_verdict" }]);
  });

  it("does not block when the runner docked an approval", async () => {
    await completion({ approved: true });

    assert.deepStrictEqual(blocked, [], "an approved verdict blocks nothing");
    assert.strictEqual(feedbackStatuses[0]?.status, "approved");
  });

  it("blocks with the max-attempts reason when the runner docked a rejection", async () => {
    // maxAttempts is 1 for the Gate's loop, so a rejection exhausts it. The reason has
    // to differ from the no-verdict one: one says the gate said no, the other says the
    // gate said nothing.
    await completion({ approved: false, feedback: "verdict: RED, exit 1" });

    assert.strictEqual(blocked.length, 1);
    assert.match(blocked[0].reason, /exceeded max attempts/);
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "max_attempts" }]);
  });
});
