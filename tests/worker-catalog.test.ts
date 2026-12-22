import { randomUUID } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createWorkerCatalog } from "../lib/worker-catalog";

const role = (name: string) => ({
  id: randomUUID(), name, instructions: "",
  execution: { providerId: "codex", model: "test-model", reasoningLevel: "medium" },
});

describe("Worker catalog", () => {
  it("migrates workers once and flattens existing orchestrator pools by ID", async () => {
    const { bb, harness } = createFakePluginHost();
    const { kv } = bb.storage;
    const worker = role("Reviewer");
    const teamId = randomUUID();
    const top = role("Delivery");
    try {
      await kv.set("agent-teams-global:" + teamId, {
        id: teamId, name: "Review", orchestrator: role("Lead"), workers: [worker],
      });
      await kv.set("agent-orchestrators-global:" + top.id, { ...top, teamIds: [teamId] });

      const catalog = await createWorkerCatalog(kv);
      expect(await catalog.listWorkers()).toEqual([{ ...worker, scope: "global" }]);
      expect(await catalog.listOrchestrators()).toEqual([
        { ...top, scope: "global", workerIds: [worker.id] },
        expect.objectContaining({ id: teamId, name: "Review", workerIds: [worker.id] }),
      ]);
      await catalog.saveWorker(undefined, { ...worker, name: "Updated" });
      expect(await (await createWorkerCatalog(kv)).listWorkers()).toEqual([{ ...worker, name: "Updated", scope: "global" }]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("shares global workers across profiles and restricts project workers to their scope", async () => {
    const { bb, harness } = createFakePluginHost();
    const catalog = await createWorkerCatalog(bb.storage.kv);
    try {
      const global = await catalog.saveWorker(undefined, role("Shared"));
      const local = await catalog.saveWorker("proj_a", role("Local"));
      expect(await catalog.listWorkers("proj_b")).toEqual([global]);
      expect(await catalog.listWorkers("proj_a")).toEqual([local, global]);
      const first = { ...role("First"), workerIds: [global.id] };
      const second = { ...role("Second"), workerIds: [global.id, local.id] };
      await catalog.saveOrchestrator(undefined, first);
      await catalog.saveOrchestrator("proj_a", second);
      await expect(catalog.saveOrchestrator("proj_b", { ...role("Third"), workerIds: [local.id] })).rejects.toThrow(/available in this scope/);
      await expect(catalog.deleteWorker(undefined, global.id)).rejects.toThrow(/Remove this worker/);
      expect((await catalog.listOrchestrators("proj_a")).map(({ workerIds }) => workerIds)).toEqual([first.workerIds, second.workerIds]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});
