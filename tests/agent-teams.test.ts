import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { agentTeamRpc, type AgentTeam, type MainOrchestrator, type TeamBinding } from "../lib/agent-team-contract";

const projectId = "proj_agent_test";
const rootId = "thr_orchestrator";
const childId = "thr_reviewer";
const pluginId = "orchestrator";
const context = { projectId, threadId: rootId };
const delegate = "orchestrator_delegate";
const followUpTeam = "orchestrator_follow_up_team";
const assignmentResult = "orchestrator_assignment_result";
const availableTeams = "orchestrator_available_teams";
const delegateTeam = "orchestrator_delegate_team";
const completeTeam = "orchestrator_complete_team_assignment";
const readChat = "orchestrator_read_team_chat";
const postChat = "orchestrator_post_team_message";
const followUp = "orchestrator_follow_up_worker";
const leadTools = [delegate, assignmentResult, readChat, postChat, followUp];

function makeTeam(): AgentTeam {
  return {
    id: randomUUID(),
    name: "Build and review",
    orchestrator: {
      id: randomUUID(),
      name: "Coordinator",
      instructions: "Collect the review findings.",
      execution: { providerId: "codex", model: "orchestrator-model", reasoningLevel: "high" },
    },
    workers: [{
      id: randomUUID(),
      name: "Reviewer",
      instructions: "Review the diff without making changes.",
      execution: { providerId: "claude-code", model: "reviewer-model", reasoningLevel: "" },
    }],
  };
}

async function setup({ launchedByOrchestrator = false } = {}) {
  const output = vi.fn(async () => ({ output: "Review complete." }));
  const root = makeThreadResponse({ id: rootId, projectId, providerId: "codex", environmentId: "env_worktree", status: "idle", originPluginId: launchedByOrchestrator ? pluginId : null });
  const child = makeThreadResponse({ id: childId, projectId, parentThreadId: rootId, originPluginId: pluginId, status: "idle" });
  const assignment = { ...child, queuedWork: "none" as "none" | "waiting", hasPendingInteraction: false };
  const assignments = [assignment];
  const metadata = new Map<string, Record<string, unknown>>();
  const fake = createFakePluginHost({
    pluginId,
    sdk: {
      projects: { get: async () => ({ id: projectId }) },
      threads: {
        list: async ({ offset = 0, limit }) => assignments.slice(offset, offset + limit),
        spawn: async ({ parentThreadId }) => parentThreadId ? child : root,
        get: async ({ threadId }) => threadId === rootId ? root : child,
        update: async ({ threadId }) => threadId === rootId ? root : child,
        getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
        updatePluginMetadata: async ({ threadId, set, remove }) => {
          const next = { ...metadata.get(threadId), ...set };
          for (const key of remove ?? []) delete next[key];
          metadata.set(threadId, next);
          return next;
        },
        stop: async () => ({ ok: true, status: "idle" }),
        output,
      },
    },
  });
  await plugin(fake.bb);
  return { ...fake, output, metadata, assignment, assignments };
}

describe("Orchestrator agent teams", () => {
  it("pauses delegation while retaining the selected profile and restores it on resume", async () => {
    const { harness } = await setup({ launchedByOrchestrator: true });
    const { callRpc, callAgentTool } = harness.behavior;
    const team = makeTeam();
    const profile = { id: team.id, name: team.name };
    const task = { roleId: team.workers[0].id, task: "Review." };
    try {
      await expect(callRpc("agent_thread_selection", context)).resolves.toEqual({ profile: null, active: false, parentThreadId: null });
      await expect(callRpc("agent_thread_set_active", { ...context, active: true })).rejects.toThrow(/Select an Orchestrator profile/);
      await callRpc("agent_teams_save", { projectId, team });
      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      await expect(callRpc("agent_thread_set_active", { ...context, active: false })).resolves.toEqual({ profile, active: false });
      await expect(callRpc("agent_thread_selection", context)).resolves.toEqual({ profile, active: false, parentThreadId: null });
      await expect(callRpc("agent_thread_get", context)).resolves.toBeNull();
      await expect(callAgentTool("orchestrator_current_profile", {}, context)).resolves.toContain("No profile");
      await expect(callAgentTool(delegate, task, context)).rejects.toThrow(/no Orchestrator team/);
      await expect(callRpc("agent_thread_set_active", { ...context, active: true })).resolves.toEqual({ profile, active: true });
      await expect(callAgentTool("orchestrator_current_profile", {}, context)).resolves.toContain(team.workers[0].id);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("binds a native composer selection before its first dispatch", async () => {
    const { harness, metadata } = await setup();
    const team = makeTeam();
    try {
      await harness.behavior.callRpc("agent_teams_save", { projectId, team });
      const decide = harness.inspection.registrations.hooks["message.dispatch"]!;
      const initial = {
        thread: { id: rootId, status: "pending" as const, parentThreadId: null },
        project: { id: projectId },
        initiator: "user" as const,
        attempt: "start-turn" as const,
      };
      const data = { projectId, profile: { kind: "team", id: team.id } };
      const dispatch = (owner: string, selectedProject: string) => decide(makeMessageDispatchHookContext({
        ...initial, experimental_submission: { pluginId: owner, data: { ...data, projectId: selectedProject } },
      }));
      await expect(dispatch("drafts", projectId)).resolves.toEqual({ action: "proceed" });
      await expect(dispatch(pluginId, "proj_other")).resolves.toMatchObject({ action: "reject" });
      expect(metadata.has(rootId)).toBe(false);
      const label = "Review team";
      const draftDispatch = (project: string, text: string, model = team.orchestrator.execution.model) => {
        const start = text.length - label.length;
        return decide(makeMessageDispatchHookContext({
          ...initial, requestedExecution: { providerId: "codex", model }, input: { text, blocks: [{ type: "text", text, mentions: [{
            start, end: text.length, resource: {
              kind: "plugin", pluginId, itemId: `draft-profile:${project}/team/${team.id}`, label,
            },
          }] }] },
        }));
      };
      await expect(draftDispatch(projectId, label)).resolves.toMatchObject({ action: "reject" });
      await expect(draftDispatch("proj_other", "Проверь изменения " + label)).resolves.toMatchObject({ action: "reject" });
      await expect(draftDispatch(projectId, "Проверь изменения " + label, "chat-model")).resolves.toMatchObject({ action: "reject" });
      expect(metadata.has(rootId)).toBe(false);
      await expect(draftDispatch(projectId, "Проверь изменения " + label)).resolves.toEqual({ action: "proceed" });
      await expect(harness.behavior.callRpc("agent_thread_get", context)).resolves.toEqual({ id: team.id, name: team.name });
      const configuration = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId: null },
        provider: { id: "codex" },
        thread: { id: rootId, parentThreadId: null },
        project: { id: projectId },
        pluginMetadata: metadata.get(rootId) as PluginAgentConfigurationContext["pluginMetadata"],
      }));
      expect(configuration.tools.map(({ name }) => name)).toContain("orchestrator_current_profile");
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("spawns profile threads as Orchestrator even through another plugin's RPC call", async () => {
    const { harness } = await setup();
    const team = makeTeam();
    const { callRpc, resolveAgentConfiguration } = harness.behavior;
    try {
      await callRpc("agent_teams_save", { projectId, team });
      const request = {
        projectId, providerId: "claude-code", model: "chat-model",
        reasoningLevel: "", permissionMode: "default", environment: { type: "project-default" },
        executionInputSources: { providerId: "explicit", model: "explicit" },
        input: [{ type: "text", text: "Review the changes", mentions: [] }],
        // These fields are owned by Orchestrator.
        originPluginId: "project-workspace", pluginMetadata: { ignored: true },
      };
      await expect(callRpc("agent_thread_spawn", { request, profile: { kind: "team", id: team.id } }, {
        experimental_caller: { kind: "plugin", pluginId: "project-workspace" },
      })).resolves.toEqual({ id: rootId });
      const [spawn] = harness.inspection.sdk.callsTo("threads.spawn");
      const [args] = spawn as [{ originPluginId: string; pluginMetadata: PluginAgentConfigurationContext["pluginMetadata"] }];
      expect(args.originPluginId).toBe(pluginId);
      expect(args).toMatchObject(team.orchestrator.execution);
      expect(args.pluginMetadata).toEqual({ agentTeam: expect.objectContaining({ projectId, team }) });
      const configuration = await resolveAgentConfiguration(makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId },
        provider: { id: "claude-code" },
        thread: { id: rootId },
        project: { id: projectId },
        pluginMetadata: args.pluginMetadata,
      }));
      expect(configuration.tools.map(({ name }) => name)).toContain(delegate);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("shares global profiles across projects and enforces coordinator scope when saving and delegating", async () => {
    const { harness, metadata } = await setup({ launchedByOrchestrator: true });
    const { callRpc, callAgentTool } = harness.behavior;
    const otherProject = "proj_other";
    const local = { ...makeTeam(), name: "Local team" };
    const other = { ...makeTeam(), name: "Other project team" };
    const global = { ...makeTeam(), name: "Global team" };
    const globalCoordinator = { ...makeTeam().orchestrator, teamIds: [global.id] };
    const localCoordinator = { ...makeTeam().orchestrator, teamIds: [local.id, global.id] };
    const task = "Review the changes.";
    try {
      await callRpc("agent_teams_save", { projectId, team: local });
      await callRpc("agent_teams_save", { projectId: otherProject, team: other });
      await callRpc("agent_teams_save", { scope: "global", team: global });
      await expect(callRpc("agent_teams_save", { scope: "global", team: local })).rejects.toThrow(/project profile/);
      await expect(callRpc("agent_teams_save", { projectId: otherProject, team: global })).rejects.toThrow(/global profile/);

      expect(await callRpc("agent_teams_list", {})).toEqual([{ ...global, scope: "global" }]);
      expect(await callRpc("agent_teams_list", { projectId })).toEqual([{ ...global, scope: "global" }, local]);
      expect(await callRpc("agent_teams_list", { projectId: otherProject })).toEqual([{ ...global, scope: "global" }, other]);
      expect(await callRpc("agent_thread_prepare", { projectId: otherProject, teamId: global.id })).toMatchObject({
        projectId: otherProject, team: { id: global.id, scope: "global" },
      });

      await expect(callRpc("agent_orchestrators_save", {
        projectId, scope: "global", orchestrator: { ...globalCoordinator, teamIds: [local.id] },
      })).rejects.toThrow(/team no longer exists/);
      await callRpc("agent_orchestrators_save", { scope: "global", orchestrator: globalCoordinator });
      await callRpc("agent_orchestrators_save", { projectId, orchestrator: localCoordinator });
      expect(await callRpc("agent_orchestrators_list", { projectId: otherProject })).toEqual([{ ...globalCoordinator, scope: "global" }]);

      const prepare = (id: string, project = projectId) => callRpc("agent_orchestrator_prepare", { projectId: project, orchestratorId: id });
      expect(await prepare(globalCoordinator.id, otherProject)).toMatchObject({ projectId: otherProject, orchestrator: { scope: "global" } });
      await expect(prepare(localCoordinator.id, otherProject)).rejects.toThrow(/coordinator no longer exists/);
      metadata.set(rootId, { agentOrchestrator: await prepare(globalCoordinator.id) });
      const availableIds = async () => JSON.parse(String(await callAgentTool(availableTeams, {}, context))).teams.map(({ id }: { id: string }) => id);
      expect(await availableIds()).toEqual([global.id]);
      await expect(callAgentTool(delegateTeam, { teamId: local.id, task }, context)).rejects.toThrow(/not available/);
      await expect(callAgentTool(delegateTeam, { teamId: global.id, task }, context)).resolves.toContain(childId);

      metadata.set(rootId, { agentOrchestrator: await prepare(localCoordinator.id) });
      expect(await availableIds()).toEqual([global.id, local.id]);
      await expect(callAgentTool(delegateTeam, { teamId: local.id, task }, context)).resolves.toContain(childId);
      await callRpc("agent_teams_delete", { projectId, scope: "global", teamId: global.id });
      await expect(prepare(globalCoordinator.id)).rejects.toThrow(/no available teams/);
      expect(await availableIds()).toEqual([local.id]);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("routes one request to multiple allowed teams and collects their final reports", async () => {
    const root = makeThreadResponse({ id: rootId, projectId, environmentId: "env_worktree", originPluginId: pluginId });
    const records = new Map([[root.id, root]]);
    const metadata = new Map<string, PluginAgentConfigurationContext["pluginMetadata"]>();
    const readEvents = vi.fn(async (): Promise<unknown[]> => [{
      type: "client/turn/requested",
      data: {
        target: { kind: "thread-start" },
        input: [
          { type: "text", visibility: "agent-only", text: "Internal role instructions" },
          { type: "text", text: "Implement the\n export." },
        ],
      },
    }]);
    const { bb, harness } = createFakePluginHost({
      pluginId,
      sdk: {
        projects: { get: async ({ projectId }) => ({ id: projectId }) },
        threads: {
          get: async ({ threadId }) => records.get(threadId)!,
          getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
          experimental_listPluginMetadata: async ({ threadIds }) => ({
            threads: threadIds.flatMap((threadId) => {
              const value = metadata.get(threadId);
              return value ? [{ threadId, metadata: value }] : [];
            }),
          }),
          events: { list: readEvents as unknown as BbPluginApi["sdk"]["threads"]["events"]["list"] },
          send: async () => ({ ok: true, delivery: "sent", messageSequence: 4 }),
          list: async ({ parentThreadId, limit, offset = 0 }) => [...records.values()]
            .filter((thread) => thread.parentThreadId === parentThreadId)
            .slice(offset, offset + limit)
            .map((thread) => ({ ...thread, queuedWork: "none", hasPendingInteraction: false })),
          spawn: async ({ parentThreadId, pluginMetadata, title }) => {
            const child = makeThreadResponse({ id: `thr_${records.size}`, projectId, parentThreadId, originPluginId: pluginId, status: "idle", title: title ?? null });
            records.set(child.id, child);
            metadata.set(child.id, pluginMetadata ?? {});
            return child;
          },
        },
      },
    });
    await plugin(bb);
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const build = { ...makeTeam(), name: "Development" };
    const review = { ...makeTeam(), name: "Review" };
    const other = { ...makeTeam(), name: "Other" };
    const profile: MainOrchestrator = { ...makeTeam().orchestrator, name: "Release coordinator", teamIds: [build.id, review.id] };
    const configure = (threadId: string) => resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: null, pluginId }, project: { id: projectId },
      thread: { id: threadId, parentThreadId: records.get(threadId)!.parentThreadId }, pluginMetadata: metadata.get(threadId),
    }));

    try {
      for (const team of [build, review, other]) await callRpc("agent_teams_save", { projectId, team });
      await expect(callRpc("agent_orchestrators_save", {
        projectId: "proj_other", orchestrator: profile,
      })).rejects.toThrow(/team no longer exists/);
      expect(await callRpc("agent_orchestrators_save", { projectId, orchestrator: profile })).toEqual(profile);
      expect(await callRpc("agent_orchestrators_list", { projectId })).toEqual([profile]);
      const binding = await callRpc("agent_orchestrator_prepare", { projectId, orchestratorId: profile.id });
      metadata.set(rootId, { agentOrchestrator: binding } as PluginAgentConfigurationContext["pluginMetadata"]);
      expect(await callRpc("agent_thread_get", context)).toEqual({ id: profile.id, name: profile.name, kind: "orchestrator" });
      const rootConfig = await configure(rootId);
      expect(rootConfig.tools.map(({ name }) => name)).toEqual([availableTeams, delegateTeam, followUpTeam, assignmentResult]);
      expect(rootConfig.instructions).toContain("Before assigning a new task or sending a revision to a team, share a short plan");
      expect(rootConfig.instructions).toContain("For every new user request, including short questions and small changes");
      expect(rootConfig.instructions).toContain("Wait for the final planning result and resolve any remaining blockers before assigning dependent implementation");
      expect(rootConfig.instructions).toContain("Confirm they have stopped before starting the revision");
      expect(rootConfig.instructions).toContain(`Call ${delegateTeam} for at least one available team when starting new work.`);
      expect(JSON.parse(String(await callAgentTool(availableTeams, {}, context))).teams.map(({ id }: { id: string }) => id))
        .toEqual([build.id, review.id]);
      await expect(callAgentTool(delegateTeam, { teamId: other.id, task: "Work." }, context)).rejects.toThrow(/not available/);

      const buildChat = JSON.parse(String(await callAgentTool(delegateTeam, { teamId: build.id, task: "Implement export." }, context)));
      const reviewChat = JSON.parse(String(await callAgentTool(delegateTeam, { teamId: review.id, task: "Check access rules." }, context)));
      expect(buildChat.threadId).not.toBe(reviewChat.threadId);
      expect(harness.sdk.callsTo("threads.spawn").map(([args]) => args)).toMatchObject([build, review].map((team) => ({
        parentThreadId: rootId, parentNotifications: "auto",
        model: team.orchestrator.execution.model, environment: { type: "reuse", environmentId: "env_worktree" },
      })));
      for (const [args] of harness.sdk.callsTo("threads.spawn")) expect(args).not.toHaveProperty("title");
      const leadConfig = await configure(buildChat.threadId);
      expect(leadConfig.instructions).toContain("Handle straightforward work yourself");
      expect(leadConfig.instructions).toContain("Wait for the final planning result and resolve any remaining blockers before assigning dependent implementation");
      expect(leadConfig.instructions).toContain("If the assignment you received is limited to planning, preserve that limit when delegating");
      expect(leadConfig.tools.map(({ name }) => name).sort())
        .toEqual([...leadTools, completeTeam].sort());
      const buildContext = { projectId, threadId: buildChat.threadId };
      await callAgentTool(postChat, { message: "Check the existing endpoint and implement export." }, buildContext);
      const worker = JSON.parse(String(await callAgentTool(delegate, { roleId: build.workers[0].id, task: "Implement the endpoint." }, buildContext)));
      expect(records.get(worker.threadId)?.parentThreadId).toBe(buildChat.threadId);
      for (const id of [buildChat.threadId, worker.threadId]) {
        expect(metadata.get(id)).toMatchObject({ usageAssignment: { coordinator: { id: profile.id, name: profile.name } } });
      }
      const workerConfig = await configure(worker.threadId);
      expect(workerConfig.tools.map(({ name }) => name).sort()).toEqual([readChat, postChat].sort());
      expect(workerConfig.instructions).toContain("Start code changes only when the relevant implementation plan or specification is ready");
      expect(workerConfig.instructions).toContain("Before editing, use the plan or specification supplied by the team lead");
      const fork = makeThreadResponse({ id: "thr_fork", projectId, parentThreadId: buildChat.threadId, originPluginId: pluginId, originKind: "fork" });
      records.set(fork.id, fork);
      metadata.set(fork.id, metadata.get(worker.threadId)!);
      records.get(buildChat.threadId)!.title = "Manual topic";
      records.get(worker.threadId)!.title = build.workers[0].name;
      const keys = [rootId, buildChat.threadId, worker.threadId, fork.id, "thr_plain"];
      expect(await callRpc("agent_thread_badges", { keys })).toEqual({
        [rootId]: { profile: { kind: "orchestrator", name: profile.name, detail: profile.execution.model,
          providerId: profile.execution.providerId, reasoningLevel: profile.execution.reasoningLevel } },
        [buildChat.threadId]: {
          profile: { kind: "team", name: build.name, detail: build.orchestrator.name },
          agent: { name: build.orchestrator.name, team: build.name, role: "Team lead", model: build.orchestrator.execution.model,
            reasoningLevel: build.orchestrator.execution.reasoningLevel },
        },
        [worker.threadId]: {
          topic: "Implement the export.",
          agent: { name: build.workers[0].name, team: build.name, role: "Worker", model: build.workers[0].execution.model },
        },
        [fork.id]: null,
        thr_plain: null,
      });
      expect(readEvents).toHaveBeenCalledOnce();
      expect(readEvents).toHaveBeenCalledWith(expect.objectContaining({ threadId: worker.threadId }));

      await callRpc("agent_orchestrators_save", { projectId, orchestrator: { ...profile, badgeColor: "#124577" } });
      await callRpc("agent_teams_save", { projectId, team: {
        ...build, badgeColor: "#165540", workers: [{ ...build.workers[0], badgeColor: "#8645bb" }],
      } });
      expect(await callRpc("agent_thread_badges", { keys })).toMatchObject({
        [rootId]: { profile: { color: "#124577" } },
        [buildChat.threadId]: { profile: { color: "#165540" } },
        [worker.threadId]: { agent: { color: "#8645bb" } },
      });

      const executedTurn = { kind: "turn", turnId: "used" };
      const failedTurn = { kind: "turn", turnId: "failed" };
      const threadScope = { kind: "thread" };
      const completion = { scope: executedTurn, type: "turn/completed", data: { status: "completed" } };
      const start = { scope: executedTurn, type: "turn/started", data: {} };
      const undispatched = { scope: threadScope, type: "client/turn/requested",
        data: { requestId: "pending", target: { kind: "auto" }, execution: { model: "queued-model" } } };
      readEvents.mockResolvedValueOnce([
        undispatched,
        { scope: failedTurn, type: "turn/completed", data: { status: "failed" } },
        { scope: failedTurn, type: "provider/modelFallback", data: { fallbackModel: "unused-model" } },
        completion,
        { scope: executedTurn, type: "provider/modelFallback", data: { fallbackModel: "fallback-model" } },
        start,
      ]);
      await expect(callRpc("agent_thread_last_model", context)).resolves.toBe("fallback-model");
      readEvents.mockResolvedValueOnce([
        completion,
        { scope: executedTurn, type: "turn/input/accepted", data: { clientRequestId: "later" } },
        { scope: executedTurn, type: "client/turn/requested",
          data: { requestId: "later", target: { kind: "auto" }, execution: { model: "steering-model" } } },
        { scope: executedTurn, type: "turn/input/accepted", data: { clientRequestId: "accepted" } },
        start,
        { scope: threadScope, type: "client/turn/start", data: { request: { params: {} } } },
        { scope: threadScope, type: "client/turn/requested",
          data: { requestId: "accepted", target: { kind: "auto" }, execution: { model: "used-model" } } },
      ]);
      await expect(callRpc("agent_thread_last_model", context)).resolves.toBe("used-model");
      readEvents.mockResolvedValueOnce([undispatched]);
      await expect(callRpc("agent_thread_last_model", context)).resolves.toBeNull();
      const workerContext = { projectId, threadId: worker.threadId };
      const reviewContext = { projectId, threadId: reviewChat.threadId };
      const initialPage = agentTeamRpc.agent_team_chat.output.parse(await callRpc("agent_team_chat", { ...workerContext, limit: 2 }));
      expect(initialPage?.messages.map(({ kind, text }) => [kind, text])).toEqual([
        ["message", "Check the existing endpoint and implement export."],
        ["task", "Implement the endpoint."],
      ]);
      await expect(callRpc("agent_team_chat", { ...buildContext, before: initialPage!.nextBefore! })).resolves.toMatchObject({
        messages: [{ author: profile.name, text: "Implement export." }],
        nextBefore: null,
      });
      const entryId = initialPage!.messages[0].id;
      await expect(callAgentTool(readChat, { messageId: entryId }, reviewContext)).rejects.toThrow(/not in this team's chat/);
      await expect(callAgentTool(readChat, {}, context)).rejects.toThrow(/no Orchestrator team chat/);
      expect(JSON.parse(String(await callAgentTool(readChat, { messageId: entryId }, workerContext))))
        .toMatchObject({ text: "Check the existing endpoint and implement export." });

      await callAgentTool(postChat, { message: "Found a legacy caller." }, workerContext);
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(0);
      readEvents.mockResolvedValueOnce([{ seq: 10 }]);
      const firstResult = { thread: records.get(worker.threadId)!, lastAssistantText: "Export implemented." };
      await expect(harness.behavior.emitThreadEvent("thread.idle", firstResult)).resolves.toEqual({ errors: [] });
      readEvents.mockResolvedValueOnce([{ seq: 10 }]);
      await expect(harness.behavior.emitThreadEvent("thread.idle", firstResult)).resolves.toEqual({ errors: [] });

      const followUpTask = { assignmentId: worker.threadId, task: "Cover the legacy caller too." };
      await expect(callAgentTool(followUp, followUpTask, workerContext)).rejects.toThrow(/Only the team lead/);
      await expect(callAgentTool(followUp, followUpTask, reviewContext)).rejects.toThrow(/does not belong/);
      expect(JSON.parse(String(await callAgentTool(followUp, followUpTask, buildContext))))
        .toMatchObject({ threadId: worker.threadId, delivery: "sent" });
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(3);
      expect(harness.sdk.callsTo("threads.send")).toEqual([[{
        threadId: worker.threadId, senderThreadId: buildChat.threadId, mode: "auto",
        input: [{ type: "text", mentions: [], text: followUpTask.task }],
      }]]);
      readEvents.mockResolvedValueOnce([{ seq: 20 }]);
      await expect(harness.behavior.emitThreadEvent("thread.idle", {
        thread: records.get(worker.threadId)!, lastAssistantText: "Legacy caller covered.",
      })).resolves.toEqual({ errors: [] });
      const room = agentTeamRpc.agent_team_chat.output.parse(await callRpc("agent_team_chat", buildContext));
      expect(room?.messages.slice(-4).map(({ kind, author, text }) => [kind, author, text])).toEqual([
        ["message", build.workers[0].name, "Found a legacy caller."],
        ["result", build.workers[0].name, "Export implemented."],
        ["task", build.orchestrator.name, followUpTask.task],
        ["result", build.workers[0].name, "Legacy caller covered."],
      ]);
      expect(room?.messages).toHaveLength(7);
      await expect(callRpc("agent_team_chat", reviewContext)).resolves.toMatchObject({
        messages: [{ text: "Check access rules." }],
      });

      records.get(worker.threadId)!.status = "active";
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: buildChat.threadId }, context))))
        .toMatchObject({ status: "pending", result: null });
      await expect(callAgentTool(completeTeam, { result: "Export is ready." }, buildContext)).rejects.toThrow(/unfinished worker/);
      await expect(callRpc("agent_thread_set", { ...context, teamId: null })).rejects.toThrow(/unfinished assignments/);
      await expect(callAgentTool(assignmentResult, { assignmentId: worker.threadId }, context)).rejects.toThrow(/does not belong/);
      records.get(worker.threadId)!.status = "idle";
      await callAgentTool(completeTeam, { result: "Export is ready." }, buildContext);
      await expect(callAgentTool(followUp, followUpTask, buildContext)).rejects.toThrow(/already complete/);
      await expect(callRpc("agent_team_chat", { ...buildContext, limit: 1 })).resolves.toMatchObject({
        messages: [{ kind: "result", author: build.orchestrator.name, text: "Export is ready." }],
      });
      await callAgentTool(completeTeam, { result: "Access rules verified." }, reviewContext);
      for (const [threadId, result] of [[buildChat.threadId, "Export is ready."], [reviewChat.threadId, "Access rules verified."]]) {
        expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: threadId }, context))))
          .toMatchObject({ status: "completed", result });
      }

      const initialAssignment = { assignmentId: buildChat.threadId, task: "Уточни формат экспорта." };
      await expect(callAgentTool(followUpTeam, initialAssignment, context)).rejects.toThrow(/complete/);
      const attempts = await Promise.allSettled([
        callAgentTool(followUpTeam, { ...initialAssignment, newRound: true }, context),
        callAgentTool(followUpTeam, { ...initialAssignment, newRound: true }, context),
      ]);
      const [created, duplicate] = attempts.sort((a, b) => a.status.localeCompare(b.status));
      expect(duplicate.status).toBe("rejected");
      expect(created.status).toBe("fulfilled");
      const round = JSON.parse(String(created.status === "fulfilled" ? created.value : undefined));
      expect(round).toMatchObject({ threadId: buildChat.threadId, delivery: "sent" });
      expect(round.assignmentId).not.toBe(buildChat.threadId);
      const resultFor = async (assignmentId: string) =>
        JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId }, context)));
      expect(await resultFor(buildChat.threadId)).toMatchObject({ status: "completed", result: "Export is ready." });
      expect(await resultFor(round.assignmentId)).toMatchObject({ status: "pending", result: null });
      await expect(callAgentTool(followUpTeam, initialAssignment, context)).rejects.toThrow(/newer round/);
      const followUpRound = { assignmentId: round.assignmentId, task: "Добавь пример." };
      await expect(callAgentTool(followUpTeam, { ...followUpRound, newRound: true }, context)).rejects.toThrow(/still open/);
      await expect(callAgentTool(followUpTeam, followUpRound, context)).resolves.toContain(round.assignmentId);
      const finalRoundReport = { assignmentId: round.assignmentId, result: "Формат обновлён." };
      await expect(callAgentTool(completeTeam, { ...finalRoundReport, assignmentId: buildChat.threadId }, buildContext)).rejects.toThrow(/Pass assignmentId/);
      await callAgentTool(completeTeam, finalRoundReport, buildContext);
      expect(await resultFor(round.assignmentId)).toMatchObject({ status: "completed", result: "Формат обновлён." });
      expect(await resultFor(buildChat.threadId)).toMatchObject({ status: "completed", result: "Export is ready." });
      expect(harness.sdk.callsTo("threads.send")).toContainEqual([expect.objectContaining({
        threadId: buildChat.threadId, senderThreadId: rootId,
        input: expect.arrayContaining([expect.objectContaining({ text: followUpRound.task })]),
      })]);
      const updatedChat = agentTeamRpc.agent_team_chat.output.parse(await callRpc("agent_team_chat", buildContext));
      expect(updatedChat?.messages.filter(({ kind }) => kind === "result").map(({ text }) => text))
        .toEqual(expect.arrayContaining(["Export is ready.", "Формат обновлён."]));

      await callRpc("agent_orchestrators_save", { projectId, orchestrator: { ...profile, teamIds: [build.id] } });
      await expect(callAgentTool(delegateTeam, { teamId: review.id, task: "Review again." }, context)).rejects.toThrow(/not available/);
      await callRpc("agent_orchestrators_delete", { projectId, orchestratorId: profile.id });
      await expect(callAgentTool(delegateTeam, { teamId: build.id, task: "Build again." }, context)).rejects.toThrow(/no longer exists/);
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: reviewChat.threadId }, context))))
        .toMatchObject({ status: "completed", result: "Access rules verified." });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("persists project teams and applies the saved role settings to a parent and its worker", async () => {
    const { harness, output, metadata } = await setup({ launchedByOrchestrator: true });
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const team = makeTeam();
    const reviewer = team.workers[0];
    team.badgeColor = "#195747";
    reviewer.badgeColor = "#643982";
    try {
      await callRpc("agent_teams_save", { projectId, team });
      expect(await callRpc("agent_teams_list", { projectId })).toEqual([team]);
      expect(await callRpc("agent_teams_list", { projectId: "proj_other" })).toEqual([]);
      const agentTeam = await callRpc("agent_thread_prepare", { projectId, teamId: team.id }) as TeamBinding;
      metadata.set(rootId, { agentTeam });
      const config = await resolveAgentConfiguration(makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId },
        thread: { id: rootId },
        project: { id: projectId },
        pluginMetadata: { agentTeam },
      }));
      expect(config.tools.map(({ name }) => name).sort()).toEqual([...leadTools].sort());
      expect(config.instructions).toContain("You can use its configured workers as needed.");
      expect(config.instructions).toContain(`Use ${delegate} when a worker can contribute specialized expertise`);
      expect(config.instructions).toContain("Delegate when the user explicitly asks for a worker");
      expect(config.instructions).toContain(reviewer.id);
      expect((await resolveAgentConfiguration(makePluginAgentConfigurationContext())).tools).toEqual([]);

      await callRpc("agent_teams_delete", { projectId, teamId: team.id });
      expect(await callRpc("agent_teams_list", { projectId })).toEqual([]);
      const delegation = await callAgentTool(delegate, { roleId: reviewer.id, task: "Review the diff." }, context);
      expect(delegation).toBe(JSON.stringify({ threadId: childId, role: "Reviewer", status: "idle" }));
      expect(harness.sdk.callsTo("threads.spawn")[0][0]).toMatchObject({
        projectId,
        parentThreadId: rootId,
        parentNotifications: "auto",
        environment: { type: "reuse", environmentId: "env_worktree" },
        providerId: "claude-code",
        model: "reviewer-model",
        executionInputSources: { providerId: "explicit", model: "explicit" },
        input: [
          { text: "Review the diff." },
          { visibility: "agent-only", text: expect.stringContaining(reviewer.instructions) },
        ],
      });

      expect(harness.sdk.callsTo("threads.spawn")[0][0]).not.toHaveProperty("title");
      const result = await callAgentTool(assignmentResult, { assignmentId: childId }, context);
      expect(result).toBe(JSON.stringify({ threadId: childId, status: "idle", result: "Review complete.", truncated: false }));
      expect(output).toHaveBeenCalledOnce();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("limits delegation and result reads to the current orchestrator and its configured roles", async () => {
    const { harness, output, metadata } = await setup();
    const { callRpc, callAgentTool } = harness.behavior;
    const team = makeTeam();
    const task = { roleId: team.workers[0].id, task: "Review." };
    try {
      await callRpc("agent_teams_save", { projectId, team });
      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      metadata.set("thr_unrelated", metadata.get(rootId)!);
      await expect(callAgentTool(delegate, task, { projectId, threadId: "thr_unrelated" })).rejects.toThrow(/has no Orchestrator team/);
      await expect(callAgentTool(delegate, { ...task, roleId: randomUUID() }, context)).rejects.toThrow(/role ID/);
      await expect(callAgentTool(assignmentResult, { assignmentId: rootId }, context)).rejects.toThrow(/does not belong/);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
      expect(output).not.toHaveBeenCalled();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("can change or remove a team on an ordinary existing thread", async () => {
    const { harness, metadata } = await setup();
    const { callRpc, resolveAgentConfiguration } = harness.behavior;
    const first = makeTeam();
    const second = makeTeam();
    second.name = "Second team";
    second.orchestrator.execution.model = "second-lead-model";
    const dispatch = (model: string) => harness.inspection.registrations.hooks["message.dispatch"]!(
      makeMessageDispatchHookContext({
        thread: { id: rootId, projectId, status: "idle", providerId: "codex" },
        project: { id: projectId },
        requestedExecution: { providerId: "codex", model },
      }),
    );
    const configuration = () => resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: null, pluginId: null },
      thread: { id: rootId },
      project: { id: projectId },
      pluginMetadata: metadata.get(rootId) as PluginAgentConfigurationContext["pluginMetadata"],
    }));

    try {
      expect(await callRpc("agent_thread_get", context)).toBeNull();
      await callRpc("agent_teams_save", { projectId, team: first });
      await callRpc("agent_teams_save", { projectId, team: second });
      await callRpc("agent_thread_set", { ...context, teamId: first.id });
      const firstConfig = await configuration();
      expect(firstConfig.instructions).toContain(first.workers[0].id);
      expect(firstConfig.instructions).toContain("Handle straightforward work yourself");
      expect(await callRpc("agent_thread_set", { ...context, teamId: second.id })).toEqual({ id: second.id, name: second.name });
      expect(harness.sdk.callsTo("threads.update").map(([args]) => args)).toEqual([first, second].map(({ orchestrator }) => ({
        threadId: rootId, model: orchestrator.execution.model, reasoningLevel: orchestrator.execution.reasoningLevel,
      })));
      await expect(dispatch(first.orchestrator.execution.model)).resolves.toMatchObject({ action: "reject" });
      await expect(dispatch(second.orchestrator.execution.model)).resolves.toEqual({ action: "proceed" });
      expect((await configuration()).instructions).toContain(second.workers[0].id);
      expect(await callRpc("agent_thread_set", { ...context, teamId: null })).toBeNull();
      expect(await callRpc("agent_thread_get", context)).toBeNull();
      await expect(dispatch("chat-model")).resolves.toEqual({ action: "proceed" });
      const noTeamConfig = await configuration();
      expect(noTeamConfig.tools).toEqual([]);
      expect(noTeamConfig.instructions ?? "").not.toContain("For every new user request");
      expect(harness.sdk.callsTo("threads.stop")).toHaveLength(3);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("preserves the model when selecting a profile on a child thread", async () => {
    const { harness, assignment } = await setup();
    const { callRpc } = harness.behavior;
    const team = makeTeam();
    team.orchestrator.execution.providerId = assignment.providerId;
    const childContext = { projectId, threadId: childId };
    try {
      await callRpc("agent_teams_save", { projectId, team });
      await callRpc("agent_thread_set", { ...childContext, teamId: team.id });
      await expect(callRpc("agent_thread_selection", childContext)).resolves.toEqual({
        profile: { id: team.id, name: team.name }, active: true, parentThreadId: rootId,
      });
      expect(harness.sdk.callsTo("threads.update")).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("uses the current profile through a stable Codex tool set after switching", async () => {
    const { harness, metadata } = await setup({ launchedByOrchestrator: true });
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const first = makeTeam();
    const second = { ...makeTeam(), name: "Second team" };
    const coordinator = { ...first.orchestrator, name: "Main", teamIds: [first.id] };
    const profileTool = "orchestrator_current_profile";
    const configuration = () => resolveAgentConfiguration(makePluginAgentConfigurationContext({
      origin: { kind: null, pluginId },
      provider: { id: "codex" },
      thread: { id: rootId },
      project: { id: projectId },
      pluginMetadata: metadata.get(rootId) as PluginAgentConfigurationContext["pluginMetadata"],
    }));

    try {
      const initial = await configuration();
      expect(initial.tools.map(({ name }) => name).sort()).toEqual([profileTool, "orchestrator_available_workers", availableTeams, delegateTeam, followUpTeam, ...leadTools].sort());
      expect(initial.instructions).toContain(profileTool);
      await callRpc("agent_teams_save", { projectId, team: first });
      await callRpc("agent_teams_save", { projectId, team: second });
      await callRpc("agent_orchestrators_save", { projectId, orchestrator: coordinator });

      await callRpc("agent_thread_set", { ...context, orchestratorId: coordinator.id });
      expect(harness.sdk.callsTo("threads.update")[0][0]).toMatchObject({
        threadId: rootId, model: coordinator.execution.model, reasoningLevel: coordinator.execution.reasoningLevel,
      });
      expect(await configuration()).toEqual(initial);
      expect(await callAgentTool(profileTool, {}, context)).toContain('"Main"');
      expect(JSON.parse(String(await callAgentTool(availableTeams, {}, context))).teams).toEqual([
        expect.objectContaining({ id: first.id }),
      ]);

      await callRpc("agent_thread_set", { ...context, teamId: null });
      expect(await configuration()).toEqual(initial);
      expect(await callAgentTool(profileTool, {}, context)).toContain("No profile");
      await expect(callAgentTool(delegateTeam, { teamId: first.id, task: "Test assignment." }, context))
        .rejects.toThrow(/has no Orchestrator team coordinator/);

      await callRpc("agent_thread_set", { ...context, teamId: second.id });
      expect(await configuration()).toEqual(initial);
      const instructions = await callAgentTool(profileTool, {}, context);
      expect(instructions).toContain(second.workers[0].id);
      expect(instructions).not.toContain(first.workers[0].id);
      await expect(callAgentTool(delegate, { roleId: first.workers[0].id, task: "Test assignment." }, context))
        .rejects.toThrow(/role ID/);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
      await callAgentTool(delegate, { roleId: second.workers[0].id, task: "Test assignment." }, context);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("keeps the team attached while an assignment is running, queued, or blocked", async () => {
    const { harness, assignment, assignments } = await setup();
    const { callRpc } = harness.behavior;
    const team = makeTeam();
    try {
      await callRpc("agent_teams_save", { projectId, team });
      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      assignments.unshift(...Array.from({ length: 100 }, (_, index) => ({ ...assignment, id: `thr_done_${index}` })));

      assignment.status = "active";
      await expect(callRpc("agent_thread_set", { ...context, teamId: null })).rejects.toThrow(/unfinished assignments/);
      assignment.status = "idle";
      assignment.queuedWork = "waiting";
      await expect(callRpc("agent_thread_set", { ...context, teamId: team.id })).rejects.toThrow(/unfinished assignments/);
      assignment.queuedWork = "none";
      assignment.hasPendingInteraction = true;
      await expect(callRpc("agent_thread_set", { ...context, teamId: null })).rejects.toThrow(/unfinished assignments/);
      expect(await callRpc("agent_thread_get", context)).toEqual({ id: team.id, name: team.name });
      expect(harness.sdk.callsTo("threads.stop")).toHaveLength(1);
      expect(harness.sdk.callsTo("threads.list").at(-1)?.[0]).toMatchObject({
        projectId, parentThreadId: rootId, originPluginId: pluginId, includeHidden: true, offset: 100,
      });

      assignment.hasPendingInteraction = false;
      expect(await callRpc("agent_thread_set", { ...context, teamId: null })).toBeNull();
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("fits the complete roster and notification instructions into BB's prompt limit", async () => {
    const { harness } = await setup();
    const { callRpc, callAgentTool, resolveAgentConfiguration } = harness.behavior;
    const team = makeTeam();
    const nameSuffix = "\u0000".repeat(79);
    const fullInstructions = `Review assigned files. ${"\u0000".repeat(3973)}Done`;
    team.name = `T${nameSuffix}`;
    team.orchestrator.instructions = "x".repeat(4000);
    team.workers = Array.from({ length: 8 }, (_, index) => ({
      ...team.workers[0], id: randomUUID(), name: `${index}${nameSuffix}`, instructions: fullInstructions,
    }));

    try {
      await callRpc("agent_teams_save", { projectId, team });
      const agentTeam = await callRpc("agent_thread_prepare", { projectId, teamId: team.id }) as TeamBinding;
      const config = await resolveAgentConfiguration(makePluginAgentConfigurationContext({
        origin: { kind: null, pluginId }, thread: { id: rootId }, project: { id: projectId }, pluginMetadata: { agentTeam },
      }));
      expect(config.instructions?.length).toBeLessThan(32768);
      expect(config.instructions).toContain("Rely on these notifications for pending assignments.");
      expect(config.instructions).toContain(`Use ${assignmentResult} with the returned assignment ID (or the thread ID if no separate ID was returned) only when you need to retrieve a result separately.`);
      for (const worker of team.workers) expect(config.instructions).toContain(worker.id);
      expect(config.instructions).toContain("Review assigned files.");
      expect(config.instructions).not.toContain(JSON.stringify(fullInstructions));

      await callRpc("agent_thread_set", { ...context, teamId: team.id });
      await callAgentTool(delegate, { roleId: team.workers[7].id, task: "Review the diff." }, context);
      expect(harness.sdk.callsTo("threads.spawn")[0][0]).toMatchObject({
        input: [{ text: "Review the diff." }, { text: expect.stringContaining(fullInstructions) }],
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

describe("Reserve Provider integration", () => {
  const caller = { experimental_caller: { kind: "plugin", pluginId: "reserve-provider" } } as const;
  const fallback = { providerId: "pi", model: "reserve", reasoningLevel: "low" };
  const requestId = "req_failed";
  const failure = { requestId, failedProvider: "codex", failedModel: "orchestrator-model", reason: "Quota exhausted" };
  const prompt = [{ type: "text", text: "Continue the assignment", mentions: [] }];

  async function setupReserves({ rejectFirstWorker = false, flat = false } = {}) {
    type Spawn = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
    const calls: Spawn[] = [];
    let completedStartup = false;
    const metadata = new Map<string, NonNullable<Spawn["pluginMetadata"]>>();
    const started = new Map([[rootId, makeThreadResponse({ id: rootId, projectId, providerId: "codex", environmentId: "env_worktree", status: "idle" })]]);
    const send = vi.fn(async (_args: Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]) => ({ ok: true as const, delivery: "sent" as const, messageSequence: null }));
    const fake = createFakePluginHost({
      pluginId,
      sdk: {
        providers: {
          models: async () => ({
            modelLoadError: null,
            permissionCeiling: "accept-edits",
            providers: [],
            models: [{
              id: "reviewer-model", model: "reviewer-model", displayName: "Reviewer model", description: "",
              isDefault: true, reasoningDiscovery: "known", defaultReasoningEffort: "",
              supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High reasoning" }],
            }],
            selectedOnlyModels: [],
          }),
        },
        plugins: {
          experimental_discoverRpc: async () => [{ method: "orchestrator.startup" }],
          callRpc: async () => ({ retry: true }),
        },
        projects: { get: async () => ({ id: projectId }) },
        threads: {
          get: async ({ threadId }) => started.get(threadId)!,
          update: async ({ threadId }) => started.get(threadId)!,
          getPluginMetadata: async ({ threadId }) => metadata.get(threadId) ?? {},
          updatePluginMetadata: async ({ threadId, set }) => {
            const data = { ...metadata.get(threadId), ...set };
            metadata.set(threadId, data);
            return data;
          },
          spawn: async (args) => {
            calls.push(args);
            if (rejectFirstWorker && args.providerId === "claude-code") {
              throw Object.assign(new Error("The provider has no available models"), { code: "model_catalog_unavailable", status: 503 });
            }
            const id = `thr_attempt_${calls.length}`;
            const thread = makeThreadResponse({
              id, projectId, environmentId: "env_worktree", originPluginId: pluginId,
              providerId: args.providerId, parentThreadId: args.parentThreadId ?? null,
              parentNotifications: args.parentNotifications ?? "auto", status: "active",
            });
            started.set(id, thread);
            metadata.set(id, args.pluginMetadata ?? {});
            return thread;
          },
          list: async ({ parentThreadId }) => [...started.values()]
            .filter((thread) => thread.parentThreadId === parentThreadId),
          stop: async () => ({ ok: true, status: "idle" }),
          events: { list: async ({ threadId, types }) => completedStartup && threadId === rootId && types?.includes("turn/completed")
            ? [{ type: "turn/completed", data: { status: "completed" } }] as Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>
            : [] },
          output: async () => ({ output: "Review complete." }),
          send,
        },
      },
    });
    await plugin(fake.bb);
    const team = makeTeam();
    team.orchestrator.reserves = [fallback];
    team.workers[0].reserves = [fallback];
    const { callRpc, callAgentTool } = fake.harness.behavior;
    await callRpc("agent_teams_save", { projectId, team });
    const coordinator = { ...team.orchestrator, id: randomUUID(), teamIds: [team.id] };
    await callRpc("agent_orchestrators_save", { projectId, orchestrator: coordinator });
    await callRpc("agent_thread_set", { ...context, orchestratorId: coordinator.id });
    if (flat) {
      await callRpc("agent_workers_save", { projectId, worker: team.workers[0] });
      await callRpc("agent_flat_orchestrators_save", {
        projectId, orchestrator: { ...coordinator, workerIds: [team.workers[0].id] },
      });
      await callRpc("agent_thread_set", { ...context, orchestratorId: coordinator.id });
      await expect(callRpc("reserve.route", { threadId: rootId }, caller)).resolves.toEqual({ reserves: [fallback] });
      completedStartup = true;
      await expect(callRpc("reserve.route", { threadId: rootId }, caller)).resolves.toBeNull();
      completedStartup = false;

    }
    const lead = flat ? { threadId: rootId }
      : JSON.parse(String(await callAgentTool(delegateTeam, { teamId: team.id, task: "Review the change" }, context)));

    const worker = JSON.parse(String(await callAgentTool(delegate, { roleId: team.workers[0].id, task: "Inspect the diff", ...(flat ? { reasoningLevel: "high" } : {}) }, {
      projectId, threadId: lead.threadId,
    })));
    function fail(threadId: string) {
      const thread = started.get(threadId)!;
      thread.status = "error";
      thread.failedTurn = { turnRequestId: requestId, inputAccepted: true, retryQueued: false };
      return thread;
    }
    function handoff(threadId: string) {
      return callRpc("reserve.handoff", { ...failure, threadId, next: fallback, remaining: [], permissionMode: "accept-edits", input: prompt }, caller) as Promise<{ id: string }>;
    }
    return { ...fake, lead, worker, started, calls, send, fail, handoff, team };
  }

  it("follows the same worker assignment across provider changes", async () => {
    const app = await setupReserves();
    const { callRpc, callAgentTool, emitThreadEvent } = app.harness.behavior;
    const threadId = app.worker.threadId;
    const leadContext = { projectId, threadId: app.lead.threadId };
    try {
      const failed = app.fail(threadId);
      await expect(callRpc("reserve.route", { threadId })).rejects.toThrow(/Reserve Provider only/);
      await expect(callRpc("reserve.route", { threadId }, caller)).resolves.toEqual({ reserves: [fallback] });
      await emitThreadEvent("experimental_thread.settled", { thread: failed, outcome: "failed", error: "Quota exhausted" });
      expect(app.send).not.toHaveBeenCalled();
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: threadId }, leadContext))).status).toBe("pending");

      await callRpc("reserve.status", { ...failure, threadId, status: "switching", next: fallback }, caller);
      const next = await app.handoff(threadId);
      expect(await app.handoff(threadId)).toEqual(next);
      expect(app.calls).toHaveLength(3);
      expect(app.calls.at(-1)).toMatchObject({
        providerId: "pi", parentThreadId: app.lead.threadId, environment: { type: "reuse", environmentId: "env_worktree" },
      });
      await callAgentTool(followUp, { assignmentId: threadId, task: "Check the tests too" }, leadContext);
      expect(app.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: next.id }));
      const completed = app.started.get(next.id)!;
      completed.status = "idle";
      const outcome = { thread: completed, outcome: "completed" as const, lastAssistantText: "Review complete." };
      await emitThreadEvent("experimental_thread.settled", outcome);
      await emitThreadEvent("experimental_thread.settled", outcome);
      const status = JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: threadId }, leadContext)));
      expect(status).toMatchObject({ threadId, result: "Review complete." });
      expect(app.send.mock.calls.filter(([args]) => args.threadId === app.lead.threadId)).toHaveLength(1);
    } finally {
      await app.harness.lifecycle.dispose();
    }
  });

  it("delegates directly from a shared worker profile and blocks orchestrator failover after delegation", async () => {
    const app = await setupReserves({ flat: true });
    const { callRpc, callAgentTool, emitThreadEvent } = app.harness.behavior;
    try {
      expect(app.lead.threadId).toBe(rootId);
      expect(app.calls).toHaveLength(1);
      expect(app.calls[0]).toMatchObject({
        parentThreadId: rootId, providerId: "claude-code", model: "reviewer-model",
        reasoningLevel: "high", parentNotifications: "off",
      });
      const { id } = app.team.workers[0];
      const pool = JSON.parse(String(await callAgentTool("orchestrator_available_workers", {}, context)));
      expect(pool.workers).toMatchObject([{ id, reasoningLevel: "", reasoningLevels: ["high"] }]);
      await expect(callAgentTool(delegate, { roleId: id, task: "Another review", reasoningLevel: "unsupported" }, context))
        .rejects.toThrow(/does not support this reasoning level/);

      app.fail(rootId);
      await expect(callRpc("reserve.route", { threadId: rootId }, caller)).resolves.toBeNull();
      await expect(app.handoff(rootId)).rejects.toThrow(/no longer has the requested fallback/);
      app.started.get(rootId)!.status = "idle";

      const source = app.fail(app.worker.threadId);
      await emitThreadEvent("experimental_thread.settled", { thread: source, outcome: "failed", error: "Quota exhausted" });
      expect(app.send).not.toHaveBeenCalled();
      const next = await app.handoff(app.worker.threadId);
      const continued = app.started.get(next.id)!;
      continued.status = "idle";
      await emitThreadEvent("experimental_thread.settled", { thread: continued, outcome: "completed", lastAssistantText: "Review complete." });
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: app.worker.threadId }, context))))
        .toMatchObject({ status: "idle", result: "Review complete." });
      expect(app.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: rootId, senderThreadId: next.id }));
      await callAgentTool(followUp, { assignmentId: app.worker.threadId, task: "Check tests too" }, context);
      expect(app.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: next.id }));
    } finally {
      await app.harness.lifecycle.dispose();
    }
  });

  it("uses the next role model when the primary worker is rejected before startup", async () => {
    const app = await setupReserves({ rejectFirstWorker: true });
    const { callAgentTool } = app.harness.behavior;
    try {
      expect(app.calls.map(({ providerId }) => providerId)).toEqual(["codex", "claude-code", "pi"]);
      expect(app.calls.at(-1)?.input?.[0]).toMatchObject({ visibility: "agent-only", text: expect.stringContaining("Switching to pi / reserve") });
      await expect(callAgentTool(readChat, {}, { projectId, threadId: app.lead.threadId }))
        .resolves.toContain("Switching to pi / reserve");
    } finally {
      await app.harness.lifecycle.dispose();
    }
  });

  it("keeps running workers in the same room when their lead switches", async () => {
    const app = await setupReserves();
    const { callAgentTool, emitThreadEvent } = app.harness.behavior;
    try {
      app.fail(app.lead.threadId);
      const replacement = await app.handoff(app.lead.threadId);
      expect(app.calls.at(-1)?.input?.at(-1)).toMatchObject({ text: expect.stringContaining(app.worker.threadId) });
      const newLead = { projectId, threadId: replacement.id };
      await expect(callAgentTool(readChat, {}, newLead)).resolves.toContain("Inspect the diff");
      await expect(callAgentTool(completeTeam, { result: "done" }, newLead)).rejects.toThrow(/unfinished worker assignments/);
      const worker = app.started.get(app.worker.threadId)!;
      worker.status = "idle";
      await emitThreadEvent("experimental_thread.settled", { thread: worker, outcome: "completed", lastAssistantText: "Review complete." });
      expect(app.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: replacement.id }));
      await expect(callAgentTool(completeTeam, { result: "Team complete." }, newLead)).resolves.toContain("Team result recorded");
      expect(JSON.parse(String(await callAgentTool(assignmentResult, { assignmentId: app.lead.threadId }, context))))
        .toMatchObject({ status: "completed", result: "Team complete." });

      const activeLead = app.started.get(replacement.id)!;
      activeLead.status = "idle";
      const round = JSON.parse(String(await callAgentTool(followUpTeam, {
        assignmentId: app.lead.threadId, task: "Уточни проверку.", newRound: true,
      }, context)));
      expect(round).toMatchObject({ threadId: app.lead.threadId, activeThreadId: replacement.id });
      await callAgentTool(followUp, { assignmentId: app.worker.threadId, task: "Проверь уточнение." }, newLead);
      await callAgentTool(completeTeam, { assignmentId: round.assignmentId, result: "Уточнение проверено." }, newLead);
      for (let count = 0; count < 2; count++) {
        await emitThreadEvent("experimental_thread.settled", { thread: activeLead, outcome: "completed", lastAssistantText: "Team complete." });
      }
      const roundNotices = app.send.mock.calls.filter(([args]) =>
        args.threadId === rootId && JSON.stringify(args.input).includes(`Assignment ${round.assignmentId}`));
      expect(roundNotices).toHaveLength(1);
      expect(JSON.stringify(roundNotices[0])).toContain("Уточнение проверено.");
    } finally {
      await app.harness.lifecycle.dispose();
    }
  });
});
