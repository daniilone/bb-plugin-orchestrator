import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { executionSchema } from "./agent-team-contract";

export const reservePluginId = "reserve-provider";
export const reserveStartupMethod = "orchestrator.startup";
export const reserveStartupReportMethod = "orchestrator.startup_report";
export const startupSwitchSchema = z.object({
  failed: executionSchema,
  next: executionSchema,
  reason: z.string().max(1000),
});
export type StartupSwitch = z.infer<typeof startupSwitchSchema>;
const id = z.string().min(1).max(128);
const attempt = z.object({
  threadId: id,
  requestId: id,
  failedProvider: z.string(),
  failedModel: z.string(),
  reason: z.string().max(1000),
});
export const startupDecisionSchema = z.object({ retry: z.boolean() });
export const reserveRpc = defineRpcContract({
  "reserve.route": {
    input: z.object({ threadId: id }),
    output: z.object({ reserves: z.array(executionSchema) }).nullable(),
  },
  "reserve.handoff": {
    input: attempt.extend({
      next: executionSchema,
      remaining: z.array(executionSchema),
      permissionMode: z.enum(["accept-edits", "auto", "full"]),
      input: z.array(z.json()),
    }),
    output: z.object({ id }),
  },
  "reserve.status": {
    input: attempt.extend({ status: z.enum(["retrying", "switching", "failed"]), next: executionSchema.optional() }),
    output: z.null(),
  },
});

export async function reserveAvailable(bb: BbPluginApi): Promise<boolean> {
  try {
    const methods = await bb.sdk.plugins.experimental_discoverRpc({ pluginId: reservePluginId });
    return methods.some((method) => method.method === reserveStartupMethod);
  } catch {
    return false;
  }
}

export function createAssignmentThreads(bb: BbPluginApi) {
  const db = bb.storage.database();
  db.exec(`
    CREATE TABLE IF NOT EXISTS assignment_continuations (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL UNIQUE,
      assignment_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      remaining TEXT NOT NULL,
      UNIQUE(source_thread_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS assignment_continuations_assignment
      ON assignment_continuations(assignment_id, id DESC);
  `);
  type Link = { thread_id: string; assignment_id: string; remaining: string };
  const link = db.prepare<[string], Link>("SELECT thread_id, assignment_id, remaining FROM assignment_continuations WHERE thread_id = ?");
  const active = db.prepare<[string], Link>("SELECT thread_id, assignment_id, remaining FROM assignment_continuations WHERE assignment_id = ? ORDER BY id DESC LIMIT 1");
  const attempt = db.prepare<[string, string], Link>("SELECT thread_id, assignment_id, remaining FROM assignment_continuations WHERE source_thread_id = ? AND request_id = ?");
  const insert = db.prepare("INSERT INTO assignment_continuations (thread_id, assignment_id, source_thread_id, request_id, remaining) VALUES (?, ?, ?, ?, ?)");
  const root = (threadId: string) => link.get(threadId)?.assignment_id ?? threadId;

  return {
    root,
    active(threadId: string) { return active.get(root(threadId))?.thread_id ?? threadId; },
    replacement(threadId: string, requestId: string) { return attempt.get(threadId, requestId)?.thread_id; },
    remaining(threadId: string) {
      const row = link.get(threadId);
      return row ? z.array(executionSchema).parse(JSON.parse(row.remaining)) : undefined;
    },
    bind(threadId: string, sourceId: string, requestId: string, remaining: z.infer<typeof executionSchema>[]) {
      insert.run(threadId, root(sourceId), sourceId, requestId, JSON.stringify(remaining));
    },
  };
}
