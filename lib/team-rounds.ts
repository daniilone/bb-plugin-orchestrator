import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export function createTeamRounds(bb: BbPluginApi) {
  const db = bb.storage.database();
  db.exec(`
    CREATE TABLE IF NOT EXISTS orchestrator_team_rounds (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      threadId TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orchestrator_team_rounds_thread
      ON orchestrator_team_rounds(threadId, sequence DESC);
  `);
  type Round = { id: string; threadId: string };
  const lookup = db.prepare<[string], Round>("SELECT id, threadId FROM orchestrator_team_rounds WHERE id = ?");
  const latest = db.prepare<[string], Round>("SELECT id, threadId FROM orchestrator_team_rounds WHERE threadId = ? ORDER BY sequence DESC LIMIT 1");
  const insert = db.prepare<[string, string]>("INSERT INTO orchestrator_team_rounds (id, threadId) VALUES (?, ?)");
  const remove = db.prepare<[string]>("DELETE FROM orchestrator_team_rounds WHERE id = ?");
  const forThread = db.prepare<[string], { id: string }>("SELECT id FROM orchestrator_team_rounds WHERE threadId = ?");

  return {
    get: (id: string) => lookup.get(id),
    latest: (threadId: string) => latest.get(threadId),
    forThread: (threadId: string) => forThread.all(threadId),
    create(threadId: string) {
      const id = "round_" + randomUUID();
      insert.run(id, threadId);
      return id;
    },
    delete: (id: string) => remove.run(id),
  };
}
