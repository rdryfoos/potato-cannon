/**
 * A loop does not approve a card whose branch holds no commits beyond its base.
 *
 * On 2026-12-11 ChalkUp's CHA-25 reached Build blocked and with nothing to build. Its
 * Build worker built nothing and said so, and then both the Build loop and the Gate loop
 * docked approved, because what each reviewer judged was the project's suite, and the
 * suite passes on a branch where nothing has changed. The card arrived in Review approved
 * twice, with zero commits beyond main.
 *
 * Whether a branch holds any work is not a judgment; it is a count. So it is counted here,
 * and an approval on a counted zero blocks the card where it stands with the loop named,
 * instead of completing the loop.
 *
 * Only in a phase that requires a worktree. A phase without one reviews things that are
 * not commits, the product-development template's refinement and architecture loops among
 * them, and its approvals are none of this check's business.
 *
 * And only on a count. A worktree that is not there, or a git that cannot answer, is not
 * evidence that the branch is empty, the same reasoning the stale-completion guard gives,
 * so it refuses nothing: refusing on no evidence would strand every card the check cannot
 * read.
 */
import { execFileSync } from "child_process";
import { existsSync } from "fs";
import path from "path";

import { resolveStartPoint } from "./worktree.js";

/** The card's commits beyond its base, as counted, or null when they cannot be counted. */
export interface CardCommits {
  base: string;
  count: number;
}

/** How many commits HEAD of this worktree holds that `base` does not, or null. */
export function commitsBeyondBase(worktreePath: string, base: string): number | null {
  try {
    const out = execFileSync("git", ["rev-list", "--count", `${base}..HEAD`], {
      cwd: worktreePath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const n = Number.parseInt(out, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * The card's commits beyond the branch it was cut from, or null.
 *
 * The base is resolveStartPoint's answer, the same rule that cut the card's branch, so the
 * question asked is the one the card was started against.
 */
export function cardCommitCount(projectPath: string, ticketId: string): CardCommits | null {
  const worktreePath = path.join(projectPath, ".potato", "worktrees", ticketId);
  if (!existsSync(worktreePath)) return null;
  let base: string;
  try {
    base = resolveStartPoint(projectPath);
  } catch {
    return null;
  }
  const count = commitsBeyondBase(worktreePath, base);
  return count === null ? null : { base, count };
}

/** What the approval path needs to ask, carried down from where the phase is known. */
export interface EmptyBranchCheck {
  projectPath: string;
  requiresWorktree: boolean;
  count: (projectPath: string, ticketId: string) => CardCommits | null;
}

/**
 * The base an approval would be refused against, or null when the approval stands.
 *
 * Refused only when the phase works in a worktree and the count is exactly zero.
 */
export function emptyBranchRefusal(
  check: EmptyBranchCheck | null | undefined,
  ticketId: string
): CardCommits | null {
  if (!check || !check.requiresWorktree) return null;
  const counted = check.count(check.projectPath, ticketId);
  return counted !== null && counted.count === 0 ? counted : null;
}
