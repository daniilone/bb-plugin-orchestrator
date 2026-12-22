import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { agentTeamSchema, mainOrchestratorSchema, workerSchema, type MainOrchestrator, type Worker } from "./orchestrator-contract";

const legacyProfile = mainOrchestratorSchema.omit({ workerIds: true }).extend({ teamIds: z.array(z.uuid()) });

export async function createWorkerCatalog(kv: BbPluginApi["storage"]["kv"]) {
  const orchestrators = "agent-flat-orchestrators";
  const workers = "agent-workers";
  const prefix = (kind: string, projectId?: string) => projectId ? kind + ":" + projectId + ":" : kind + "-global:";
  const listKeys = async (kind: string) => [
    ...(await kv.list(kind + "-global:")),
    ...(await kv.list(kind + ":")),
  ];
  const projectOf = (key: string) => key.split(":").length === 3 ? key.split(":")[1] : undefined;

  if (!await kv.get("orchestrator-worker-catalog-v1")) {
    for (const key of await listKeys("agent-teams")) {
      const team = agentTeamSchema.safeParse(await kv.get(key));
      if (!team.success) continue;
      const projectId = projectOf(key);
      const { id, name, orchestrator, workers: members } = team.data;
      for (const worker of members) {
        const target = prefix(workers, projectId) + worker.id;
        if (await kv.get(target) === undefined) await kv.set(target, workerSchema.parse(projectId ? worker : { ...worker, scope: "global" }));
      }
      const target = prefix(orchestrators, projectId) + id;
      if (await kv.get(target) === undefined) await kv.set(target, {
        ...orchestrator, id, name, ...(projectId ? {} : { scope: "global" }), workerIds: members.map((worker) => worker.id),
      });
    }
    for (const key of await listKeys("agent-orchestrators")) {
      const old = legacyProfile.safeParse(await kv.get(key));
      if (!old.success) continue;
      const projectId = projectOf(key);
      const { teamIds, ...profile } = old.data;
      const workerIds = new Set<string>();
      for (const id of teamIds) {
        const local = projectId ? await kv.get(prefix("agent-teams", projectId) + id) : undefined;
        const team = agentTeamSchema.safeParse(local ?? await kv.get(prefix("agent-teams") + id));
        if (team.success) for (const worker of team.data.workers) workerIds.add(worker.id);
      }
      const target = prefix(orchestrators, projectId) + profile.id;
      if (await kv.get(target) === undefined) {
        await kv.set(target, { ...profile, ...(projectId ? {} : { scope: "global" }), workerIds: [...workerIds] });
      }
    }
    await kv.set("orchestrator-worker-catalog-v1", true);
  }

  async function list<T extends { id: string; name: string }>(
    kind: string, schema: z.ZodType<T>, projectId?: string,
  ) {
    const read = async (project?: string) => {
      const keys = await kv.list(prefix(kind, project));
      const values = await Promise.all(keys.map((key) => kv.get(key)));
      return values.flatMap((value) => {
        if (value === undefined) return [];
        const { scope: _scope, ...config } = value as { scope?: unknown };
        return [schema.parse(project ? config : { ...config, scope: "global" })];
      });
    };
    const [global, local] = await Promise.all([read(), projectId ? read(projectId) : []]);
    return [...new Map([...global, ...local].map((profile) => [profile.id, profile])).values()]
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  const listWorkers = (projectId?: string) => list(workers, workerSchema, projectId);
  const listOrchestrators = (projectId?: string) => list(orchestrators, mainOrchestratorSchema, projectId);
  let writes = Promise.resolve();
  function mutate<T>(operation: () => Promise<T>) {
    const pending = writes.then(operation);
    writes = pending.then(() => undefined, () => undefined);
    return pending;
  }
  async function save<T extends Worker>(kind: string, projectId: string | undefined, profile: T) {
    const key = prefix(kind, projectId) + profile.id;
    if ((await listKeys(kind)).some((candidate) => candidate !== key && candidate.endsWith(":" + profile.id))) {
      throw new Error("This ID belongs to another scope. Duplicate the profile to change its scope.");
    }
    const { scope: _scope, ...config } = profile;
    const saved = (projectId ? config : { ...config, scope: "global" }) as T;
    await kv.set(key, saved);
    return saved;
  }

  return {
    listWorkers,
    listOrchestrators,
    saveWorker: (projectId: string | undefined, profile: Worker) => mutate(() => save(workers, projectId, profile)),
    saveOrchestrator: (projectId: string | undefined, profile: MainOrchestrator) => mutate(async () => {
      const available = new Set((await listWorkers(projectId)).map(({ id }) => id));
      if (profile.workerIds.some((id) => !available.has(id))) throw new Error("Choose workers available in this scope.");
      return save(orchestrators, projectId, profile);
    }),
    deleteOrchestrator: (projectId: string | undefined, id: string) => mutate(() => kv.delete(prefix(orchestrators, projectId) + id)),
    deleteWorker: (projectId: string | undefined, id: string) => mutate(async () => {
      const key = prefix(workers, projectId) + id;
      if (await kv.get(key) === undefined) return;
      for (const profileKey of await listKeys(orchestrators)) {
        const profile = mainOrchestratorSchema.safeParse(await kv.get(profileKey));
        if (profile.success && profile.data.workerIds.includes(id)) {
          throw new Error("Remove this worker from orchestrator profiles before deleting it.");
        }
      }
      await kv.delete(key);
    }),
  };
}
