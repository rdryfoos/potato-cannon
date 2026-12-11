import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert";
import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";

import { runMigrations } from "../../../stores/migrations.js";
import { nextQueuedTicketId } from "../wip.js";

/**
 * The WIP drain never moves a blocked card.
 *
 * The drain is the second way the daemon moves a card on its own: a card queued for a
 * full column is moved into it when a place opens. It picked the oldest queued card and
 * did not read the blocked flag, so a card blocked while it waited would have been walked
 * in exactly as a worker's exit walked CHA-25 on 2026-12-11 (blocked-holds.ts). It skips
 * blocked cards now, and the ones behind them still move.
 *
 * A database of this suite's own, migrated, in a temporary directory: the query is what is
 * under test, so it runs against the real schema.
 */
describe("the card the WIP drain picks", () => {
  let dir: string;
  let db: Database.Database;
  const project = "drain-test";

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wip-skips-blocked-"));
    db = new Database(path.join(dir, "test.db"));
    runMigrations(db);
    db.prepare(
      `INSERT INTO projects (id, path, display_name, slug, registered_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(project, "/tmp/drain-test", "Drain test", "drain-test", "2026-12-11T17:00:00.000Z");
  });

  after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db.prepare("DELETE FROM tickets").run();
  });

  function queue(id: string, updatedAt: string, blocked: boolean): void {
    db.prepare(
      `INSERT INTO tickets (id, project_id, title, phase, created_at, updated_at, pending_phase, blocked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, project, id, "Spec", updatedAt, updatedAt, "Build", blocked ? 1 : 0);
  }

  it("picks the oldest queued card when none is blocked", () => {
    queue("Q-1", "2026-12-11T17:00:00.000Z", false);
    queue("Q-2", "2026-12-11T17:05:00.000Z", false);
    assert.strictEqual(nextQueuedTicketId(db, project, "Build"), "Q-1");
  });

  it("passes over a blocked card and picks the one behind it", () => {
    queue("Q-1", "2026-12-11T17:00:00.000Z", true);
    queue("Q-2", "2026-12-11T17:05:00.000Z", false);
    assert.strictEqual(nextQueuedTicketId(db, project, "Build"), "Q-2");
  });

  it("picks nothing when every queued card is blocked", () => {
    queue("Q-1", "2026-12-11T17:00:00.000Z", true);
    queue("Q-2", "2026-12-11T17:05:00.000Z", true);
    assert.strictEqual(nextQueuedTicketId(db, project, "Build"), null);
  });

  it("picks nothing when nothing is queued for the phase", () => {
    queue("Q-1", "2026-12-11T17:00:00.000Z", false);
    assert.strictEqual(nextQueuedTicketId(db, project, "Gate"), null);
  });
});
