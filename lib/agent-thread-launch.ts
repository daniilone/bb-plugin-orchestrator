import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

type Spawn = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);

const profileSelection = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("team"), id: z.uuid() }),
  z.object({ kind: z.literal("orchestrator"), id: z.uuid() }),
]);

export const agentComposerSubmission = z.object({
  projectId: id,
  profile: profileSelection,
});

export const draftProfileProvider = "draft-profile";

export function draftProfileItem(projectId: string, profile: z.infer<typeof profileSelection>) {
  return `${projectId}/${profile.kind}/${profile.id}`;
}

export function readDraftProfileItem(item: string) {
  const [projectId, kind, id, extra] = item.split("/");
  if (extra !== undefined) return null;
  const parsed = agentComposerSubmission.safeParse({ projectId, profile: { kind, id } });
  return parsed.success ? parsed.data : null;
}

// Allow just the composer fields and section placement. BB validates the
// full provider options, prompt parts and environment when it spawns.
const composerRequest = z.object({
  projectId: id,
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
  serviceTier: z.string().optional(),
  permissionMode: z.string(),
  sessionOptions: z.record(z.string(), z.json()).optional(),
  executionInputSources: z.record(z.string(), z.json()),
  environment: z.record(z.string(), z.json()),
  input: z.array(z.json()),
  sendAt: z.number().optional(),
  pluginSubmission: z.object({ pluginId: id, data: z.json() }).optional(),
  sectionId: id.optional(),
});

export const agentThreadLaunchRpc = defineRpcContract({
  agent_thread_spawn: {
    input: z.object({
      request: composerRequest,
      profile: profileSelection,
    }),
    output: z.object({ id }),
  },
});

export function spawnAgentThread(
  threads: BbPluginApi["sdk"]["threads"],
  request: Omit<z.output<typeof composerRequest>, "reasoningLevel"> & { reasoningLevel?: string },
  pluginMetadata: NonNullable<Spawn["pluginMetadata"]>,
) {
  return threads.spawn({ ...(request as Spawn), pluginMetadata });
}
