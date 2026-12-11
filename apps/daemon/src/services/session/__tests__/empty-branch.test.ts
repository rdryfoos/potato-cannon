import { describe, it, before, after } from "node:test";
import assert from "node:assert";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

import {
  commitsBeyondBase,
  cardCommitCount,
  emptyBranchRefusal,
  type EmptyBranchCheck,
} from "../empty-branch.js";

/**
 * The count an approval is checked against.
 *
 * Against a real repository in a temporary directory, cut the way the daemon cuts a card:
 * a worktree under .potato/worktrees on a branch from main. What is under test is what git
 * answers, so git answers it.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }
  ).trim();
}

describe("counting a card's commits beyond its base", () => {
  let project: string;
  let worktree: string;

  before(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), "empty-branch-"));
    git(project, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(project, "README.md"), "base\n");
    git(project, "add", "README.md");
    git(project, "commit", "-q", "-m", "base");
    worktree = path.join(project, ".potato", "worktrees", "CARD-1");
    git(project, "worktree", "add", "-q", "-b", "card/CARD-1", worktree, "main");
  });

  after(() => {
    fs.rmSync(project, { recursive: true, force: true });
  });

  it("counts zero on a branch where nothing has been committed", () => {
    assert.strictEqual(commitsBeyondBase(worktree, "main"), 0);
    assert.deepStrictEqual(cardCommitCount(project, "CARD-1"), { base: "main", count: 0 });
  });

  it("counts the card's own commits once there are some", () => {
    fs.writeFileSync(path.join(worktree, "try.sh"), "#!/bin/sh\n");
    git(worktree, "add", "try.sh");
    git(worktree, "commit", "-q", "-m", "work");
    assert.strictEqual(commitsBeyondBase(worktree, "main"), 1);
    assert.deepStrictEqual(cardCommitCount(project, "CARD-1"), { base: "main", count: 1 });
  });

  it("cannot count a card that has no worktree, and says so with null rather than zero", () => {
    assert.strictEqual(cardCommitCount(project, "CARD-404"), null);
  });

  it("cannot count where git cannot answer", () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "empty-branch-norepo-"));
    try {
      assert.strictEqual(commitsBeyondBase(notARepo, "main"), null);
    } finally {
      fs.rmSync(notARepo, { recursive: true, force: true });
    }
  });
});

describe("whether an approval is refused", () => {
  function check(requiresWorktree: boolean, counted: { base: string; count: number } | null) {
    const calls: string[] = [];
    const c: EmptyBranchCheck = {
      projectPath: "/tmp/project",
      requiresWorktree,
      count: (_p, ticketId) => {
        calls.push(ticketId);
        return counted;
      },
    };
    return { c, calls };
  }

  it("refuses on a counted zero in a phase that works in a worktree", () => {
    const { c } = check(true, { base: "main", count: 0 });
    assert.deepStrictEqual(emptyBranchRefusal(c, "CARD-1"), { base: "main", count: 0 });
  });

  it("lets the approval stand when the branch holds work", () => {
    const { c } = check(true, { base: "main", count: 3 });
    assert.strictEqual(emptyBranchRefusal(c, "CARD-1"), null);
  });

  it("refuses nothing on no evidence", () => {
    const { c } = check(true, null);
    assert.strictEqual(emptyBranchRefusal(c, "CARD-1"), null);
  });

  it("does not even count in a phase without a worktree", () => {
    // The product-development template's refinement and architecture loops review
    // things that are not commits; their approvals are not this check's business.
    const { c, calls } = check(false, { base: "main", count: 0 });
    assert.strictEqual(emptyBranchRefusal(c, "CARD-1"), null);
    assert.deepStrictEqual(calls, []);
  });

  it("asks nothing when no check was carried down", () => {
    assert.strictEqual(emptyBranchRefusal(null, "CARD-1"), null);
    assert.strictEqual(emptyBranchRefusal(undefined, "CARD-1"), null);
  });
});
