// src/services/session/loops/ralph-loop.ts

import type { RalphLoopWorker, Worker } from "../../../types/template.types.js";
import type { RalphLoopState, WorkerState } from "../../../types/orchestration.types.js";
import { createRalphLoopState } from "../worker-state.js";

export interface RalphLoopResult {
  status: "continue" | "approved" | "maxAttempts" | "noVerdict";
  nextWorkerIndex?: number;
  nextIteration?: number;
}

/**
 * Initialize ralph loop state
 */
export function initRalphLoop(worker: RalphLoopWorker): RalphLoopState {
  return createRalphLoopState(worker.id, worker.maxAttempts);
}

/**
 * Get the current worker to execute in the ralph loop
 */
export function getCurrentWorker(
  worker: RalphLoopWorker,
  state: RalphLoopState
): Worker | null {
  if (state.workerIndex >= worker.workers.length) {
    return null;
  }
  return worker.workers[state.workerIndex];
}

/**
 * Handle agent completion within ralph loop
 * Returns next action based on ralph_loop_dock verdict
 *
 * A null verdict means the reviewer never docked one. That is not an approval and it is
 * not a rejection: it is the absence of the answer the loop exists to collect, and it
 * ends the loop in "noVerdict" so the card blocks where it stands. It used to arrive here
 * as { approved: exitCode === 0 }, which read the claude process's own exit code in place
 * of a verdict, so a reviewer that ran a red check, said so in prose and exited normally
 * passed the card.
 */
export function handleAgentCompletion(
  worker: RalphLoopWorker,
  state: RalphLoopState,
  exitCode: number,
  verdict: { approved: boolean; feedback?: string } | null
): { nextState: RalphLoopState; result: RalphLoopResult } {
  // Agent failed
  if (exitCode !== 0) {
    // Treat as revision needed, restart iteration
    if (state.iteration >= worker.maxAttempts) {
      return {
        nextState: state,
        result: { status: "maxAttempts" },
      };
    }
    return {
      nextState: {
        ...state,
        iteration: state.iteration + 1,
        workerIndex: 0,
        activeWorker: null,
      },
      result: { status: "continue", nextWorkerIndex: 0, nextIteration: state.iteration + 1 },
    };
  }

  // Check if more workers in this iteration
  const nextWorkerIndex = state.workerIndex + 1;
  if (nextWorkerIndex < worker.workers.length) {
    return {
      nextState: {
        ...state,
        workerIndex: nextWorkerIndex,
        activeWorker: null,
      },
      result: { status: "continue", nextWorkerIndex },
    };
  }

  // All workers completed for this iteration - a verdict is owed
  if (!verdict) {
    return {
      nextState: state,
      result: { status: "noVerdict" },
    };
  }

  // All workers completed for this iteration - check verdict
  if (verdict.approved) {
    return {
      nextState: state,
      result: { status: "approved" },
    };
  }

  // Revision needed - check max attempts
  if (state.iteration >= worker.maxAttempts) {
    return {
      nextState: state,
      result: { status: "maxAttempts" },
    };
  }

  // Start next iteration
  return {
    nextState: {
      ...state,
      iteration: state.iteration + 1,
      workerIndex: 0,
      activeWorker: null,
    },
    result: { status: "continue", nextWorkerIndex: 0, nextIteration: state.iteration + 1 },
  };
}
