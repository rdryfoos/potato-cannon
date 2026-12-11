import { describe, it, beforeEach, mock } from "node:test";
import assert from "node:assert";

import type { TicketPhase } from "../../../types/ticket.types.js";
import type { Phase } from "../../../types/template.types.js";
import type { OrchestrationState } from "../../../types/orchestration.types.js";

/**
 * An approval of an empty branch blocks the card instead of completing the loop.
 *
 * Reproduced on the Mini on 2026-12-11 with ChalkUp's CHA-25: its Build loop and its Gate
 * loop both docked approved on a branch with zero commits beyond main, because each
 * reviewer judged the project's suite and the suite passes where nothing has changed.
 * The unit beside this one (empty-branch.test.ts) asserts the count and the rule; this
 * asserts what the executor does with them. No database is initialised in this process,
 * so the stores the path touches are mocked, as in no-verdict-blocks.test.ts, and the
 * count is injected.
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

function phaseNamed(name: string, requiresWorktree: boolean): Phase {
  return {
    id: name,
    name,
    description: "A column with a loop",
    requiresWorktree,
    workers: [
      {
        id: `${name.toLowerCase()}-loop`,
        type: "ralphLoop",
        maxAttempts: 3,
        workers: [{ id: `${name.toLowerCase()}-runner`, type: "agent", source: "agents/runner.md" }],
      },
    ],
    transitions: { next: "Review" },
  };
}

let currentState: OrchestrationState;
const blocked: Array<{ ticketId: string; reason: string }> = [];
const advanced: string[] = [];
const countCalls: string[] = [];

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

function approve(phase: Phase, counted: { base: string; count: number } | null) {
  currentState = {
    phaseId: phase.name,
    workerIndex: 0,
    activeWorker: {
      id: (phase.workers[0] as { id: string }).id,
      type: "ralphLoop",
      iteration: 1,
      workerIndex: 0,
      activeWorker: null,
    },
    updatedAt: new Date().toISOString(),
  };
  return handleAgentCompletion(
    "proj",
    "CHA-25",
    phase.name as TicketPhase,
    "/tmp/project",
    0,
    "agents/runner.md",
    { approved: true, feedback: "7 tests: green, exit 0" },
    callbacks(),
    {
      getCurrentPhase: async () => phase.name as TicketPhase,
      readQuestion: () => null,
      getPhaseConfig: async () => phase,
      countCardCommits: (_projectPath: string, ticketId: string) => {
        countCalls.push(ticketId);
        return counted;
      },
    }
  );
}

describe("a loop that approves a branch with no commits beyond its base", () => {
  beforeEach(() => {
    blocked.length = 0;
    advanced.length = 0;
    savedStates.length = 0;
    feedbackStatuses.length = 0;
    countCalls.length = 0;
  });

  it("blocks the card in Build, naming the loop and the base, and completes nothing", async () => {
    await approve(phaseNamed("Build", true), { base: "main", count: 0 });

    assert.strictEqual(blocked.length, 1, "the card is blocked exactly once");
    assert.strictEqual(blocked[0].ticketId, "CHA-25");
    assert.strictEqual(
      blocked[0].reason,
      'Ralph loop "build-loop" approved a branch with no commits beyond main'
    );
    assert.deepStrictEqual(advanced, [], "no phase completes and nothing is spawned");
    assert.deepStrictEqual(savedStates, [], "a blocked card saves no new worker state");
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "empty_branch" }]);
  });

  it("blocks the card in Gate the same way", async () => {
    await approve(phaseNamed("Gate", true), { base: "main", count: 0 });

    assert.strictEqual(blocked.length, 1);
    assert.match(blocked[0].reason, /"gate-loop" approved a branch with no commits beyond main/);
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "empty_branch" }]);
  });

  it("lets the approval stand when the branch holds work", async () => {
    await approve(phaseNamed("Build", true), { base: "main", count: 2 });

    assert.deepStrictEqual(blocked, []);
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "approved" }]);
  });

  it("lets the approval stand when the branch cannot be counted", async () => {
    await approve(phaseNamed("Build", true), null);

    assert.deepStrictEqual(blocked, []);
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "approved" }]);
  });

  it("does not count at all in a phase that works without a worktree", async () => {
    await approve(phaseNamed("Refinement", false), { base: "main", count: 0 });

    assert.deepStrictEqual(blocked, []);
    assert.deepStrictEqual(countCalls, [], "the count is never asked for");
    assert.deepStrictEqual(feedbackStatuses, [{ id: "fb-1", status: "approved" }]);
  });
});
