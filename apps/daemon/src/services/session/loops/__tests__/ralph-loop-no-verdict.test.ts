import { describe, it } from "node:test";
import assert from "node:assert";

import { handleAgentCompletion } from "../ralph-loop.js";
import type { RalphLoopWorker } from "../../../../types/template.types.js";
import type { RalphLoopState } from "../../../../types/orchestration.types.js";

/**
 * A reviewer that docks no verdict does not pass the card.
 *
 * Before this fix the daemon handed the loop `{ approved: exitCode === 0 }` whenever the
 * verdict map was empty, so the claude process's own exit code stood in for the answer
 * the loop exists to collect. A Gate runner that ran a red gate, reported it in prose and
 * exited normally exited 0, and the card was approved. It happened: on CHA-22 neither
 * runner ever called ralph_loop_dock, and the card walked Build and Gate anyway.
 *
 * The absence of a verdict is now its own result, "noVerdict", and it ends the loop
 * rather than iterating: a reviewer that could not post one will not post one on the next
 * attempt, and spending the attempts to arrive at the same place only hides the reason.
 */

const gateLoop: RalphLoopWorker = {
  id: "gate-loop",
  type: "ralphLoop",
  maxAttempts: 1,
  workers: [{ id: "gate-runner", type: "agent", source: "agents/runner.md" }],
};

const buildLoop: RalphLoopWorker = {
  id: "build-loop",
  type: "ralphLoop",
  maxAttempts: 3,
  workers: [
    { id: "builder", type: "agent", source: "agents/build.md" },
    { id: "build-runner", type: "agent", source: "agents/runner.md" },
  ],
};

function state(id: string, iteration: number, workerIndex: number): RalphLoopState {
  return { id, type: "ralphLoop", iteration, workerIndex, activeWorker: null };
}

describe("a ralph loop with no verdict", () => {
  it("ends in noVerdict when the last worker docks nothing", () => {
    const before = state("gate-loop", 1, 0);
    const { nextState, result } = handleAgentCompletion(gateLoop, before, 0, null);

    assert.strictEqual(result.status, "noVerdict");
    assert.strictEqual(nextState.iteration, 1, "a missing verdict does not spend an attempt");
    assert.strictEqual(nextState.workerIndex, 0);
  });

  it("ends in noVerdict in the Build column too", () => {
    // The builder is worker 0 and the build-runner is the last worker, so the Build loop
    // is judged exactly as the Gate's is: same line, same answer.
    const { result } = handleAgentCompletion(buildLoop, state("build-loop", 1, 1), 0, null);

    assert.strictEqual(result.status, "noVerdict");
  });

  it("advances mid-iteration when a worker that owes no verdict docks nothing", () => {
    // The builder's verdict is read from the map and discarded unread; only the last
    // worker in an iteration is asked for one. This is today's behavior and stays.
    const { nextState, result } = handleAgentCompletion(buildLoop, state("build-loop", 1, 0), 0, null);

    assert.strictEqual(result.status, "continue");
    assert.strictEqual(result.nextWorkerIndex, 1);
    assert.strictEqual(nextState.workerIndex, 1);
  });
});

describe("a ralph loop with a verdict, unchanged", () => {
  it("approves on an approved verdict", () => {
    const { result } = handleAgentCompletion(gateLoop, state("gate-loop", 1, 0), 0, {
      approved: true,
    });

    assert.strictEqual(result.status, "approved");
  });

  it("blocks at maxAttempts on a rejected verdict", () => {
    const { result } = handleAgentCompletion(gateLoop, state("gate-loop", 1, 0), 0, {
      approved: false,
      feedback: "verdict: RED, exit 1",
    });

    assert.strictEqual(result.status, "maxAttempts");
  });

  it("iterates on a rejected verdict with attempts left", () => {
    const { nextState, result } = handleAgentCompletion(buildLoop, state("build-loop", 1, 1), 0, {
      approved: false,
      feedback: "two tests red",
    });

    assert.strictEqual(result.status, "continue");
    assert.strictEqual(result.nextIteration, 2);
    assert.strictEqual(nextState.iteration, 2);
    assert.strictEqual(nextState.workerIndex, 0);
  });

  it("treats a nonzero exit as a revision, verdict or no verdict", () => {
    const withNone = handleAgentCompletion(buildLoop, state("build-loop", 1, 1), 1, null);
    assert.strictEqual(withNone.result.status, "continue");
    assert.strictEqual(withNone.result.nextIteration, 2);

    const atTheLimit = handleAgentCompletion(gateLoop, state("gate-loop", 1, 0), 1, null);
    assert.strictEqual(atTheLimit.result.status, "maxAttempts");
  });
});
