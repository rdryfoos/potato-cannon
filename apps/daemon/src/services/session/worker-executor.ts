// src/services/session/worker-executor.ts

import type { TicketPhase } from "../../types/ticket.types.js";
import type {
  Phase,
  Worker,
  AgentWorker,
  AnswerBotWorker,
  RalphLoopWorker,
  TaskLoopWorker,
} from "../../types/template.types.js";
import {
  isAgentWorker,
  isAnswerBotWorker,
  isRalphLoopWorker,
  isTaskLoopWorker,
} from "../../types/template.types.js";
import type {
  OrchestrationState,
  WorkerState,
  RalphLoopState,
  TaskLoopState,
  TaskContext,
} from "../../types/orchestration.types.js";
import {
  getWorkerState,
  saveWorkerState,
  initWorkerState,
  clearWorkerState,
  createAgentState,
  prepareForRecovery,
} from "./worker-state.js";
import {
  initRalphLoop,
  handleAgentCompletion as handleRalphLoopAgentCompletion,
} from "./loops/ralph-loop.js";
import {
  initTaskLoop,
  getNextTask,
  startTask,
  advanceWorkerIndex,
  handleTaskWorkersComplete,
  buildTaskContext,
} from "./loops/task-loop.js";
import { getPhaseConfig, getNextEnabledPhase, isPhaseAutomated } from "./phase-config.js";
import { updateTicket } from "../../stores/ticket.store.js";
import { readQuestion, clearQuestion } from "../../stores/chat.store.js";
import type { PendingQuestion } from "../../stores/chat.store.js";
import { updateTaskStatus } from "../../stores/task.store.js";
import { logToDaemon } from "./ticket-logger.js";
import { cardCommitCount, emptyBranchRefusal, type EmptyBranchCheck } from "./empty-branch.js";
import {
  createRalphFeedback,
  addRalphIteration,
  updateRalphFeedbackStatus,
  getRalphFeedbackForLoop,
} from "../../stores/ralph-feedback.store.js";

/**
 * Filter out answerBot workers from sequential execution.
 * AnswerBot workers are metadata — they are not executed sequentially
 * but rather spawned on-demand when a pending question is detected.
 */
function getExecutableWorkers(workers: Worker[]): Worker[] {
  return workers.filter(w => !isAnswerBotWorker(w));
}

/**
 * Find the answerBot worker in a phase's workers array, if present.
 */
function getAnswerBotForPhase(phaseConfig: Phase): AnswerBotWorker | null {
  const answerBot = phaseConfig.workers.find(w => isAnswerBotWorker(w));
  return answerBot ? (answerBot as AnswerBotWorker) : null;
}

/**
 * Callbacks for spawning sessions and handling transitions
 */
export interface ExecutorCallbacks {
  spawnAgent: (
    projectId: string,
    ticketId: string,
    phase: TicketPhase,
    projectPath: string,
    agentWorker: AgentWorker,
    taskContext?: TaskContext,
    ralphContext?: { phaseId: string; ralphLoopId: string; taskId: string | null }
  ) => Promise<string>;
  spawnAnswerBot: (
    projectId: string,
    ticketId: string,
    phase: TicketPhase,
    projectPath: string,
    answerBotWorker: AnswerBotWorker,
    pendingQuestion: PendingQuestion,
  ) => Promise<void>;
  onPhaseComplete: (
    projectId: string,
    ticketId: string,
    phase: TicketPhase,
    projectPath: string
  ) => Promise<void>;
  onTicketBlocked: (
    projectId: string,
    ticketId: string,
    reason: string
  ) => Promise<void>;
}

/**
 * Count taskLoops in a worker tree (for validation)
 */
function countTaskLoops(workers: Worker[]): number {
  let count = 0;
  for (const worker of workers) {
    if (isTaskLoopWorker(worker)) {
      count++;
    }
    if (isRalphLoopWorker(worker) || isTaskLoopWorker(worker)) {
      count += countTaskLoops(worker.workers);
    }
  }
  return count;
}

/**
 * Find taskLoop state by walking down the state tree
 * Used to get task context for nested agents (e.g., taskLoop > ralphLoop > agent)
 */
function findTaskLoopInState(workerState: WorkerState | null): TaskLoopState | null {
  if (!workerState) return null;

  if (workerState.type === "taskLoop") {
    return workerState as TaskLoopState;
  }

  if (workerState.type === "ralphLoop") {
    const ralphState = workerState as RalphLoopState;
    return findTaskLoopInState(ralphState.activeWorker);
  }

  return null;
}

/**
 * Get active task ID from state if inside a task loop
 */
function getActiveTaskId(state: OrchestrationState): string | null {
  if (!state.activeWorker) return null;
  if (state.activeWorker.type === "taskLoop") {
    return (state.activeWorker as TaskLoopState).currentTaskId;
  }
  return null;
}

/**
 * Get ralph context from state if inside a ralph loop
 * Used to inject previous feedback into agent prompts
 */
function getRalphContext(
  state: OrchestrationState,
  phase: string
): { phaseId: string; ralphLoopId: string; taskId: string | null } | undefined {
  if (!state.activeWorker) return undefined;

  // Direct ralph loop
  if (state.activeWorker.type === "ralphLoop") {
    return {
      phaseId: phase,
      ralphLoopId: state.activeWorker.id,
      taskId: null,
    };
  }

  // Ralph loop nested in task loop
  if (state.activeWorker.type === "taskLoop") {
    const taskState = state.activeWorker as TaskLoopState;
    if (taskState.activeWorker?.type === "ralphLoop") {
      return {
        phaseId: phase,
        ralphLoopId: taskState.activeWorker.id,
        taskId: taskState.currentTaskId,
      };
    }
  }

  return undefined;
}

/**
 * Validate phase has at most one taskLoop
 */
export function validatePhaseWorkers(phase: Phase): void {
  const taskLoopCount = countTaskLoops(phase.workers);
  if (taskLoopCount > 1) {
    throw new Error(`Phase "${phase.id}" has ${taskLoopCount} taskLoops, maximum is 1`);
  }
}

/**
 * Get the current worker to execute based on state
 */
function getCurrentWorker(
  workers: Worker[],
  state: OrchestrationState
): { worker: Worker; path: string[] } | null {
  const executable = getExecutableWorkers(workers);
  if (state.workerIndex >= executable.length) {
    return null;
  }

  const topWorker = executable[state.workerIndex];

  if (!state.activeWorker) {
    return { worker: topWorker, path: [topWorker.id] };
  }

  // Traverse into active worker
  return getNestedCurrentWorker(topWorker, state.activeWorker, [topWorker.id]);
}

function getNestedCurrentWorker(
  worker: Worker,
  activeState: WorkerState,
  path: string[]
): { worker: Worker; path: string[] } | null {
  if (isAgentWorker(worker)) {
    return { worker, path };
  }

  if (isRalphLoopWorker(worker) && activeState.type === "ralphLoop") {
    const ralphState = activeState as RalphLoopState;
    if (!ralphState.activeWorker) {
      const currentWorker = worker.workers[ralphState.workerIndex];
      if (currentWorker) {
        return { worker: currentWorker, path: [...path, currentWorker.id] };
      }
      return null;
    }
    const nestedWorker = worker.workers[ralphState.workerIndex];
    return getNestedCurrentWorker(nestedWorker, ralphState.activeWorker, [...path, nestedWorker.id]);
  }

  if (isTaskLoopWorker(worker) && activeState.type === "taskLoop") {
    const taskState = activeState as TaskLoopState;
    if (!taskState.activeWorker) {
      // Return current worker based on workerIndex
      const currentWorker = worker.workers[taskState.workerIndex];
      if (currentWorker) {
        return { worker: currentWorker, path: [...path, currentWorker.id] };
      }
      return null;
    }
    // Find nested active worker using workerIndex
    const nestedWorker = worker.workers[taskState.workerIndex];
    if (nestedWorker && nestedWorker.id === taskState.activeWorker.id) {
      return getNestedCurrentWorker(nestedWorker, taskState.activeWorker, [...path, nestedWorker.id]);
    }
  }

  return null;
}

/**
 * Start execution of a phase
 */
export async function startPhase(
  projectId: string,
  ticketId: string,
  phase: TicketPhase,
  projectPath: string,
  callbacks: ExecutorCallbacks
): Promise<string | null> {
  const phaseConfig = await getPhaseConfig(projectId, phase);
  if (!phaseConfig) {
    console.log(`[WorkerExecutor] No phase config for ${phase}`);
    return null;
  }

  // Clear any stale pending question from a previous suspended session
  // This prevents a new phase execution from being misidentified as suspended on exit
  clearQuestion(projectId, ticketId);

  // Validate phase
  validatePhaseWorkers(phaseConfig);

  // Check for existing state (recovery)
  let state = await getWorkerState(projectId, ticketId);
  if (state && state.phaseId === phase) {
    // Recovery - prepare state
    state = prepareForRecovery(state);
    await saveWorkerState(projectId, ticketId, state);
  } else {
    // Fresh start
    state = await initWorkerState(projectId, ticketId, phase);
  }

  if (getExecutableWorkers(phaseConfig.workers).length === 0) {
    console.log(`[WorkerExecutor] Phase ${phase} has no executable workers`);
    return null;
  }

  return executeNextWorker(projectId, ticketId, phase, projectPath, phaseConfig, state, callbacks);
}

/**
 * Execute the next worker in the phase
 */
async function executeNextWorker(
  projectId: string,
  ticketId: string,
  phase: TicketPhase,
  projectPath: string,
  phaseConfig: Phase,
  state: OrchestrationState,
  callbacks: ExecutorCallbacks
): Promise<string | null> {
  const current = getCurrentWorker(phaseConfig.workers, state);
  if (!current) {
    // Phase complete
    await handlePhaseComplete(projectId, ticketId, phase, projectPath, callbacks);
    return null;
  }

  const { worker, path } = current;
  await logToDaemon(projectId, ticketId, `Executing worker: ${path.join(" > ")}`);

  if (isAgentWorker(worker)) {
    // Get task context if inside a task loop (walk up state tree)
    let taskContext: TaskContext | undefined;
    const taskState = findTaskLoopInState(state.activeWorker);
    if (taskState?.currentTaskId) {
      taskContext = buildTaskContext(taskState.currentTaskId);
      // Mark task as in_progress
      updateTaskStatus(taskState.currentTaskId, "in_progress");
    }

    // Update state with agent
    const agentState = createAgentState(worker.id);
    const newState = updateStateWithActiveWorker(state, agentState);
    await saveWorkerState(projectId, ticketId, newState);

    // Get ralph context for feedback injection
    const ralphContext = getRalphContext(state, phase);

    return callbacks.spawnAgent(projectId, ticketId, phase, projectPath, worker, taskContext, ralphContext);
  }

  if (isRalphLoopWorker(worker)) {
    // Check if we're inside a taskLoop that needs a task selected first
    // This can happen during recovery when currentTaskId is null but pendingTasks exist
    const taskLoopState = findTaskLoopInState(state.activeWorker);
    if (taskLoopState && !taskLoopState.currentTaskId && taskLoopState.pendingTasks.length > 0) {
      // Need to start the next task before entering the ralphLoop
      const nextTaskId = taskLoopState.pendingTasks[0];
      const startedState: TaskLoopState = {
        ...taskLoopState,
        currentTaskId: nextTaskId,
        pendingTasks: taskLoopState.pendingTasks.slice(1),
        workerIndex: 0,
        activeWorker: null,
      };
      const newState = updateStateWithActiveWorker(
        { ...state, activeWorker: null },
        startedState
      );
      await saveWorkerState(projectId, ticketId, newState);
      // Recurse with updated state - getCurrentWorker will return the ralphLoop again
      // but now with a task selected
      return executeNextWorker(projectId, ticketId, phase, projectPath, phaseConfig, newState, callbacks);
    }

    // Get task context if inside a task loop
    const taskId = getActiveTaskId(state);

    // Initialize ralph loop with feedback in SQLite
    createRalphFeedback({
      ticketId,
      phaseId: phase,
      ralphLoopId: worker.id,
      taskId: taskId || undefined,
      maxAttempts: worker.maxAttempts,
    });

    const ralphState = initRalphLoop(worker);
    const newState = updateStateWithActiveWorker(state, ralphState);
    await saveWorkerState(projectId, ticketId, newState);

    // Recurse to get first agent
    return executeNextWorker(projectId, ticketId, phase, projectPath, phaseConfig, newState, callbacks);
  }

  if (isTaskLoopWorker(worker)) {
    // Initialize task loop
    const taskState = initTaskLoop(ticketId, worker, phase);
    const firstTaskId = getNextTask(taskState);

    if (!firstTaskId) {
      // No tasks - skip this worker
      const newState: OrchestrationState = {
        ...state,
        workerIndex: state.workerIndex + 1,
        activeWorker: null,
      };
      await saveWorkerState(projectId, ticketId, newState);
      return executeNextWorker(projectId, ticketId, phase, projectPath, phaseConfig, newState, callbacks);
    }

    // Start first task
    const startedState = startTask(taskState, firstTaskId);
    const newState = updateStateWithActiveWorker(state, startedState);
    await saveWorkerState(projectId, ticketId, newState);

    // Recurse to get first agent in task loop
    return executeNextWorker(projectId, ticketId, phase, projectPath, phaseConfig, newState, callbacks);
  }

  return null;
}

/**
 * Update state tree with new active worker
 */
function updateStateWithActiveWorker(
  state: OrchestrationState,
  newActiveWorker: WorkerState
): OrchestrationState {
  if (!state.activeWorker) {
    return { ...state, activeWorker: newActiveWorker };
  }

  // Need to update nested state
  return {
    ...state,
    activeWorker: updateNestedActiveWorker(state.activeWorker, newActiveWorker),
  };
}

function updateNestedActiveWorker(
  current: WorkerState,
  newWorker: WorkerState
): WorkerState {
  if (current.type === "ralphLoop") {
    const ralph = current as RalphLoopState;
    if (!ralph.activeWorker) {
      return { ...ralph, activeWorker: newWorker };
    }
    return { ...ralph, activeWorker: updateNestedActiveWorker(ralph.activeWorker, newWorker) };
  }

  if (current.type === "taskLoop") {
    const task = current as TaskLoopState;
    if (!task.activeWorker) {
      return { ...task, activeWorker: newWorker };
    }
    return { ...task, activeWorker: updateNestedActiveWorker(task.activeWorker, newWorker) };
  }

  return newWorker;
}

/**
 * Is this completion stale: did the ticket leave the phase the agent was
 * spawned in while that agent was still running?
 *
 * A hand move does not stop a running session and does not clear the phase's
 * worker state, so the exit handler arrives carrying the phase the agent
 * started in. Without this, the finished agent advances the card from wherever
 * a person has since put it: observed 2026-09-17 on a card moved by hand from
 * Build to Review, which the exiting Build agent then moved to Gate. That is a
 * transition no human authorised, and in a project where leaving a column is a
 * human act it is the orchestrator overruling the hand.
 */
export function isStaleCompletion(
  completionPhase: TicketPhase,
  currentPhase: TicketPhase | null | undefined
): boolean {
  return !!currentPhase && currentPhase !== completionPhase;
}

async function currentTicketPhase(
  projectId: string,
  ticketId: string
): Promise<TicketPhase | null> {
  const { getTicket } = await import("../../stores/ticket.store.js");
  try {
    return (getTicket(projectId, ticketId)?.phase as TicketPhase) ?? null;
  } catch {
    return null; // unknown ticket: not evidence of staleness, so do not act on it
  }
}

/**
 * Handle agent completion - coordinate next steps
 */
export async function handleAgentCompletion(
  projectId: string,
  ticketId: string,
  phase: TicketPhase,
  projectPath: string,
  exitCode: number,
  agentId: string,
  // null is what a reviewer that never docked a verdict leaves behind. See
  // loops/ralph-loop.ts handleAgentCompletion for what the loop does with it.
  verdict: { approved: boolean; feedback?: string } | null,
  callbacks: ExecutorCallbacks,
  // Injectable for the same reason getCurrentPhase is: the decisions this function
  // makes before it touches the database are the ones worth asserting on, and reaching
  // the database is what made them untestable.
  deps: {
    getCurrentPhase?: (projectId: string, ticketId: string) => Promise<TicketPhase | null>;
    readQuestion?: typeof readQuestion;
    getPhaseConfig?: typeof getPhaseConfig;
    isPhaseAutomated?: typeof isPhaseAutomated;
    countCardCommits?: typeof cardCommitCount;
  } = {}
): Promise<void> {
  // Before anything else, including any read of phase config or worker state:
  // if the ticket has left this phase, this completion has nothing to say
  // about where it goes next.
  const currentPhase = await (deps.getCurrentPhase ?? currentTicketPhase)(projectId, ticketId);
  if (isStaleCompletion(phase, currentPhase)) {
    await logToDaemon(
      projectId,
      ticketId,
      `Stale completion ignored: agent ${agentId} finished in ${phase}, ticket is now in ${currentPhase}`,
      { agentId, exitCode }
    );
    return;
  }

  const phaseConfig = await (deps.getPhaseConfig ?? getPhaseConfig)(projectId, phase);
  if (!phaseConfig) return;

  // Check if this exit is a suspension (pending question exists, no response yet).
  //
  // A suspended session usually exits cleanly after calling chat_ask, and this used to
  // read `exitCode === 0 && ticketId`. A worker that asked a question and then died,
  // or was killed, or exited non-zero for any other reason, fell straight through to
  // the completion path with its question still unanswered on the card: the tree
  // advanced, the card promoted, and the question went with it into a phase nobody was
  // going to answer it from. Whether a turn ended well is a different question from
  // whether anybody answered it, and only the second one decides where the card goes.
  if (ticketId) {
    const pendingQuestion = (deps.readQuestion ?? readQuestion)(projectId, ticketId);
    if (pendingQuestion) {
      // Check if phase is automated and has an answerBot
      const automated = await (deps.isPhaseAutomated ?? isPhaseAutomated)(projectId, phase);
      const answerBotWorker = getAnswerBotForPhase(phaseConfig);

      if (automated && answerBotWorker) {
        await logToDaemon(projectId, ticketId, `Phase automated — spawning answer bot`, {
          agentId,
          questionConversationId: pendingQuestion.conversationId,
        });
        await callbacks.spawnAnswerBot(projectId, ticketId, phase, projectPath, answerBotWorker, pendingQuestion);
        return;
      }

      // Original suspension logic — await human response
      await logToDaemon(projectId, ticketId, `Session suspended — awaiting user response`, {
        agentId,
        questionConversationId: pendingQuestion.conversationId,
      });
      // Emit event so frontend knows ticket is waiting. Best effort: telling the
      // board is not what this branch is for, and failing to tell it must not drop
      // the card through to the completion path.
      try {
        const { getTicket } = await import("../../stores/ticket.store.js");
        const ticket = getTicket(projectId, ticketId);
        if (ticket) {
          const { eventBus } = await import("../../utils/event-bus.js");
          eventBus.emit("ticket:updated", { projectId, ticket });
        }
      } catch {
        // nothing to tell the board with; the card still stays put
      }
      return; // Critical: return without advancing worker state
    }
  }

  const state = await getWorkerState(projectId, ticketId);
  if (!state) return;

  await logToDaemon(projectId, ticketId, `Agent ${agentId} completed`, {
    exitCode,
    verdict: verdict ? (verdict.approved ? "APPROVED" : "REVISION_NEEDED") : "NO VERDICT",
  });

  // Handle based on where we are in the worker tree
  const newState = await processAgentCompletion(
    projectId,
    ticketId,
    phase,
    projectPath,
    phaseConfig,
    state,
    exitCode,
    verdict,
    callbacks,
    {
      projectPath,
      requiresWorktree: Boolean(phaseConfig.requiresWorktree),
      count: deps.countCardCommits ?? cardCommitCount,
    }
  );

  if (newState) {
    await saveWorkerState(projectId, ticketId, newState);
    await executeNextWorker(projectId, ticketId, phase, projectPath, phaseConfig, newState, callbacks);
  }
}

async function processAgentCompletion(
  projectId: string,
  ticketId: string,
  phase: TicketPhase,
  projectPath: string,
  phaseConfig: Phase,
  state: OrchestrationState,
  exitCode: number,
  verdict: { approved: boolean; feedback?: string } | null,
  callbacks: ExecutorCallbacks,
  emptyBranch: EmptyBranchCheck | null = null
): Promise<OrchestrationState | null> {
  if (!state.activeWorker) {
    // Top-level agent completed
    if (exitCode !== 0) {
      await callbacks.onTicketBlocked(projectId, ticketId, `Agent failed with exit code ${exitCode}`);
      return null;
    }
    // Advance to next worker
    return {
      ...state,
      workerIndex: state.workerIndex + 1,
      activeWorker: null,
    };
  }

  // Get taskId from state if inside a task loop
  const taskId = getActiveTaskId(state);

  // Handle nested completion
  const executableWorkers = getExecutableWorkers(phaseConfig.workers);
  const result = await processNestedCompletion(
    projectId,
    ticketId,
    phase,
    executableWorkers[state.workerIndex],
    state.activeWorker,
    exitCode,
    verdict,
    callbacks,
    taskId,
    emptyBranch
  );

  if (result.blocked) {
    return null;
  }

  if (result.loopComplete) {
    // Loop finished - advance to next top-level worker
    return {
      ...state,
      workerIndex: state.workerIndex + 1,
      activeWorker: null,
    };
  }

  return {
    ...state,
    activeWorker: result.newState,
  };
}

interface NestedCompletionResult {
  newState: WorkerState | null;
  loopComplete: boolean;
  blocked: boolean;
}

async function processNestedCompletion(
  projectId: string,
  ticketId: string,
  phase: TicketPhase,
  worker: Worker,
  workerState: WorkerState,
  exitCode: number,
  verdict: { approved: boolean; feedback?: string } | null,
  callbacks: ExecutorCallbacks,
  taskId: string | null = null,
  // What an approval asks before it stands (empty-branch.ts). Carried down from where
  // the phase's config is known; null asks nothing.
  emptyBranch: EmptyBranchCheck | null = null
): Promise<NestedCompletionResult> {
  if (workerState.type === "agent") {
    // This shouldn't happen at this level
    return { newState: null, loopComplete: true, blocked: false };
  }

  if (workerState.type === "ralphLoop" && isRalphLoopWorker(worker)) {
    const ralphState = workerState as RalphLoopState;

    if (ralphState.activeWorker && ralphState.activeWorker.type !== "agent") {
      // Nested loop - recurse
      const nestedResult = await processNestedCompletion(
        projectId,
        ticketId,
        phase,
        worker.workers[ralphState.workerIndex],
        ralphState.activeWorker,
        exitCode,
        verdict,
        callbacks,
        taskId,
        emptyBranch
      );

      if (nestedResult.blocked) {
        return nestedResult;
      }

      if (nestedResult.loopComplete) {
        // Nested loop complete - treat as agent success
        exitCode = 0;
        verdict = { approved: true };
      } else {
        return {
          newState: { ...ralphState, activeWorker: nestedResult.newState },
          loopComplete: false,
          blocked: false,
        };
      }
    }

    // Handle ralph loop agent completion
    const { nextState, result } = handleRalphLoopAgentCompletion(worker, ralphState, exitCode, verdict);

    // Record iteration if this was the final reviewer (last worker in iteration)
    const isLastWorkerInIteration = ralphState.workerIndex === worker.workers.length - 1;
    if (isLastWorkerInIteration) {
      const reviewerAgent = worker.workers[ralphState.workerIndex];
      // Look up the feedback record to add iteration
      const feedback = getRalphFeedbackForLoop(ticketId, phase, worker.id, taskId || undefined);
      if (feedback) {
        addRalphIteration(feedback.id, {
          iteration: ralphState.iteration,
          approved: verdict?.approved ?? false,
          feedback: verdict ? verdict.feedback : "no verdict was docked for this iteration",
          reviewer: reviewerAgent.id,
        });
      }
    }

    if (result.status === "maxAttempts") {
      const feedback = getRalphFeedbackForLoop(ticketId, phase, worker.id, taskId || undefined);
      if (feedback) {
        updateRalphFeedbackStatus(feedback.id, "max_attempts");
      }
      await callbacks.onTicketBlocked(projectId, ticketId, `Ralph loop "${worker.id}" exceeded max attempts`);
      return { newState: null, loopComplete: false, blocked: true };
    }

    // The reviewer ran and docked nothing. The loop does not iterate on that: a reviewer
    // that could not post a verdict will not post one on the next attempt, and spending
    // the attempts to arrive at the same place only hides the reason. The card blocks
    // where it stands, with the loop named.
    if (result.status === "noVerdict") {
      const feedback = getRalphFeedbackForLoop(ticketId, phase, worker.id, taskId || undefined);
      if (feedback) {
        updateRalphFeedbackStatus(feedback.id, "no_verdict");
      }
      await callbacks.onTicketBlocked(
        projectId,
        ticketId,
        `Ralph loop "${worker.id}" ended without a verdict`
      );
      return { newState: null, loopComplete: false, blocked: true };
    }

    if (result.status === "approved") {
      const feedback = getRalphFeedbackForLoop(ticketId, phase, worker.id, taskId || undefined);

      // An approval of no work does not stand. Counted, not judged: a phase that works
      // in a worktree, and a branch with exactly zero commits beyond the base it was cut
      // from. The card blocks where it stands, with the loop and the base named.
      const empty = emptyBranchRefusal(emptyBranch, ticketId);
      if (empty) {
        if (feedback) {
          updateRalphFeedbackStatus(feedback.id, "empty_branch");
        }
        await callbacks.onTicketBlocked(
          projectId,
          ticketId,
          `Ralph loop "${worker.id}" approved a branch with no commits beyond ${empty.base}`
        );
        return { newState: null, loopComplete: false, blocked: true };
      }

      if (feedback) {
        updateRalphFeedbackStatus(feedback.id, "approved");
      }
      return { newState: null, loopComplete: true, blocked: false };
    }

    return { newState: nextState, loopComplete: false, blocked: false };
  }

  if (workerState.type === "taskLoop" && isTaskLoopWorker(worker)) {
    const taskState = workerState as TaskLoopState;

    if (taskState.activeWorker) {
      // Nested worker in task loop
      if (taskState.activeWorker.type === "ralphLoop") {
        // Find the ralph loop worker
        const ralphWorker = worker.workers.find(
          (w) => w.id === taskState.activeWorker!.id
        ) as RalphLoopWorker;

        const nestedResult = await processNestedCompletion(
          projectId,
          ticketId,
          phase,
          ralphWorker,
          taskState.activeWorker,
          exitCode,
          verdict,
          callbacks,
          taskState.currentTaskId,
          emptyBranch
        );

        if (nestedResult.blocked) {
          // Task failed - mark and block ticket
          if (taskState.currentTaskId) {
            updateTaskStatus(taskState.currentTaskId, "failed");
          }
          return nestedResult;
        }

        if (nestedResult.loopComplete) {
          // Nested worker complete - check if more workers for this task
          const nextWorkerIndex = taskState.workerIndex + 1;

          if (nextWorkerIndex < worker.workers.length) {
            // More workers for this task - advance workerIndex
            return {
              newState: advanceWorkerIndex(taskState),
              loopComplete: false,
              blocked: false,
            };
          }

          // All workers done - mark task success
          if (taskState.currentTaskId) {
            updateTaskStatus(taskState.currentTaskId, "completed");
          }
          const { nextState, result } = handleTaskWorkersComplete(taskState, true);

          if (result.status === "completed") {
            return { newState: null, loopComplete: true, blocked: false };
          }

          return { newState: nextState, loopComplete: false, blocked: false };
        }

        return {
          newState: { ...taskState, activeWorker: nestedResult.newState },
          loopComplete: false,
          blocked: false,
        };
      }

      // Direct agent in task loop
      if (exitCode !== 0) {
        if (taskState.currentTaskId) {
          updateTaskStatus(taskState.currentTaskId, "failed");
        }
        await callbacks.onTicketBlocked(projectId, ticketId, `Task "${taskState.currentTaskId}" failed`);
        return { newState: null, loopComplete: false, blocked: true };
      }

      // Agent success - check if more workers for this task using workerIndex
      const nextWorkerIndex = taskState.workerIndex + 1;

      if (nextWorkerIndex < worker.workers.length) {
        // More workers for this task - advance workerIndex
        return {
          newState: advanceWorkerIndex(taskState),
          loopComplete: false,
          blocked: false,
        };
      }

      // Task complete
      if (taskState.currentTaskId) {
        updateTaskStatus(taskState.currentTaskId, "completed");
      }
      const { nextState, result } = handleTaskWorkersComplete(taskState, true);

      if (result.status === "completed") {
        return { newState: null, loopComplete: true, blocked: false };
      }

      return { newState: nextState, loopComplete: false, blocked: false };
    }
  }

  return { newState: null, loopComplete: true, blocked: false };
}

/**
 * Handle phase completion - transition to next
 */
async function handlePhaseComplete(
  projectId: string,
  ticketId: string,
  phase: TicketPhase,
  projectPath: string,
  callbacks: ExecutorCallbacks
): Promise<void> {
  await logToDaemon(projectId, ticketId, `Phase ${phase} complete`);
  await clearWorkerState(projectId, ticketId);
  await callbacks.onPhaseComplete(projectId, ticketId, phase, projectPath);
}
