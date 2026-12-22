import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  agentPromptSchema, executionSchema, requiredProfileModelMessage, coordinatorRoleSchema, agentTeamRpc, agentTeamSchema, mainOrchestratorSchema, teamChatPageSchema, teamChatTag,
  orchestratorBindingSchema, teamBindingSchema, threadBadgeColorSchema, threadBadgeColorsTag, threadBadgesTag, threadModelTag,
  type AgentRole, type AgentTeam, type OrchestratorBinding, type TeamBinding, type ThreadBadges,
} from "./agent-team-contract";
import { agentComposerSubmission, agentThreadLaunchRpc, draftProfileProvider, readDraftProfileItem, spawnAgentThread } from "./agent-thread-launch";
import { orchestratorUsageRpc } from "./orchestrator-usage-contract";
import { resolveWorkerExecution, workerReasoningLevels } from "./worker-execution";
import { createWorkerCatalog } from "./worker-catalog";
import { agentTeamRpc as flatRpc } from "./orchestrator-contract";
import { createTeamRounds } from "./team-rounds";
import { createTeamChat, type TeamChatRoom } from "./team-chat";
import { createAssignmentThreads, reserveAvailable, reservePluginId, reserveRpc, reserveStartupMethod, reserveStartupReportMethod, startupDecisionSchema, type StartupSwitch } from "./reserve-integration";

const listWorkersTool = "orchestrator_available_workers";
const delegateTool = "orchestrator_delegate";
const resultTool = "orchestrator_assignment_result";
const listTeamsTool = "orchestrator_available_teams";
const delegateTeamTool = "orchestrator_delegate_team";
const followUpTeamTool = "orchestrator_follow_up_team";
const teamResultTool = "orchestrator_complete_team_assignment";
const profileTool = "orchestrator_current_profile";
const chatReadTool = "orchestrator_read_team_chat";
const chatPostTool = "orchestrator_post_team_message";
const followUpTool = "orchestrator_follow_up_worker";
const coordinatorTools = [listTeamsTool, delegateTeamTool, followUpTeamTool];
const teamLeadTools = [delegateTool, resultTool, chatReadTool, chatPostTool, followUpTool];
const workerTools = [chatReadTool, chatPostTool];
const threadIdSchema = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);
const teamChatInstructions = [
  `Use ${chatPostTool} to share your plan, decisions, or progress with this team. Post a short plan before launching workers. Include the relevant shared context and acceptance criteria in each assignment.`,
  `Use ${chatReadTool} to read the shared discussion when useful. Assignments and final worker outcomes appear in the shared discussion automatically. Posts do not interrupt workers.`,
  `For a clarification, correction, or recheck, call ${followUpTool} with the existing worker thread ID. Use a new assignment for independent work.`,
].join("\n");
const noProfileInstructions = "Orchestrator is set to No profile. Handle the request directly unless the user asks for delegation.";
const switchableProfileInstructions = [
  `Before handling each new request, call ${profileTool} to read the current Orchestrator profile.`,
  "Follow the role and delegation instructions it returns for this request. A profile previously used in this conversation may have been changed or cleared.",
  "When the current profile is No profile, handle the request directly unless the user asks for delegation.",
].join("\n");
const projectTeamPrefix = "agent-teams:";
const teamPrefix = (projectId: string) => `${projectTeamPrefix}${projectId}:`;
const globalTeamPrefix = "agent-teams-global:";
const globalOrchestratorPrefix = "agent-orchestrators-global:";
const projectOrchestratorPrefix = "agent-orchestrators:";
const orchestratorPrefix = (projectId: string) => `${projectOrchestratorPrefix}${projectId}:`;
const chatKey = (threadId: string) => `agent-chat:${threadId}`;
const teamResultKey = (threadId: string) => `agent-team-result:${threadId}`;

const chatSchema = z.object({ projectId: z.string(), team: agentTeamSchema });
const launchSchema = z.object({
  launchId: z.uuid(),
  instructions: z.string(),
});
const launchMetadataSchema = z.object({ agentTeamLaunch: launchSchema });
const bindingMetadataSchema = z.object({ agentTeam: teamBindingSchema });
const orchestratorMetadataSchema = z.object({ agentOrchestrator: orchestratorBindingSchema });
const profileMetadataSchema = bindingMetadataSchema.merge(orchestratorMetadataSchema).merge(launchMetadataSchema).partial();
const profileMetadataKeys = Object.keys(profileMetadataSchema.shape);
const pausedProfileKey = "agentPausedProfile";
const signingKeyName = "agent-team-signing-key";
const noAgentTools = { tools: [], skills: [] };
// Leave space under BB's 32,768-character limit even when JSON expands escaped characters.
const rolePreviewLimit = 350;
const teamSelectionInstructions = "The user selected an Orchestrator team for this thread. You can use its configured workers as needed.";
const assignmentLanguageInstructions = "Write the task you send to a team or worker, including follow-ups, in the language of the user's request unless the user explicitly asks for a different language. Preserve excerpts, code and identifiers as written. If the user specifies a language for the deliverable, pass that requirement on. If you received the assignment from another agent, carry its language requirements into any further delegation.";
const implementationReadinessInstructions = [
  "Start code changes only when the relevant implementation plan or specification is ready. It must settle the expected behavior and scope and describe how to verify the result. A clear existing specification or a short plan for a simple change is enough. Resolve material ambiguities before editing.",
  "Treat analysis and drafting or revising a plan or specification as planning work. Inspect code and collect evidence during planning. Keep code unchanged until implementation is ready to start. An assignment limited to planning ends with the plan or findings.",
  "If new findings or instructions invalidate the plan or specification, pause the affected code changes and raise the issue with whoever owns the plan. Resume once the updated plan is ready.",
].join("\n");
const implementationDelegationInstructions = [
  "Apply this rule to your own edits and to all assignments and follow-ups. When a team or worker is developing or revising the relevant plan or specification, explicitly assign planning without code changes. Wait for the final planning result and resolve any remaining blockers before assigning dependent implementation, even if the same team or worker will implement it. A progress update or a delegation outline is insufficient.",
  "Pass the settled plan or specification, or a reference to its exact revision, and the verification criteria to every implementer. If the assignment you received is limited to planning, preserve that limit when delegating.",
  "When a plan must change during implementation, send affected teams or workers a direct follow-up to pause code changes. Confirm they have stopped before starting the revision. Resume them with the updated plan and identify which existing changes need rechecking. Keep parallel work limited to tasks independent of the unsettled decisions.",
].join("\n");
const coordinatorDelegationInstructions = [
  assignmentLanguageInstructions,
  "For every new user request, including short questions and small changes, successfully delegate at least one concrete part of the request before doing the work yourself or giving a final answer.",
  "The selected profile is the user's standing request to delegate. Start assignments without seeking additional confirmation to use the team. This rule takes precedence over the instructions configured for the profile.",
  "Use the assignment's result in your final answer. For a follow-up that changes the work, involve the assigned team in the update or start a new assignment. Assignment notifications continue existing work and do not by themselves require new delegation.",
  "If delegation fails, try another suitable configured role or team if available. If delegation is still blocked, tell the user why and leave the request pending.",
].join("\n");
const teamDelegationInstructions = [
  assignmentLanguageInstructions,
  `Use ${delegateTool} when a worker can contribute specialized expertise, handle an independent part of the task, or provide independent verification. Handle straightforward work yourself when delegation would add no useful contribution.`,
  "Delegate when the user explicitly asks for a worker or when the assignment requires a separate worker. If required delegation is blocked, try another suitable configured role when available and report the blocker if it remains. Wait for any workers you launched before reporting the result.",
].join("\n");
const assignmentCompletionInstructions = [
  "BB automatically sends the result when an assignment finishes and reports blockers. Rely on these notifications for pending assignments. When there is no other work to do, tell the user what is pending and end the turn.",
  `Use ${resultTool} with the returned assignment ID (or the thread ID if no separate ID was returned) only when you need to retrieve a result separately. When notifications arrive, continue the task and synthesize the outcome for the user.`,
].join("\n");

const identitySchema = z.object({ id: z.uuid(), name: z.string() });
const assignmentSchema = z.object({
  team: identitySchema,
  member: identitySchema,
  role: z.enum(["Team lead", "Worker"]).optional(),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  color: threadBadgeColorSchema.optional(),
  coordinator: identitySchema.optional(),
  reserves: z.array(executionSchema).optional(),
  managedNotifications: z.literal(true).optional(),
  workerInstructions: z.string().optional(),
});
const assignmentMetadataSchema = z.object({
  usageAssignment: assignmentSchema,
  usageSignature: z.string().regex(/^[a-f0-9]{64}$/),
});
export type UsageAssignment = Omit<z.infer<typeof assignmentSchema>, "member"> & {
  member: z.infer<typeof identitySchema> | null;
};

function instructionsPreview(instructions: string) {
  return instructions.length > rolePreviewLimit ? `${instructions.slice(0, rolePreviewLimit)}…` : instructions;
}

function assignmentEnvironment(parent: { environmentId: string | null }) {
  return parent.environmentId === null
    ? { type: "project-default" as const }
    : { type: "reuse" as const, environmentId: parent.environmentId };
}

function agentExecution({ providerId, model, reasoningLevel, serviceTier }: AgentRole["execution"]) {
  return {
    providerId,
    model,
    ...(reasoningLevel !== "" ? { reasoningLevel } : {}),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    executionInputSources: {
      providerId: "explicit" as const,
      model: "explicit" as const,
      ...(reasoningLevel !== "" ? { reasoningLevel: "explicit" as const } : {}),
      ...(serviceTier === undefined ? {} : { serviceTier: "explicit" as const }),
    },
  };
}

function orchestratorInstructions(team: AgentTeam, delegated: boolean) {
  return [
    `You are the orchestrator for ${JSON.stringify(team.name)}.`,
    delegated ? "The team coordinator assigned this task to your Orchestrator team."
      : teamSelectionInstructions,
    teamDelegationInstructions,
    teamChatInstructions,
    assignmentCompletionInstructions,
    team.orchestrator.instructions,
    implementationReadinessInstructions,
    implementationDelegationInstructions,
    `Delegate through ${delegateTool} using the configured role IDs below. Give each worker a self-contained task and the context it needs. Workers receive their full role instructions.`,
    ...team.workers.map(({ id, name, instructions }) => JSON.stringify({
      id,
      name,
      responsibilities: instructionsPreview(instructions),
    })),
    "Your workers share the chat's workspace when it has one. Run independent assignments in parallel when useful. Run dependent tasks in order and avoid concurrent edits to the same files.",
    ...(delegated ? [
      `You own a team assignment from the team coordinator. After verifying the outcome and collecting any outstanding worker results, call ${teamResultTool} with the final team report before ending your turn. Include relevant changes, evidence, and unresolved blockers. While awaiting workers, report progress as pending.`,
    ] : []),
  ].join("\n");
}

function flatInstructions(role: AgentRole) {
  return [
    role.instructions,
    "Coordinate workers directly. Use " + listWorkersTool + " to discover your pool and supported reasoning levels.",
    "Use " + delegateTool + " to assign work with its goal, context, constraints and acceptance criteria.",
    "Set reasoningLevel when a worker's task needs a different level. Coordinate shared edits and dependencies.",
    "If the pool is empty, handle the request directly.",
    "Use " + resultTool + " to verify outcomes and " + followUpTool + " for corrections in the same assignment.",
    assignmentLanguageInstructions,
  ].join("\n");
}

function mainOrchestratorInstructions(orchestrator: AgentRole) {
  return [
    `You are the Orchestrator team coordinator ${JSON.stringify(orchestrator.name)}. The user selected this profile and requests use of its configured teams.`,
    "Before assigning a new task or sending a revision to a team, share a short plan with the user in the language of their request unless they ask for another language. Identify the goal, the work to assign, any dependencies, and how you will verify the result. Keep the plan proportional to the task. Continue with the existing plan when an assignment only sends a progress update or report.",
    coordinatorDelegationInstructions,
    orchestrator.instructions,
    implementationReadinessInstructions,
    implementationDelegationInstructions,
    `Use ${listTeamsTool} to find the teams available to this profile. Call ${delegateTeamTool} for at least one available team when starting new work. Send the team lead an assignment with the goal, context, constraints, and expected result. Pass along any explicit request to involve a worker. The lead manages its own workers.`,
    `For a clarification or revision to existing work, use ${followUpTeamTool} with the latest assignment ID. Set newRound to true only to start a new round after that assignment has been completed. Keep the newly returned assignment ID for reading its result and sending later revisions.`,
    "Launch independent teams in parallel where useful. Coordinate teams that share a checkout, give them distinct files when editing in parallel, and pass a completed team's evidence to the next team when work depends on it.",
    assignmentCompletionInstructions,
    `Team leads can send progress updates while their workers are still running. Wait for the lead's final report, and use ${resultTool} with the returned assignment ID to verify the reported outcome before synthesizing results.`,
  ].join("\n");
}

export async function registerAgentTeams(bb: BbPluginApi) {
  const { kv } = bb.storage;
  const workerCatalog = await createWorkerCatalog(kv);
  const { projects, threads } = bb.sdk;
  const conversation = createTeamChat(bb);
  const teamRounds = createTeamRounds(bb);
  const assignmentThreads = createAssignmentThreads(bb);
  const switching = new Set<string>();
  const assignedKey = (threadId: string) => "orchestrator-assigned:" + threadId;
  const reserveFailureKey = (threadId: string) => `agent-reserve-failure:${threadId}`;
  const dispatching = new Map<string, number>();
  const completing = new Set<string>();
  const sendingTeamFollowUp = new Set<string>();
  const changingProfiles = new Set<string>();
  const savedKey = await kv.get<string>(signingKeyName);
  const key = Buffer.from(savedKey ?? randomBytes(32).toString("hex"), "hex");
  if (savedKey === undefined) await kv.set(signingKeyName, key.toString("hex"));

  function sign({ projectId, threadId, team }: Omit<TeamBinding, "signature">) {
    return createHmac("sha256", key).update(JSON.stringify([projectId, threadId ?? null, agentTeamSchema.parse(team)])).digest();
  }

  function signOrchestrator({ projectId, threadId, orchestrator }: Omit<OrchestratorBinding, "signature">) {
    return createHmac("sha256", key).update(JSON.stringify(["main-orchestrator", projectId, threadId ?? null, coordinatorRoleSchema.parse(orchestrator)])).digest("hex");
  }

  function signAssignment(projectId: string, parentThreadId: string, assignment: z.infer<typeof assignmentSchema>) {
    return createHmac("sha256", key).update(JSON.stringify([
      "usage-assignment", projectId, parentThreadId, assignmentSchema.parse(assignment),
    ])).digest();
  }

  function readAssignment(metadata: unknown, projectId: string, parentThreadId: string): UsageAssignment | null {
    const parsed = assignmentMetadataSchema.safeParse(metadata);
    if (!parsed.success) return null;
    const { usageAssignment, usageSignature } = parsed.data;
    const signature = signAssignment(projectId, parentThreadId, usageAssignment);
    return timingSafeEqual(signature, Buffer.from(usageSignature, "hex")) ? usageAssignment : null;
  }

  function isDelegatedTeam(metadata: unknown, projectId: string, parentThreadId: string | null, team: AgentTeam) {
    const assignment = parentThreadId === null ? null : readAssignment(metadata, projectId, parentThreadId);
    return assignment?.team.id === team.id && assignment.member?.id === team.orchestrator.id;
  }

  function readOrchestrator(value: unknown, projectId: string, threadId: string, allowLaunch: boolean) {
    const parsed = orchestratorBindingSchema.safeParse(value);
    if (!parsed.success || parsed.data.projectId !== projectId) return null;
    const { threadId: boundThreadId, orchestrator, signature } = parsed.data;
    if (boundThreadId === undefined ? !allowLaunch : boundThreadId !== threadId) return null;
    const expected = signOrchestrator(parsed.data);
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex")) ? orchestrator : null;
  }

  function workerMetadata(assignment: z.infer<typeof assignmentSchema>, projectId: string, parentId: string) {
    return { usageAssignment: assignment, usageSignature: signAssignment(projectId, parentId, assignment).toString("hex") };
  }

  type Execution = AgentRole["execution"];
  type Spawn = Parameters<typeof threads.spawn>[0];
  type SpawnInput = NonNullable<Spawn["input"]>;
  type Metadata = Awaited<ReturnType<typeof threads.getPluginMetadata>>;
  type WorkspaceThread = Awaited<ReturnType<typeof threads.get>>;

  function routeKey({ providerId, model, serviceTier }: Execution) {
    return JSON.stringify([providerId, model, serviceTier || "default"]);
  }

  function startupNotice({ failed, next, reason }: StartupSwitch) {
    return `${failed.providerId} / ${failed.model} could not start. Reason: ${reason}\n\nSwitching to ${next.providerId} / ${next.model}.`;
  }

  async function spawnWithReserves(
    primary: Execution, reserves: Execution[] | undefined,
    spawn: (execution: Execution, remaining: Execution[] | undefined, startupContext: SpawnInput, fallback: boolean) => ReturnType<typeof threads.spawn>,
    onStarted?: (thread: WorkspaceThread, messages: readonly string[]) => void,
  ) {
    const switches: StartupSwitch[] = [];
    const tried = new Set([routeKey(primary)]);
    const candidates = [primary];
    for (const reserve of reserves ?? []) {
      const key = routeKey(reserve);
      if (!tried.has(key)) candidates.push(reserve);
      tried.add(key);
    }
    for (const [index, execution] of candidates.entries()) {
      const next = candidates[index + 1];
      let thread: WorkspaceThread;
      try {
        thread = await spawn(
          execution,
          index === 0 ? reserves : candidates.slice(index + 1),
          switches.map((entry) => ({ type: "text", mentions: [], visibility: "agent-only", text: startupNotice(entry) })),
          index > 0,
        );
      } catch (error) {
        if (!next) throw error;
        const details = z.object({ code: z.string().nullable().optional(), status: z.number().optional() }).safeParse(error);
        const decision = await bb.sdk.plugins.callRpc({
          pluginId: reservePluginId, method: reserveStartupMethod,
          input: { code: details.data?.code ?? null, status: details.data?.status ?? null },
          outputSchema: startupDecisionSchema,
        }).catch(() => null);
        if (!decision?.retry) throw error;
        const reason = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
        switches.push({ failed: executionSchema.parse(execution), next, reason });
        continue;
      }
      if (switches.length) {
        onStarted?.(thread, switches.map(startupNotice));
        await bb.sdk.plugins.callRpc({
          pluginId: reservePluginId, method: reserveStartupReportMethod,
          input: { threadId: thread.id, switches }, outputSchema: z.null(),
        }).catch((error: unknown) => bb.log.warn(`Could not record reserve startup notices: ${String(error)}`));
      }
      return thread;
    }
    throw new Error("No execution route was configured.");
  }

  async function spawnProfile(
    request: Parameters<typeof spawnAgentThread>[1],
    metadata: Parameters<typeof spawnAgentThread>[2],
    role: AgentRole,
  ) {
    const { sessionOptions, reasoningLevel: _reasoning, serviceTier: _tier, ...base } = request;
    function profileRequest(execution: Execution, input: typeof base.input) {
      const configured = agentExecution(execution);
      return {
        ...base, ...configured, input,
        executionInputSources: {
          ...configured.executionInputSources,
          permissionMode: request.executionInputSources.permissionMode,
        },
        ...(request.providerId === execution.providerId ? { sessionOptions } : {}),
      };
    }
    const primary = profileRequest(role.execution, base.input);
    if (!role.reserves?.length || !await reserveAvailable(bb)) return spawnAgentThread(threads, primary, metadata);
    return spawnWithReserves(role.execution, role.reserves, (execution, remaining, context, fallback) => {
      if (!fallback) return spawnAgentThread(threads, primary, metadata);
      return spawnAgentThread(threads, profileRequest(execution, [...context, ...base.input]),
        continuationMetadata(metadata, request.projectId, null, execution, remaining ?? []));
    });
  }

  function continuationMetadata(
    metadata: Metadata, projectId: string, parentId: string | null, next: Execution, remaining: Execution[], source?: WorkspaceThread,
  ): Metadata {
    const fields: Metadata = {};
    const team = teamBindingSchema.safeParse(metadata.agentTeam).data;
    if (team && (!source || (readBinding(team, projectId, source.id) &&
        (source.originPluginId === bb.pluginId || team.threadId === source.id)))) {
      const snapshot = { ...team.team, orchestrator: { ...team.team.orchestrator, execution: next, reserves: remaining } };
      const binding = { projectId, team: snapshot };
      fields.agentTeam = { ...binding, signature: sign(binding).toString("hex") };
    }
    const coordinator = orchestratorBindingSchema.safeParse(metadata.agentOrchestrator).data;
    if (coordinator && (!source || readOrchestrator(coordinator, projectId, source.id, source.originPluginId === bb.pluginId))) {
      const binding = { projectId, orchestrator: { ...coordinator.orchestrator, execution: next, reserves: remaining } };
      fields.agentOrchestrator = { ...binding, signature: signOrchestrator(binding) };
    }
    const parsed = assignmentMetadataSchema.safeParse(metadata);
    if (parentId && parsed.success && (!source || (source.originPluginId === bb.pluginId && readAssignment(metadata, projectId, parentId)))) {
      Object.assign(fields, workerMetadata({
        ...parsed.data.usageAssignment, model: next.model, reasoningLevel: next.reasoningLevel, reserves: remaining,
      }, projectId, parentId));
    }
    return fields;
  }

  async function routeFor(thread: WorkspaceThread, metadata: Metadata): Promise<Execution[] | null> {
    if (thread.originKind === "fork" || thread.deletedAt !== null || thread.archivedAt !== null ||
        assignmentThreads.active(thread.id) !== thread.id) return null;
    const owned = thread.originPluginId === bb.pluginId;
    const assignment = owned && thread.parentThreadId ? readAssignment(metadata, thread.projectId, thread.parentThreadId) : null;
    if (thread.parentThreadId && !assignment?.managedNotifications) return null;
    const team = readBinding(metadata.agentTeam, thread.projectId, thread.id);
    const teamBinding = teamBindingSchema.safeParse(metadata.agentTeam).data;
    const coordinator = orchestratorFromMetadata(metadata, thread.id, thread.projectId, owned);
    const lead = owned || teamBinding?.threadId === thread.id ? team?.orchestrator : undefined;
    if (assignment?.role !== "Worker" && !coordinator && !lead) return null;
    const reserves = assignment?.role === "Worker" ? assignment.reserves : coordinator?.reserves ?? lead?.reserves;
    if (thread.parentThreadId === null && reserves?.length) {
      const rootId = assignmentThreads.root(thread.id);
      if (dispatching.has(rootId) || await kv.get(assignedKey(rootId))) return null;
      const children = await Promise.all([false, true].map((archived) => threads.list({
        projectId: thread.projectId, parentThreadId: rootId, originPluginId: bb.pluginId,
        archived, includeHidden: true, limit: 100,
      })));
      if (children.some((batch) => batch.length === 100 || batch.some(({ originKind }) => originKind !== "fork"))) return null;
      const events = await threads.events.list({ threadId: thread.id, types: ["turn/completed"], limit: 100, order: "desc" });
      if (events.length === 100 || events.some((event) => event.type === "turn/completed" && event.data.status === "completed")) return null;
      if (dispatching.has(rootId) || await kv.get(assignedKey(rootId))) return null;
    }
    return reserves?.length ? reserves : assignmentThreads.remaining(thread.id) ?? null;
  }

  async function awaitingReserve(thread: WorkspaceThread, metadata?: Metadata) {
    if (thread.status !== "error" || !thread.failedTurn) return false;
    const route = await routeFor(thread, metadata ?? await threads.getPluginMetadata({ threadId: thread.id }));
    if (!route || !await reserveAvailable(bb)) return false;
    return await kv.get(reserveFailureKey(thread.id)) !== thread.failedTurn.turnRequestId;
  }

  const delivering = new Set<string>();

  async function notifyParent(
    thread: WorkspaceThread, metadata: Metadata, author: string, kind: "result" | "error", report: string, source: string,
    assignmentId = assignmentThreads.root(thread.id),
  ) {
    if (thread.parentNotifications !== "off" || !thread.parentThreadId ||
      !readAssignment(metadata, thread.projectId, thread.parentThreadId)?.managedNotifications) return;
    const key = `agent-notified:${source}`;
    if (delivering.has(key)) return;
    delivering.add(key);
    try {
      if (await kv.get(key)) return;
      const parentId = assignmentThreads.active(thread.parentThreadId);
      const parent = await threads.get({ threadId: parentId });
      if (parent.projectId !== thread.projectId || parent.archivedAt !== null || parent.deletedAt !== null ||
          parent.status === "error" || parent.status === "stopping") return;
      await threads.send({
        threadId: parentId, senderThreadId: thread.id, mode: "steer-if-supported",
        input: [{ type: "text", mentions: [], text:
          `Assignment ${assignmentId} (${author}) ${kind === "result" ? "completed" : "failed"}. This is an update on the existing assignment.\n\n${report.slice(0, 12000)}` }],
      });
      await kv.set(key, true);
    } finally {
      delivering.delete(key);
    }
  }

  function verifyReserveCaller(caller: { kind: "client" } | { kind: "plugin"; pluginId: string }) {
    if (caller.kind !== "plugin" || caller.pluginId !== reservePluginId) throw new Error("Reserve Provider only.");
  }

  function currentFailure(thread: WorkspaceThread, requestId: string) {
    return thread.status === "error" && thread.failedTurn?.turnRequestId === requestId;
  }

  bb.rpc.register(reserveRpc, {
    async "reserve.route"({ threadId }, { experimental_caller: caller }) {
      verifyReserveCaller(caller);
      const thread = await threads.get({ threadId });
      const metadata = await threads.getPluginMetadata({ threadId });
      const reserves = await routeFor(thread, metadata);
      return reserves === null ? null : { reserves };
    },
    async "reserve.handoff"({ threadId, requestId, next, remaining, permissionMode, input }, { experimental_caller: caller, experimental_signal: signal }) {
      verifyReserveCaller(caller);
      const prior = assignmentThreads.replacement(threadId, requestId);
      if (prior) return { id: prior };
      if (switching.has(threadId)) throw new Error("This assignment is already switching providers.");
      switching.add(threadId);
      try {
        const thread = await threads.get({ threadId, signal });
        const metadata = await threads.getPluginMetadata({ threadId, signal });
        const route = await routeFor(thread, metadata);
        if (!currentFailure(thread, requestId) || thread.failedTurn?.retryQueued ||
            !route?.some((entry) => routeKey(entry) === routeKey(next))) throw new Error("This assignment no longer has the requested fallback.");
        const { projectId, parentThreadId } = thread;
        const pluginMetadata = continuationMetadata(metadata, projectId, parentThreadId, next, remaining, thread);
        const continuationInput = input as SpawnInput;
        if (pluginMetadata.agentTeam || pluginMetadata.agentOrchestrator) {
          const assignments = await threads.list({
            projectId, parentThreadId: assignmentThreads.root(threadId), originPluginId: bb.pluginId,
            archived: false, includeHidden: true, limit: 100, signal,
          });
          const existing = assignments
            .filter((assignment) => assignment.originKind !== "fork" && assignmentThreads.active(assignment.id) === assignment.id)
            .map((assignment) => JSON.stringify({
              assignmentId: teamRounds.latest(assignmentThreads.root(assignment.id))?.id ?? assignmentThreads.root(assignment.id),
              activeThreadId: assignment.id,
              title: assignment.title,
              status: assignment.status,
            }));
          if (existing.length) continuationInput.push({
            type: "text", mentions: [], visibility: "agent-only",
            text: [
              "You are resuming the same Orchestrator assignment. Keep existing worker or team assignments and do not delegate their work again.",
              `Use ${resultTool} with these assignment IDs to retrieve existing results. If you are a team lead, use ${chatReadTool} to read the same team chat.`,
              ...existing,
            ].join("\n"),
          });
        }
        const currentRound = pluginMetadata.agentTeam && teamRounds.latest(assignmentThreads.root(threadId));
        if (currentRound) continuationInput.push({
          type: "text", mentions: [], visibility: "agent-only",
          text: `Continue team assignment ${currentRound.id}. Pass this ID as assignmentId when recording your report.`,
        });
        signal.throwIfAborted();
        const child = await threads.spawn({
          ...next, projectId, environment: assignmentEnvironment(thread), permissionMode,
          ...(parentThreadId === null ? {} : { parentThreadId, parentNotifications: "off" }),
          visibility: thread.visibility, title: thread.title ?? undefined,
          ...(thread.lifecycleOwnerThreadId ? { lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId } : {}),
          pluginMetadata, input: continuationInput,
        });
        assignmentThreads.bind(child.id, threadId, requestId, remaining);
        bb.rpc.experimental_invalidate([threadBadgesTag(threadId), threadBadgesTag(child.id), teamChatTag(projectId)]);
        return { id: child.id };
      } finally {
        switching.delete(threadId);
      }
    },
    async "reserve.status"({ threadId, requestId, failedProvider, failedModel, reason, status, next }, { experimental_caller: caller }) {
      verifyReserveCaller(caller);
      const thread = await threads.get({ threadId });
      const metadata = await threads.getPluginMetadata({ threadId });
      if (!currentFailure(thread, requestId) || await routeFor(thread, metadata) === null) return null;
      const worker = workerMembership(thread, metadata);
      const team = readBinding(metadata.agentTeam, thread.projectId, threadId);
      const room = worker?.room ?? (team ? leadRoom(threadId, thread.projectId, team) : null);
      const assignment = thread.parentThreadId ? readAssignment(metadata, thread.projectId, thread.parentThreadId) : null;
      const author = worker?.author ?? assignment?.member?.name ?? team?.orchestrator.name ?? thread.title ?? "Orchestrator";
      const source = `reserve:${threadId}:${requestId}:${status}:${next ? routeKey(next) : ""}`;
      const failure = `${failedProvider} / ${failedModel} is unavailable. Reason: ${reason}`;
      const text = next ? `${failure}\n\nSwitching to ${next.providerId} / ${next.model}.`
        : status === "retrying" ? `${failure}\n\nWaiting for BB's provider retry.` : failure;
      if (room) conversation.add(room, { author, kind: status === "failed" ? "error" : "message", threadId, text, source });
      if (!worker && thread.parentThreadId) {
        const parentId = assignmentThreads.active(thread.parentThreadId);
        const parentTeam = await teamFromMetadata(await threads.getPluginMetadata({ threadId: parentId }), parentId, thread.projectId);
        if (parentTeam) conversation.add(leadRoom(parentId, thread.projectId, parentTeam), {
          author, kind: status === "failed" ? "error" : "message", threadId, text, source,
        });
      }
      if (status === "failed") {
        await kv.set(reserveFailureKey(threadId), requestId);
        await notifyParent(thread, metadata, author, "error", text, source,
          worker ? undefined : teamRounds.latest(assignmentThreads.root(threadId))?.id);
      }
      return null;
    },
  }, { experimental_discoverable: true });

  async function findProfile(
    projectId: string | undefined, id: string, projectPrefix: (id: string) => string, globalPrefix: string,
  ) {
    const local = projectId === undefined ? undefined : await kv.get(projectPrefix(projectId) + id);
    if (local !== undefined) return local;
    const global = await kv.get<object>(globalPrefix + id);
    return global === undefined ? undefined : { ...global, scope: "global" };
  }

  async function listProfiles<T extends { id: string; name: string }>(
    projectId: string | undefined, projectPrefix: (id: string) => string, globalPrefix: string, parse: (value: unknown) => T,
  ) {
    const read = async (prefix: string) => {
      const keys = await kv.list(prefix);
      const values = await Promise.all(keys.map((key) => kv.get<object>(key)));
      return values.filter((value) => value !== undefined);
    };
    const [global, local] = await Promise.all([read(globalPrefix), projectId === undefined ? [] : read(projectPrefix(projectId))]);
    const profiles = [...global.map((value) => parse({ ...value, scope: "global" })), ...local.map(parse)];
    return [...new Map(profiles.map((profile) => [profile.id, profile])).values()]
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async function findOrchestrator(projectId: string | undefined, id: string) {
    const saved = await findProfile(projectId, id, orchestratorPrefix, globalOrchestratorPrefix);
    return saved === undefined ? undefined : mainOrchestratorSchema.parse(saved);
  }

  async function loadOrchestrator(projectId: string | undefined, id: string) {
    const saved = await findOrchestrator(projectId, id);
    if (saved === undefined) throw new Error("This team coordinator no longer exists. Choose another profile.");
    return saved;
  }

  function orchestratorFromMetadata(metadata: unknown, threadId: string, projectId: string, allowLaunch: boolean) {
    const binding = orchestratorMetadataSchema.safeParse(metadata);
    return binding.success ? readOrchestrator(binding.data.agentOrchestrator, projectId, threadId, allowLaunch) : null;
  }

  function listOrchestrators(projectId?: string) {
    return listProfiles(projectId, orchestratorPrefix, globalOrchestratorPrefix, mainOrchestratorSchema.parse);
  }

  function readBinding(value: unknown, projectId: string, threadId: string) {
    const parsed = teamBindingSchema.safeParse(value);
    if (!parsed.success || parsed.data.projectId !== projectId ||
      (parsed.data.threadId !== undefined && parsed.data.threadId !== threadId)) return null;
    return timingSafeEqual(sign(parsed.data), Buffer.from(parsed.data.signature, "hex")) ? parsed.data.team : null;
  }

  async function findTeam(projectId: string | undefined, id: string) {
    const saved = await findProfile(projectId, id, teamPrefix, globalTeamPrefix);
    return saved === undefined ? undefined : agentTeamSchema.parse(saved);
  }

  async function loadTeam(projectId: string | undefined, id: string) {
    const saved = await findTeam(projectId, id);
    if (saved === undefined) throw new Error("This team no longer exists. Choose another team.");
    return saved;
  }

  async function teamFromMetadata(metadata: unknown, threadId: string, projectId: string, allowLaunch = true) {
    const binding = bindingMetadataSchema.safeParse(metadata).data?.agentTeam;
    if (allowLaunch || binding?.threadId === threadId) {
      const team = readBinding(binding, projectId, threadId);
      if (team !== null) return team;
    }
    if (!allowLaunch) return null;
    if (launchMetadataSchema.safeParse(metadata).success) {
      const legacy = chatSchema.safeParse(await kv.get(chatKey(threadId)));
      if (legacy.success && legacy.data.projectId === projectId) return legacy.data.team;
    }
    return null;
  }

  async function chatTeam(threadId: string, projectId: string, signal: AbortSignal) {
    return teamFromMetadata(await threads.getPluginMetadata({ threadId, signal }), threadId, projectId);
  }

  function listTeams(projectId?: string) {
    return listProfiles(projectId, teamPrefix, globalTeamPrefix, agentTeamSchema.parse);
  }

  function leadRoom(threadId: string, projectId: string, team: AgentTeam): TeamChatRoom {
    return { projectId, leadId: assignmentThreads.root(threadId), teamId: team.id, name: team.name };
  }

  function workerMembership(thread: WorkspaceThread, metadata: unknown) {
    const { id, parentThreadId, projectId, originPluginId, originKind } = thread;
    if (!projectId || !parentThreadId || originPluginId !== bb.pluginId || originKind === "fork") return null;
    const assignment = readAssignment(metadata, projectId, parentThreadId);
    if (assignment?.role !== "Worker" || !assignment.member || assignment.workerInstructions !== undefined) return null;
    return {
      room: { projectId, leadId: assignmentThreads.root(parentThreadId), teamId: assignment.team.id, name: assignment.team.name },
      author: assignment.member.name,
      threadId: id,
      isLead: false,
    };
  }

  async function teamChatMember(threadId: string, projectId: string, signal?: AbortSignal) {
    const [thread, metadata] = await Promise.all([
      projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
    ]);
    if (thread.deletedAt !== null) return null;
    const worker = workerMembership(thread, metadata);
    if (worker) return worker;
    const team = await teamFromMetadata(metadata, threadId, projectId, thread.originPluginId === bb.pluginId && thread.originKind !== "fork");
    return team ? { room: leadRoom(threadId, projectId, team), author: team.orchestrator.name, threadId, isLead: true } : null;
  }

  function assertActiveAssignment(threadId: string) {
    if (assignmentThreads.active(threadId) !== threadId) throw new Error("This assignment has moved to a reserve thread.");
  }

  async function dispatchWorker<T>(leadId: string, dispatch: () => Promise<T>) {
    assertActiveAssignment(leadId);
    if (switching.has(leadId) || changingProfiles.has(leadId)) throw new Error("The orchestrator profile or provider is changing.");
    leadId = assignmentThreads.root(leadId);
    dispatching.set(leadId, (dispatching.get(leadId) ?? 0) + 1);
    try {
      return await dispatch();
    } finally {
      const remaining = (dispatching.get(leadId) ?? 1) - 1;
      if (remaining > 0) dispatching.set(leadId, remaining);
      else dispatching.delete(leadId);
    }
  }

  async function projectThread(threadId: string, projectId: string, signal?: AbortSignal) {
    const thread = await threads.get({ threadId, signal });
    if (thread.projectId !== projectId) throw new Error("This thread does not belong to the project.");
    return thread;
  }

  async function boundOrchestrator(threadId: string, projectId: string, signal: AbortSignal) {
    const [thread, metadata] = await Promise.all([
      projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
    ]);
    const allowLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
    return { thread, orchestrator: readOrchestrator(metadata.agentOrchestrator, projectId, threadId, allowLaunch) };
  }

  async function readThreadSelection(thread: WorkspaceThread, metadata: Record<string, unknown>) {
    const { id: threadId, projectId } = thread;
    const allowLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
    async function summarize(fields: unknown) {
      const coordinator = orchestratorFromMetadata(fields, threadId, projectId, allowLaunch);
      if (coordinator) return { id: coordinator.id, name: coordinator.name, kind: "orchestrator" as const };
      const team = await teamFromMetadata(fields, threadId, projectId, allowLaunch);
      return team ? { id: team.id, name: team.name } : null;
    }
    const profile = await summarize(metadata);
    if (profile) return { profile, active: true };
    return { profile: await summarize(metadata[pausedProfileKey]), active: false };
  }

  async function profileRole(thread: WorkspaceThread, metadata: Metadata) {
    const { id, projectId, originKind, originPluginId } = thread;
    if (originKind === "fork") return null;
    const allowLaunch = originPluginId === bb.pluginId;
    const coordinator = orchestratorFromMetadata(metadata, id, projectId, allowLaunch);
    return coordinator ?? (await teamFromMetadata(metadata, id, projectId, allowLaunch))?.orchestrator ?? null;
  }

  async function changeThreadProfile<T>(threadId: string, update: () => Promise<T>) {
    if (changingProfiles.has(threadId)) throw new Error("An Orchestrator change is already in progress.");
    changingProfiles.add(threadId);
    try {
      const result = await update();
      bb.rpc.experimental_invalidate([threadBadgesTag(threadId)]);
      return result;
    } finally {
      changingProfiles.delete(threadId);
    }
  }

  async function prepareThreadProfileChange(thread: WorkspaceThread, includeWorkers: boolean, signal: AbortSignal, execution?: Execution) {
    const { id: threadId, projectId } = thread;
    if (execution && execution.providerId !== thread.providerId) {
      throw new Error(`This profile uses ${execution.providerId}. Select it when creating a new chat.`);
    }
    if (await hasUnfinishedAssignments(threadId, projectId, signal, includeWorkers)) {
      throw new Error("Change the profile after its unfinished assignments are resolved.");
    }
    const latest = await projectThread(threadId, projectId, signal);
    if ((latest.status !== "idle" && latest.status !== "error") || latest.queuedMessageCount > 0) {
      throw new Error("Change the profile after the thread finishes its current and queued messages.");
    }
    // Reconstruct the provider session on the next send with the new tool list.
    await threads.stop({ threadId });
    if (execution && thread.parentThreadId === null) {
      await threads.update({ threadId, model: execution.model, reasoningLevel: execution.reasoningLevel || null });
    }
  }

  async function legacyAssignmentTopic(threadId: string, signal: AbortSignal) {
    const [event] = await threads.events.list({ threadId, types: ["client/turn/requested"], order: "asc", limit: 1, signal });
    if (event?.type !== "client/turn/requested" || event.data.target.kind !== "thread-start") return undefined;
    const task = event.data.input.find((part) => part.type === "text" && part.visibility !== "agent-only");
    if (task?.type !== "text") return undefined;
    const text = task.text.trim().replace(/\s+/gu, " ");
    const characters = Array.from(text);
    return characters.length > 100 ? characters.slice(0, 99).join("").trimEnd() + "…" : text || undefined;
  }

  async function describeThreadBadges(
    thread: Awaited<ReturnType<typeof threads.get>>,
    metadata: Awaited<ReturnType<typeof threads.getPluginMetadata>>,
    signal: AbortSignal,
  ): Promise<ThreadBadges> {
    const { id: threadId, projectId, parentThreadId } = thread;
    if (thread.deletedAt !== null) return null;
    const pluginLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
    const coordinator = readOrchestrator(metadata.agentOrchestrator, projectId, threadId, pluginLaunch);
    const team = coordinator ? null : await teamFromMetadata(metadata, threadId, projectId, pluginLaunch);
    const assignment = pluginLaunch && parentThreadId !== null ? readAssignment(metadata, projectId, parentThreadId) : null;

    const assignedTeam = assignment?.team ?? team;
    const [savedCoordinator, savedProfileTeam, savedAssignedTeam] = await Promise.all([
      coordinator ? findOrchestrator(coordinator.scope === "global" ? undefined : projectId, coordinator.id) : undefined,
      team ? findTeam(team.scope === "global" ? undefined : projectId, team.id) : undefined,
      assignedTeam && assignedTeam.id !== team?.id ? findTeam(projectId, assignedTeam.id) : undefined,
    ]);
    const profileColor = coordinator
      ? (savedCoordinator ? savedCoordinator.badgeColor : coordinator.badgeColor)
      : (savedProfileTeam ? savedProfileTeam.badgeColor : team?.badgeColor);
    const colorField = profileColor ? { color: profileColor } : {};
    const profile = coordinator
      ? {
        kind: "orchestrator" as const, name: coordinator.name, detail: coordinator.execution.model,
        providerId: coordinator.execution.providerId,
        ...(coordinator.execution.reasoningLevel ? { reasoningLevel: coordinator.execution.reasoningLevel } : {}),
        ...colorField,
      }
      : team ? { kind: "team" as const, name: team.name, detail: team.orchestrator.name, ...colorField } : undefined;
    const member = assignment?.member ?? team?.orchestrator;
    if (!member || !assignedTeam) return profile ? { profile } : null;

    const teamLead = !assignment || (team?.id === assignedTeam.id && team.orchestrator.id === member.id);
    const role = assignment?.role ?? (teamLead ? "Team lead" : "Worker");
    const assignmentLabel = role === "Team lead" ? assignedTeam.name : member.name;
    const savedTeam = assignedTeam.id === team?.id ? savedProfileTeam : savedAssignedTeam;
    const savedWorker = savedTeam?.workers.find(({ id }) => id === member.id);
    const agentColor = role === "Team lead"
      ? (savedTeam ? savedTeam.badgeColor : team?.badgeColor ?? assignment?.color)
      : (savedWorker ? savedWorker.badgeColor : assignment?.color);
    const [execution, topic] = await Promise.all([
      assignment?.model && assignment.reasoningLevel !== undefined ? null : threads.defaultExecutionOptions({ threadId, signal }),
      assignment && thread.title === assignmentLabel ? legacyAssignmentTopic(threadId, signal) : undefined,
    ]);
    const leadExecution = teamLead ? team?.orchestrator.execution : undefined;
    const model = assignment?.model || execution?.model || leadExecution?.model || null;
    const reasoningLevel = assignment?.reasoningLevel
      ?? (execution?.model === model ? execution.reasoningLevel : undefined)
      ?? (leadExecution?.model === model ? leadExecution.reasoningLevel : undefined);
    return {
      ...(topic ? { topic } : {}),
      ...(profile ? { profile } : {}),
      agent: {
        name: member.name,
        team: assignedTeam.name,
        role,
        model,
        ...(reasoningLevel ? { reasoningLevel } : {}),
        ...(agentColor ? { color: agentColor } : {}),
      },
    };
  }

  async function flatWorkers(projectId: string, role: z.infer<typeof coordinatorRoleSchema>) {
    const scope = role.scope === "global" ? undefined : projectId;
    const profile = (await workerCatalog.listOrchestrators(scope)).find(({ id }) => id === role.id);
    if (!profile || profile.scope !== role.scope) throw new Error("This orchestrator profile was removed.");
    const allowed = new Set(profile.workerIds);
    return (await workerCatalog.listWorkers(scope)).filter(({ id }) => allowed.has(id));
  }

  async function mainOrchestrator(threadId: string, projectId: string, signal: AbortSignal) {
    assertActiveAssignment(threadId);
    const { thread, orchestrator } = await boundOrchestrator(threadId, projectId, signal);
    if (orchestrator === null) {
      throw new Error("This thread has no Orchestrator team coordinator. Follow the currently selected Orchestrator profile. If it is No profile, handle the request directly.");
    }
    if (orchestrator.flat) throw new Error("This orchestrator delegates directly to workers.");
    const profile = await loadOrchestrator(orchestrator.scope === "global" ? undefined : projectId, orchestrator.id);
    if (profile.scope !== orchestrator.scope) throw new Error("This team coordinator no longer exists. Choose another profile.");
    return { thread, profile };
  }

  async function hasUnfinishedAssignments(threadId: string, projectId: string, signal: AbortSignal, includeWorkers = false) {
    const limit = 100;
    for (let offset = 0; ; offset += limit) {
      const children = await threads.list({
        parentThreadId: assignmentThreads.root(threadId), projectId, originPluginId: bb.pluginId,
        archived: false, includeHidden: true, limit, offset, signal,
      });
      const assignments = children.filter((child) => child.originKind !== "fork");
      for (const child of assignments) {
        if (assignmentThreads.active(child.id) !== child.id) continue;
        if ((child.status !== "idle" && child.status !== "error") || child.queuedWork === "waiting" || child.hasPendingInteraction) return true;
        if (child.status === "error") {
          const current = await threads.get({ threadId: child.id, signal });
          if (await awaitingReserve(current)) return true;
        }
      }
      if (includeWorkers) {
        for (const team of assignments) {
          if (await hasUnfinishedAssignments(team.id, projectId, signal)) return true;
        }
      }
      if (children.length < limit) return false;
    }
  }

  bb.agents.configure(({ origin, pluginMetadata, project, provider, thread }) => {
    const allowLaunch = origin.pluginId === bb.pluginId && origin.kind !== "fork";
    const orchestrator = readOrchestrator(pluginMetadata.agentOrchestrator, project.id, thread.id, allowLaunch);
    if (orchestrator?.flat && origin.kind !== "fork" && thread.parentThreadId === null) {
      return {
        tools: [profileTool, listWorkersTool, delegateTool, resultTool, followUpTool], skills: [],
        instructions: provider.id === "codex" ? switchableProfileInstructions : flatInstructions(orchestrator),
      };
    }
    const switchableProfile = origin.pluginId === bb.pluginId || pluginMetadata.agentProfileLaunch === thread.id;
    if (provider.id === "codex" && switchableProfile && origin.kind !== "fork" && thread.parentThreadId === null) {
      // Codex keeps the native tools and instructions from thread creation on resume.
      // Keep that setup stable and resolve the selected profile on every request.
      return {
        tools: [profileTool, listWorkersTool, ...coordinatorTools, ...teamLeadTools],
        skills: [],
        instructions: switchableProfileInstructions,
      };
    }
    if (orchestrator !== null && !orchestrator.flat) {
      return { tools: [...coordinatorTools, resultTool], skills: [], instructions: mainOrchestratorInstructions(orchestrator) };
    }
    const binding = teamBindingSchema.safeParse(pluginMetadata.agentTeam).data;
    const team = readBinding(binding, project.id, thread.id);
    if (team !== null && (binding?.threadId === thread.id || allowLaunch)) {
      const delegated = isDelegatedTeam(pluginMetadata, project.id, thread.parentThreadId, team);
      return { tools: delegated ? [...teamLeadTools, teamResultTool] : teamLeadTools, skills: [], instructions: orchestratorInstructions(team, delegated) };
    }
    const assignment = origin.pluginId === bb.pluginId && origin.kind !== "fork" && thread.parentThreadId
      ? readAssignment(pluginMetadata, project.id, thread.parentThreadId) : null;
    if (assignment?.workerInstructions !== undefined) {
      return { tools: [], skills: [], instructions: [
        assignment.workerInstructions,
        "Report the outcome, changes, verification and blockers in your final response.",
      ].join("\n") };
    }
    if (assignment?.role === "Worker") {
      return {
        tools: workerTools, skills: [],
        instructions: [
          `Use ${chatReadTool} only when you need more team context. Use ${chatPostTool} for useful intermediate findings or blockers. Your final outcome appears in the shared discussion automatically.`,
          implementationReadinessInstructions,
          "Before editing, use the plan or specification supplied by the team lead. If it is missing, still in revision, or unclear in a way that affects implementation, ask the lead and keep code unchanged until they resolve it.",
        ].join("\n"),
      };
    }
    const launch = origin.pluginId === bb.pluginId && origin.kind !== "fork" ? launchSchema.safeParse(pluginMetadata.agentTeamLaunch) : null;
    return launch?.success
      ? {
        tools: teamLeadTools, skills: [],
        instructions: [
          teamSelectionInstructions, teamDelegationInstructions, teamChatInstructions, assignmentCompletionInstructions,
          launch.data.instructions, implementationReadinessInstructions, implementationDelegationInstructions,
        ].join("\n"),
      }
      : noAgentTools;
  });

  bb.agents.registerTool({
    name: profileTool,
    experimental_alwaysListed: true,
    description: "Read this thread’s active Orchestrator profile and its current instructions before working on a new request.",
    parameters: z.object({}),
    presentation: { label: { pending: "Checking Orchestrator", completed: "Checked Orchestrator" } },
    async execute(_params, { threadId, projectId, signal }) {
      const { thread, orchestrator } = await boundOrchestrator(threadId, projectId, signal);
      if (orchestrator !== null) return orchestrator.flat ? flatInstructions(orchestrator) : mainOrchestratorInstructions(orchestrator);
      const metadata = await threads.getPluginMetadata({ threadId, signal });
      const allowLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
      const team = await teamFromMetadata(metadata, threadId, projectId, allowLaunch);
      return team === null ? noProfileInstructions : orchestratorInstructions(team, isDelegatedTeam(metadata, projectId, thread.parentThreadId, team));
    },
  });

  bb.agents.registerTool({
    name: listWorkersTool,
    experimental_alwaysListed: true,
    description: "List workers in this orchestrator's pool and the reasoning levels supported by their models.",
    parameters: z.object({ offset: z.number().int().nonnegative().optional() }),
    async execute({ offset = 0 }, { threadId, projectId, signal }) {
      assertActiveAssignment(threadId);
      const { thread, orchestrator } = await boundOrchestrator(threadId, projectId, signal);
      if (!orchestrator?.flat) throw new Error("This thread has no active worker pool.");
      const pool = await flatWorkers(projectId, orchestrator);
      const end = offset + 10;
      return JSON.stringify({
        workers: await Promise.all(pool.slice(offset, end).map(async (worker) => ({
          id: worker.id, name: worker.name, responsibilities: instructionsPreview(worker.instructions),
          providerId: worker.execution.providerId, model: worker.execution.model,
          reasoningLevel: worker.execution.reasoningLevel,
          reasoningLevels: await workerReasoningLevels(bb.sdk.providers, thread, worker.execution, signal).catch(() => []),
        }))),
        nextOffset: end < pool.length ? end : null,
      });
    },
  });

  bb.agents.registerTool({
    name: delegateTool,
    experimental_alwaysListed: true,
    description: "Delegate a task to one of the configured Orchestrator roles. Returns the ID of the new assignment chat immediately.",
    parameters: z.object({ roleId: z.uuid(), task: agentPromptSchema, reasoningLevel: z.string().trim().min(1).max(128).optional() }).strict(),
    presentation: { label: { pending: "Assigning task", completed: "Assigned task" } },
    async execute({ roleId, task, reasoningLevel }, { threadId, projectId, signal }) {
      const [parent, metadata] = await Promise.all([
        threads.get({ threadId, signal }), threads.getPluginMetadata({ threadId, signal }),
      ]);
      const allowLaunch = parent.originPluginId === bb.pluginId && parent.originKind !== "fork";
      const profile = readOrchestrator(metadata.agentOrchestrator, projectId, threadId, allowLaunch);
      const flat = profile?.flat ? profile : null;
      const team = flat ? null : await teamFromMetadata(metadata, threadId, projectId, allowLaunch);
      if (!team && !flat) throw new Error("This thread has no Orchestrator team. Follow the currently selected Orchestrator profile. If it is No profile, handle the request directly.");
      const worker = (flat ? await flatWorkers(projectId, flat) : team!.workers).find(({ id }) => id === roleId);
      if (worker === undefined) throw new Error("Choose a role ID from the team configured for this chat.");

      const parentId = assignmentThreads.root(threadId);
      const coordinator = parent.originPluginId === bb.pluginId && parent.originKind !== "fork" && parent.parentThreadId !== null
        ? readAssignment(metadata, projectId, parent.parentThreadId)?.coordinator : undefined;
      const owner = flat ?? team!.orchestrator;
      const execution = await resolveWorkerExecution(bb.sdk.providers, parent, worker.execution, reasoningLevel, signal);
      signal.throwIfAborted();
      const usageAssignment = {
        team: identitySchema.parse(flat ?? team),
        ...(flat ? { coordinator: identitySchema.parse(flat), workerInstructions: worker.instructions } : {}),
        member: { id: worker.id, name: worker.name },
        role: "Worker" as const,
        model: worker.execution.model,
        ...(worker.badgeColor ? { color: worker.badgeColor } : {}),
        ...(coordinator ? { coordinator } : {}),
      };
      return dispatchWorker(threadId, async () => {
        if (flat && (await boundOrchestrator(threadId, projectId, signal)).orchestrator?.id !== flat.id) {
          throw new Error("The orchestrator profile changed.");
        }
        const roundId = teamRounds.latest(parentId)?.id;
        if (completing.has(parentId) || await kv.get(teamResultKey(roundId ?? parentId)) !== undefined || completing.has(parentId)) {
          throw new Error("This team assignment is completing or already complete.");
        }
        signal.throwIfAborted();
        const managed = Boolean(worker.reserves?.length || owner.reserves?.length || parentId !== threadId) && await reserveAvailable(bb);
        const child = await spawnWithReserves(execution, managed ? worker.reserves : undefined, (execution, reserves, startupContext) => threads.spawn({
          ...agentExecution(execution),
          projectId,
          environment: assignmentEnvironment(parent),
          parentThreadId: parentId,
          parentNotifications: managed ? "off" : "auto",
          pluginMetadata: {
            ...workerMetadata({
              ...usageAssignment, model: execution.model, reasoningLevel: execution.reasoningLevel,
              ...(reserves?.length ? { reserves } : {}),
              ...(managed ? { managedNotifications: true } : {}),
            }, projectId, parentId),
          },
          input: [
            ...startupContext,
            { type: "text", mentions: [], text: task },
            { type: "text", mentions: [], visibility: "agent-only", text: [
              `Your worker profile is ${JSON.stringify(worker.name)}.`,
              worker.instructions,
              "Use the language of the assignment in your response unless the assignment specifies a different language.",
              "Report the outcome, any changes, and any blockers in your final response so the orchestrator can use it.",
            ].join("\n") },
          ],
        }), (thread, updates) => {
          if (team) for (const text of updates) conversation.add(leadRoom(threadId, projectId, team), {
            author: worker.name, kind: "message", text, threadId: thread.id,
          });
        });
        await kv.set(assignedKey(parentId), true);
        if (team) conversation.add(leadRoom(threadId, projectId, team), {
          author: owner.name, kind: "task", text: task, threadId: child.id, recipient: worker.name,
        });
        return JSON.stringify({ threadId: child.id, role: worker.name, status: child.status });
      });
    },
  });

  bb.agents.registerTool({
    name: chatReadTool,
    experimental_alwaysListed: true,
    description: "Read a bounded page of the shared discussion for your team assignment, or one message by ID.",
    parameters: teamChatPageSchema.extend({
      limit: z.number().int().min(1).max(10).optional(),
      messageId: z.number().int().positive().optional(),
    }),
    presentation: { label: { pending: "Reading team chat", completed: "Read team chat" } },
    async execute({ before, limit = 5, messageId }, { threadId, projectId, signal }) {
      const member = await teamChatMember(threadId, projectId, signal);
      if (!member) throw new Error("This thread has no Orchestrator team chat.");
      if (messageId !== undefined) {
        const message = conversation.get(member.room, messageId);
        if (!message) throw new Error("That message is not in this team's chat.");
        return JSON.stringify(message);
      }
      const page = conversation.read(member.room, { before, limit });
      return JSON.stringify({
        ...page,
        messages: page.messages.map((entry) => ({
          ...entry, text: entry.text.slice(0, 1200), truncated: entry.text.length > 1200,
        })),
      });
    },
  });

  bb.agents.registerTool({
    name: chatPostTool,
    experimental_alwaysListed: true,
    description: "Post a plan, decision, progress update, or blocker in your shared team chat. Does not start a turn for any participant.",
    parameters: z.object({ message: z.string().trim().min(1).max(12000) }),
    presentation: { label: { pending: "Posting to team chat", completed: "Posted to team chat" } },
    async execute({ message }, { threadId, projectId, signal }) {
      const member = await teamChatMember(threadId, projectId, signal);
      if (!member) throw new Error("This thread has no Orchestrator team chat.");
      signal.throwIfAborted();
      conversation.add(member.room, { author: member.author, kind: "message", text: message, threadId });
      return "Posted to the team chat.";
    },
  });

  bb.agents.registerTool({
    name: followUpTool,
    experimental_alwaysListed: true,
    description: "Send a clarification, correction, or recheck to an existing worker in your team and continue in that worker's thread.",
    parameters: z.object({ assignmentId: threadIdSchema, task: agentPromptSchema }),
    presentation: { label: { pending: "Sending worker follow-up", completed: "Sent worker follow-up" } },
    async execute({ assignmentId, task }, { threadId, projectId, signal }) {
      const { orchestrator } = await boundOrchestrator(threadId, projectId, signal);
      if (orchestrator?.flat) {
        return dispatchWorker(threadId, async () => {
          const activeId = assignmentThreads.active(assignmentId);
          const worker = await projectThread(activeId, projectId, signal);
          const metadata = await threads.getPluginMetadata({ threadId: activeId, signal });
          const parentId = assignmentThreads.root(threadId);
          if (worker.parentThreadId !== parentId || worker.originPluginId !== bb.pluginId || worker.originKind === "fork" ||
            readAssignment(metadata, projectId, parentId)?.workerInstructions === undefined) {
            throw new Error("This worker assignment does not belong to this chat.");
          }
          if (await awaitingReserve(worker, metadata) || switching.has(activeId) || assignmentThreads.active(assignmentId) !== activeId) {
            throw new Error("Wait for the worker's reserve attempt before sending a follow-up.");
          }
          signal.throwIfAborted();
          const result = await threads.send({
            threadId: activeId, senderThreadId: threadId, mode: "auto",
            input: [{ type: "text", mentions: [], text: task }],
          });
          return JSON.stringify({ threadId: assignmentThreads.root(activeId), activeThreadId: activeId, delivery: result.delivery });
        });
      }
      const lead = await teamChatMember(threadId, projectId, signal);
      if (!lead?.isLead) throw new Error("Only the team lead can follow up with a worker.");
      const activeId = assignmentThreads.active(assignmentId);
      const worker = await teamChatMember(activeId, projectId, signal);
      const parentId = assignmentThreads.root(threadId);
      if (!worker || worker.isLead || worker.room.leadId !== parentId || worker.room.teamId !== lead.room.teamId) {
        throw new Error("This worker assignment does not belong to this team chat.");
      }
      return dispatchWorker(threadId, async () => {
        const roundId = teamRounds.latest(parentId)?.id;
        if (completing.has(parentId) || await kv.get(teamResultKey(roundId ?? parentId)) !== undefined || completing.has(parentId)) {
          throw new Error("This team assignment is completing or already complete.");
        }
        const current = await projectThread(activeId, projectId, signal);
        if (assignmentThreads.active(assignmentId) !== activeId || await awaitingReserve(current)) {
          throw new Error("The worker is switching models. Wait for its next attempt before sending a follow-up.");
        }
        signal.throwIfAborted();
        conversation.add(lead.room, {
          author: lead.author, kind: "task", text: task, threadId: activeId, recipient: worker.author,
        });
        try {
          const result = await threads.send({
            threadId: activeId, senderThreadId: threadId, mode: "auto",
            input: [{ type: "text", mentions: [], text: task }],
          });
          return JSON.stringify({ threadId: assignmentThreads.root(activeId), activeThreadId: activeId, role: worker.author, delivery: result.delivery });
        } catch (error) {
          conversation.add(lead.room, {
            author: lead.author, kind: "error", text: "The follow-up could not be sent.", threadId: activeId, recipient: worker.author,
          });
          throw error;
        }
      });
    },
  });

  bb.agents.registerTool({
    name: listTeamsTool,
    experimental_alwaysListed: true,
    description: "List the teams this team coordinator can engage, with their IDs and roles.",
    parameters: z.object({ offset: z.number().int().nonnegative().optional() }),
    presentation: { label: { pending: "Finding available teams", completed: "Listed available teams" } },
    async execute({ offset = 0 }, { threadId, projectId, signal }) {
      const { profile } = await mainOrchestrator(threadId, projectId, signal);
      const allowed = new Set(profile.teamIds);
      const available = (await listTeams(profile.scope === "global" ? undefined : projectId)).filter(({ id }) => allowed.has(id));
      const end = offset + 20;
      return JSON.stringify({
        teams: available.slice(offset, end).map(({ id, name, orchestrator, workers }) => ({
          id, name, lead: orchestrator.name, responsibilities: instructionsPreview(orchestrator.instructions), roles: workers.map(({ name }) => name),
        })),
        nextOffset: end < available.length ? end : null,
      });
    },
  });

  bb.agents.registerTool({
    name: delegateTeamTool,
    experimental_alwaysListed: true,
    description: "Give an assignment to an available team through its lead. Returns the team's new thread ID.",
    parameters: z.object({ teamId: z.uuid(), task: agentPromptSchema }),
    presentation: { label: { pending: "Assigning team", completed: "Assigned team" } },
    async execute({ teamId, task }, { threadId, projectId, signal }) {
      const { thread: parent, profile } = await mainOrchestrator(threadId, projectId, signal);
      if (!profile.teamIds.includes(teamId)) throw new Error("This team is not available to the team coordinator.");
      const team = await loadTeam(profile.scope === "global" ? undefined : projectId, teamId);
      const parentId = assignmentThreads.root(threadId);
      const usageAssignment = {
        team: { id: team.id, name: team.name },
        member: { id: team.orchestrator.id, name: team.orchestrator.name },
        role: "Team lead" as const,
        model: team.orchestrator.execution.model,
        ...(team.badgeColor ? { color: team.badgeColor } : {}),
        coordinator: { id: profile.id, name: profile.name },
      };
      signal.throwIfAborted();
      const managed = Boolean(team.orchestrator.reserves?.length || profile.reserves?.length || parentId !== threadId) && await reserveAvailable(bb);
      const child = await spawnWithReserves(team.orchestrator.execution, managed ? team.orchestrator.reserves : undefined, (execution, reserves, startupContext) => {
        const binding = { projectId, team: { ...team, orchestrator: { ...team.orchestrator, execution, ...(reserves ? { reserves } : {}) } } };
        return threads.spawn({
          ...agentExecution(execution),
          projectId,
          environment: assignmentEnvironment(parent),
          parentThreadId: parentId,
          parentNotifications: managed ? "off" : "auto",
          pluginMetadata: {
            agentTeam: { ...binding, signature: sign(binding).toString("hex") },
            ...workerMetadata({
              ...usageAssignment, model: execution.model, reasoningLevel: execution.reasoningLevel,
              ...(managed ? { managedNotifications: true } : {}),
            }, projectId, parentId),
          },
          input: [...startupContext, { type: "text", mentions: [], text: task }],
        });
      }, (thread, updates) => {
        for (const text of updates) conversation.add(leadRoom(thread.id, projectId, team), {
          author: team.orchestrator.name, kind: "message", text, threadId: thread.id,
        });
      });
      await kv.set(assignedKey(parentId), true);
      conversation.add(leadRoom(child.id, projectId, team), {
        author: profile.name, kind: "task", text: task, threadId, recipient: team.orchestrator.name,
      });
      return JSON.stringify({ assignmentId: child.id, threadId: child.id, team: team.name, status: child.status });
    },
  });

  bb.agents.registerTool({
    name: followUpTeamTool,
    experimental_alwaysListed: true,
    description: "Send a revision to the lead of an existing team assignment. For a completed assignment, set newRound to true to start a new round in the same chat.",
    parameters: z.object({ assignmentId: threadIdSchema, task: agentPromptSchema, newRound: z.boolean().optional() }),
    presentation: { label: { pending: "Sending team follow-up", completed: "Sent team follow-up" } },
    async execute({ assignmentId, task, newRound = false }, { threadId, projectId, signal }) {
      const { profile } = await mainOrchestrator(threadId, projectId, signal);
      const round = teamRounds.get(assignmentId);
      const rootId = round?.threadId ?? assignmentThreads.root(assignmentId);
      if (sendingTeamFollowUp.has(rootId) || completing.has(rootId)) {
        throw new Error("This team assignment is updating. Check its status before trying again.");
      }
      sendingTeamFollowUp.add(rootId);
      try {
        const leadId = assignmentThreads.active(rootId);
        const [lead, metadata] = await Promise.all([
          projectThread(leadId, projectId, signal), threads.getPluginMetadata({ threadId: leadId, signal }),
        ]);
        const team = readBinding(metadata.agentTeam, projectId, leadId);
        if (!team || lead.originPluginId !== bb.pluginId || lead.originKind === "fork" ||
            lead.parentThreadId !== assignmentThreads.root(threadId) ||
            !isDelegatedTeam(metadata, projectId, lead.parentThreadId, team)) {
          throw new Error("This team assignment does not belong to this coordinator chat.");
        }
        if (!profile.teamIds.includes(team.id)) throw new Error("This team is not available to the team coordinator.");
        if (lead.archivedAt !== null || lead.deletedAt !== null) throw new Error("This team chat is archived or deleted.");
        const latestId = teamRounds.latest(rootId)?.id ?? rootId;
        if ((round?.id ?? rootId) !== latestId) {
          throw new Error(`This assignment has a newer round. Use ${latestId} to continue.`);
        }
        const closed = await kv.get(teamResultKey(latestId)) !== undefined;
        if (newRound !== closed) {
          throw new Error(closed ? "This assignment is complete. Set newRound to true to start a new round."
            : "This assignment is still open. Send a follow-up without starting a new round.");
        }
        if (await awaitingReserve(lead, metadata) || assignmentThreads.active(rootId) !== leadId) {
          throw new Error("The team lead is switching models. Check the assignment before sending a follow-up.");
        }
        if (newRound && ((lead.status !== "idle" && lead.status !== "error") || lead.queuedMessageCount > 0)) {
          throw new Error("Wait for the team lead's current turn to finish before starting a new round.");
        }
        signal.throwIfAborted();
        const nextId = newRound ? teamRounds.create(rootId) : latestId;
        let delivery;
        try {
          delivery = await threads.send({
            threadId: leadId, senderThreadId: threadId, mode: "auto",
            input: [{ type: "text", mentions: [], text: task }, {
              type: "text", mentions: [], visibility: "agent-only",
              text: `Continue Orchestrator assignment ${nextId}. Use workers when they add expertise, handle independent work, provide independent verification, or are explicitly required. ${newRound
                ? "This is a new round following a completed assignment. Use the existing chat context and pass this assignment ID as assignmentId when recording your new report."
                : "This is a follow-up to the current assignment. Incorporate it before recording the report."}`,
            }],
          });
        } catch (error) {
          if (newRound) teamRounds.delete(nextId);
          throw error;
        }
        conversation.add(leadRoom(leadId, projectId, team), {
          author: profile.name, kind: "task", text: task, threadId, recipient: team.orchestrator.name,
        });
        return JSON.stringify({ assignmentId: nextId, threadId: rootId, activeThreadId: leadId, delivery: delivery.delivery });
      } finally {
        sendingTeamFollowUp.delete(rootId);
      }
    },
  });

  bb.agents.registerTool({
    name: teamResultTool,
    description: "Record a verified final result for the team coordinator after any worker assignments have finished.",
    parameters: z.object({ result: z.string().trim().min(1).max(12000), assignmentId: threadIdSchema.optional() }),
    presentation: { label: { pending: "Recording team result", completed: "Recorded team result" } },
    async execute({ result, assignmentId: expectedId }, { threadId, projectId, signal }) {
      assertActiveAssignment(threadId);
      const [thread, metadata] = await Promise.all([
        projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
      ]);
      const assignmentId = assignmentThreads.root(threadId);
      const team = readBinding(metadata.agentTeam, projectId, threadId);
      if (team === null || !isDelegatedTeam(metadata, projectId, thread.parentThreadId, team)) {
        throw new Error("Only the lead of a delegated team can complete its assignment.");
      }
      signal.throwIfAborted();
      if (completing.has(assignmentId) || sendingTeamFollowUp.has(assignmentId)) {
        throw new Error("This team assignment is updating. Try recording its result after the update.");
      }
      completing.add(assignmentId);
      const round = teamRounds.latest(assignmentId);
      try {
        if (dispatching.has(assignmentId) || await hasUnfinishedAssignments(threadId, projectId, signal)) {
          throw new Error("The team still has unfinished worker assignments.");
        }
        const roundId = round?.id ?? assignmentId;
        if ((round || expectedId !== undefined) && expectedId !== roundId) {
          throw new Error(`Pass assignmentId ${roundId} to record the result for this assignment.`);
        }
        const previous = await kv.get<string>(teamResultKey(roundId));
        const activeLead = await projectThread(threadId, projectId, signal);
        assertActiveAssignment(threadId);
        if (activeLead.queuedMessageCount > 0) throw new Error("The team lead still has queued work to process.");
        if (previous !== undefined && previous !== result) throw new Error("This team assignment is already complete.");
        if (previous === undefined) await kv.set(teamResultKey(roundId), result);
        conversation.add(leadRoom(threadId, projectId, team), {
          author: team.orchestrator.name, kind: "result", text: result, threadId, source: round ? "team-final:" + roundId : "team-final",
        });
      } finally {
        completing.delete(assignmentId);
      }
      if (round) await notifyParent(thread, metadata, team.orchestrator.name, "result", result, `team-result:${round.id}`, round.id);
      return round ? `Team result recorded for ${round.id}. Include this assignment ID in the final report for the team coordinator.`
        : "Team result recorded. End the turn with a final report for the team coordinator.";
    },
  });

  bb.agents.registerTool({
    name: resultTool,
    description: "Read a delegated assignment's current status and, when finished, its result. The assignment must belong to this chat.",
    parameters: z.object({ assignmentId: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128) }),
    presentation: { label: { pending: "Reading assignment", completed: "Read assignment" } },
    async execute({ assignmentId }, { threadId, projectId, signal }) {
      const team = await chatTeam(threadId, projectId, signal);
      const orchestrator = team === null ? (await boundOrchestrator(threadId, projectId, signal)).orchestrator : null;
      const main = Boolean(orchestrator && !orchestrator.flat);
      if (!team && !orchestrator) throw new Error("This thread has no Orchestrator team or team coordinator.");
      const round = main ? teamRounds.get(assignmentId) : undefined;
      const activeId = assignmentThreads.active(round?.threadId ?? assignmentId);
      const child = await threads.get({ threadId: activeId, signal });
      if (child.parentThreadId !== assignmentThreads.root(threadId) || child.projectId !== projectId || child.originPluginId !== bb.pluginId) {
        throw new Error("This assignment does not belong to the current chat.");
      }
      const rootId = assignmentThreads.root(child.id);
      const identity = { threadId: rootId, ...(round ? { assignmentId: round.id } : {}) };
      const pending = { ...identity, status: "pending", result: null, truncated: false };
      if (main) {
        const result = await kv.get<string>(teamResultKey(round?.id ?? rootId));
        if (result !== undefined) return JSON.stringify({ ...identity, status: "completed", result, truncated: false });
        if (child.status === "idle") return JSON.stringify(pending);
      }
      if (await awaitingReserve(child)) return JSON.stringify(pending);
      if (!main && (child.status === "idle" || child.status === "error")) {
        const [assignment] = await threads.list({
          projectId, parentThreadId: assignmentThreads.root(threadId), threadIds: [activeId], includeHidden: true, limit: 1, signal,
        });
        if (assignment?.id === activeId && assignment.queuedWork === "waiting") return JSON.stringify(pending);
      }
      const output = !round && (child.status === "idle" || child.status === "error")
        ? (await threads.output({ threadId: activeId, signal })).output
        : null;
      return JSON.stringify({
        ...(main ? identity : { threadId: assignmentId }),
        status: child.status,
        result: output?.slice(0, 12000) ?? null,
        truncated: output !== null && output.length > 12000,
      });
    },
  });

  const profileWrites = new Map<string, Promise<void>>();

  async function saveProfile(
    projectId: string | undefined, profile: { id: string }, projectPrefix: string, globalPrefix: string,
  ) {
    const globalKey = globalPrefix + profile.id;
    const previous = profileWrites.get(globalKey);
    const write = async () => {
      if (projectId === undefined) {
        const keys = await kv.list(projectPrefix);
        if (keys.some((key) => key.endsWith(":" + profile.id))) {
          throw new Error("This ID belongs to a project profile. Duplicate it to create a global profile.");
        }
        await kv.set(globalKey, profile);
      } else {
        if (await kv.get(globalKey) !== undefined) {
          throw new Error("This ID belongs to a global profile. Duplicate it to create a project profile.");
        }
        await kv.set(`${projectPrefix}${projectId}:${profile.id}`, profile);
      }
    };
    const pending = previous ? previous.then(write, write) : write();
    profileWrites.set(globalKey, pending);
    try {
      await pending;
    } finally {
      if (profileWrites.get(globalKey) === pending) profileWrites.delete(globalKey);
    }
  }

  async function requireAvailableTeams(projectId: string, profile: Awaited<ReturnType<typeof loadOrchestrator>>) {
    const target = profile.scope === "global" ? undefined : projectId;
    const teams = await Promise.all(profile.teamIds.map((id) => findTeam(target, id)));
    if (!teams.some(Boolean)) throw new Error("This coordinator has no available teams. Update its team selection in Orchestrator.");
    return coordinatorRoleSchema.parse(profile);
  }

  async function catalogProject(projectId: string | undefined, signal: AbortSignal) {
    if (projectId !== undefined) await projects.get({ projectId, signal });
  }

  async function mutationProject(projectId: string | undefined, scope: "project" | "global" | undefined, signal: AbortSignal) {
    await catalogProject(projectId, signal);
    if (scope === "global") return undefined;
    if (projectId === undefined) throw new Error("Choose a project for this profile.");
    return projectId;
  }

  async function prepareOrchestrator(projectId: string, orchestratorId: string, threadId?: string) {
    const flat = (await workerCatalog.listOrchestrators(projectId)).find(({ id }) => id === orchestratorId);
    if (flat) {
      const binding = { projectId, orchestrator: coordinatorRoleSchema.parse({ ...flat, flat: true }), ...(threadId ? { threadId } : {}) };
      return { ...binding, signature: signOrchestrator(binding) };
    }
    const orchestrator = await requireAvailableTeams(projectId, await loadOrchestrator(projectId, orchestratorId));
    const binding = { projectId, orchestrator, ...(threadId === undefined ? {} : { threadId }) };
    return { ...binding, signature: signOrchestrator(binding) };
  }

  async function prepareTeam(projectId: string, teamId: string, threadId?: string) {
    const team = await loadTeam(projectId, teamId);
    const binding = { projectId, team, ...(threadId === undefined ? {} : { threadId }) };
    return { ...binding, signature: sign(binding).toString("hex") };
  }

  bb.ui.registerMentionProvider({
    id: draftProfileProvider,
    label: "Orchestrator profile",
    search: () => [],
    resolve: () => ({ context: "This pill identifies the selected Orchestrator profile. It is not part of the task." }),
  });

  bb.experimental_hooks.on("message.dispatch", async ({ experimental_submission, thread, project, initiator, attempt, input, requestedExecution }) => {
    const explicit = experimental_submission?.pluginId === bb.pluginId;
    const initialRequest = thread.status === "pending" && thread.parentThreadId === null &&
      initiator === "user" && attempt === "start-turn";
    if (explicit && !initialRequest) return { action: "reject", message: "Use this profile action when creating a new thread." };
    if (attempt !== "start-turn" || thread.parentThreadId !== null || thread.originKind === "fork") return { action: "proceed" };

    function checkModel({ providerId, model }: Execution) {
      if (requestedExecution.providerId === providerId && requestedExecution.model === model) return null;
      return { action: "reject" as const, message: requiredProfileModelMessage({ providerId, model }) };
    }

    async function checkBoundProfile() {
      if (changingProfiles.has(thread.id)) return { action: "reject" as const, message: "Wait until the Orchestrator profile change finishes." };
      const role = await profileRole(thread, await threads.getPluginMetadata({ threadId: thread.id }));
      return (role && checkModel(role.execution)) || { action: "proceed" as const };
    }
    if (!initialRequest) return checkBoundProfile();

    const prefix = draftProfileProvider + ":";
    const draftItems = new Set<string>();
    let hasPrompt = false;
    for (const block of input.blocks) {
      if ("visibility" in block && block.visibility === "agent-only") continue;
      if (block.type !== "text") {
        hasPrompt = true;
        continue;
      }
      let text = block.text;
      for (const mention of [...block.mentions].sort((a, b) => b.start - a.start)) {
        const { resource } = mention;
        if (resource.kind !== "plugin" || resource.pluginId !== bb.pluginId || !resource.itemId.startsWith(prefix)) continue;
        draftItems.add(resource.itemId.slice(prefix.length));
        text = text.slice(0, mention.start) + text.slice(mention.end);
      }
      hasPrompt ||= text.trim().length > 0;
    }
    if (!explicit && draftItems.size === 0) return checkBoundProfile();
    const selection = explicit
      ? agentComposerSubmission.safeParse(experimental_submission.data).data
      : draftItems.size === 1 ? readDraftProfileItem([...draftItems][0]) : null;
    if (!selection || selection.projectId !== project.id) {
      return { action: "reject", message: "Select one Orchestrator profile for the current project." };
    }
    if (!explicit && !hasPrompt) return { action: "reject", message: "Write a message to start the chat." };
    const { profile } = selection;
    const projectId = project.id;
    const threadId = thread.id;
    try {
      const set: NonNullable<Parameters<typeof threads.updatePluginMetadata>[0]["set"]> = { agentProfileLaunch: threadId };
      if (profile.kind === "orchestrator") {
        const binding = await prepareOrchestrator(projectId, profile.id, threadId);
        const mismatch = checkModel(binding.orchestrator.execution);
        if (mismatch) return mismatch;
        set.agentOrchestrator = binding;
      } else {
        const binding = await prepareTeam(projectId, profile.id, threadId);
        const mismatch = checkModel(binding.team.orchestrator.execution);
        if (mismatch) return mismatch;
        set.agentTeam = binding;
      }
      await threads.updatePluginMetadata({ threadId, set, remove: [profile.kind === "team" ? "agentOrchestrator" : "agentTeam"] });
      return { action: "proceed" };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Unable to apply the selected Orchestrator profile.";
      return { action: "reject", message: message.slice(0, 500) };
    }
  });

  bb.rpc.register(agentThreadLaunchRpc, {
    async agent_thread_spawn({ request, profile }, { experimental_signal: signal }) {
      const { projectId } = request;
      await projects.get({ projectId, signal });
      if (profile.kind === "team") {
        const agentTeam = await prepareTeam(projectId, profile.id);
        return spawnProfile(request, { agentTeam }, agentTeam.team.orchestrator);
      }
      const agentOrchestrator = await prepareOrchestrator(projectId, profile.id);
      return spawnProfile(request, { agentOrchestrator }, agentOrchestrator.orchestrator);
    },
  });

  bb.rpc.register({
    agent_workers_list: flatRpc.agent_workers_list,
    agent_workers_save: flatRpc.agent_workers_save,
    agent_workers_delete: flatRpc.agent_workers_delete,
    agent_flat_orchestrators_list: flatRpc.agent_flat_orchestrators_list,
    agent_flat_orchestrators_save: flatRpc.agent_flat_orchestrators_save,
    agent_flat_orchestrators_delete: flatRpc.agent_flat_orchestrators_delete,
  }, {
    async agent_workers_list({ projectId }, { experimental_signal: signal }) {
      await catalogProject(projectId, signal);
      return workerCatalog.listWorkers(projectId);
    },
    async agent_workers_save({ projectId, scope, worker }, { experimental_signal: signal }) {
      return workerCatalog.saveWorker(await mutationProject(projectId, scope, signal), worker);
    },
    async agent_workers_delete({ projectId, scope, workerId }, { experimental_signal: signal }) {
      await workerCatalog.deleteWorker(await mutationProject(projectId, scope, signal), workerId);
      return null;
    },
    async agent_flat_orchestrators_list({ projectId }, { experimental_signal: signal }) {
      await catalogProject(projectId, signal);
      return workerCatalog.listOrchestrators(projectId);
    },
    async agent_flat_orchestrators_save({ projectId, scope, orchestrator }, { experimental_signal: signal }) {
      const saved = await workerCatalog.saveOrchestrator(await mutationProject(projectId, scope, signal), orchestrator);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return saved;
    },
    async agent_flat_orchestrators_delete({ projectId, scope, orchestratorId }, { experimental_signal: signal }) {
      await workerCatalog.deleteOrchestrator(await mutationProject(projectId, scope, signal), orchestratorId);
      return null;
    },
  });

  bb.rpc.register(agentTeamRpc, {
    reserve_provider_available: () => reserveAvailable(bb),
    async agent_team_chat({ projectId, threadId, before, limit }, { experimental_signal: signal }) {
      const member = await teamChatMember(threadId, projectId, signal);
      if (!member) return null;
      const page = conversation.read(member.room, { before, limit });
      return { ...page, threadId: assignmentThreads.active(page.threadId) };
    },
    async agent_orchestrators_list({ projectId }, { experimental_signal: signal }) {
      await catalogProject(projectId, signal);
      return listOrchestrators(projectId);
    },
    async agent_orchestrators_save({ projectId, scope, orchestrator }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      await Promise.all(orchestrator.teamIds.map((teamId) => loadTeam(target, teamId)));
      const { scope: _scope, ...config } = orchestrator;
      const profile = mainOrchestratorSchema.parse(target === undefined ? { ...config, scope: "global" } : config);
      await saveProfile(target, profile, projectOrchestratorPrefix, globalOrchestratorPrefix);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return profile;
    },
    async agent_orchestrators_delete({ projectId, scope, orchestratorId }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      const prefix = target === undefined ? globalOrchestratorPrefix : orchestratorPrefix(target);
      await kv.delete(prefix + orchestratorId);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return null;
    },
    async agent_orchestrator_prepare({ projectId, orchestratorId }, { experimental_signal: signal }) {
      await projects.get({ projectId, signal });
      return prepareOrchestrator(projectId, orchestratorId);
    },
    async agent_teams_list({ projectId }, { experimental_signal: signal }) {
      await catalogProject(projectId, signal);
      return listTeams(projectId);
    },
    async agent_teams_save({ projectId, scope, team }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      const { scope: _scope, ...config } = team;
      const profile = agentTeamSchema.parse(target === undefined ? { ...config, scope: "global" } : config);
      await saveProfile(target, profile, projectTeamPrefix, globalTeamPrefix);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return profile;
    },
    async agent_teams_delete({ projectId, scope, teamId }, { experimental_signal: signal }) {
      const target = await mutationProject(projectId, scope, signal);
      const prefix = target === undefined ? globalTeamPrefix : teamPrefix(target);
      await kv.delete(prefix + teamId);
      bb.rpc.experimental_invalidate([threadBadgeColorsTag]);
      return null;
    },
    async agent_thread_prepare({ projectId, teamId }, { experimental_signal: signal }) {
      await projects.get({ projectId, signal });
      return prepareTeam(projectId, teamId);
    },
    async agent_thread_get({ projectId, threadId }, { experimental_signal: signal }) {
      const { orchestrator } = await boundOrchestrator(threadId, projectId, signal);
      if (orchestrator !== null) return { id: orchestrator.id, name: orchestrator.name, kind: "orchestrator" as const };
      const team = await chatTeam(threadId, projectId, signal);
      return team === null ? null : { id: team.id, name: team.name };
    },
    async agent_thread_selection({ projectId, threadId }, { experimental_signal: signal }) {
      const [thread, metadata] = await Promise.all([
        projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
      ]);
      const selection = await readThreadSelection(thread, metadata);
      const role = thread.parentThreadId === null && selection.active ? await profileRole(thread, metadata) : null;
      const requiredModel = role ? { providerId: role.execution.providerId, model: role.execution.model } : undefined;
      return { ...selection, parentThreadId: thread.parentThreadId, ...(requiredModel ? { requiredModel } : {}) };
    },
    agent_thread_set_active({ projectId, threadId, active }, { experimental_signal: signal }) {
      return changeThreadProfile(threadId, async () => {
        const [thread, metadata] = await Promise.all([
          projectThread(threadId, projectId, signal), threads.getPluginMetadata({ threadId, signal }),
        ]);
        const current = await readThreadSelection(thread, metadata);
        if (current.active === active) return current;
        if (!current.profile) throw new Error("Select an Orchestrator profile first.");
        const binding = profileMetadataSchema.parse(active ? metadata[pausedProfileKey] : metadata);
        const role = active ? await profileRole(thread, binding) : null;
        await prepareThreadProfileChange(thread, current.profile.kind === "orchestrator", signal, role?.execution);
        await threads.updatePluginMetadata({
          threadId,
          set: active ? binding : { [pausedProfileKey]: binding },
          remove: active ? [pausedProfileKey] : profileMetadataKeys,
        });
        return { profile: current.profile, active };
      });
    },
    async agent_thread_badges({ keys }, { experimental_signal: signal }) {
      const ids = [...new Set(keys)];
      const badges = new Map<string, ThreadBadges>(ids.map((id) => [id, null]));
      for (let offset = 0; offset < ids.length; offset += 200) {
        const batch = await threads.experimental_listPluginMetadata({ threadIds: ids.slice(offset, offset + 200), signal });
        await Promise.all(batch.threads.map(async ({ threadId, metadata }) => {
          const thread = await threads.get({ threadId, signal });
          badges.set(threadId, await describeThreadBadges(thread, metadata, signal));
        }));
      }
      return Object.fromEntries(badges);
    },
    async agent_thread_last_model({ projectId, threadId }, { experimental_signal: signal }) {
      await projectThread(threadId, projectId, signal);
      const limit = 100;
      let beforeSeq: number | undefined;
      let lastUsedTurn: string | undefined;
      let acceptedRequest: string | undefined;
      let foundTurnStart = false;
      let nearTurnStart = false;
      for (;;) {
        const events = await threads.events.list({
          threadId, signal, order: "desc", beforeSeq, limit,
          types: [
            "turn/completed", "item/agentMessage/delta", "thread/tokenUsage/updated", "provider/modelFallback",
            "turn/started", "turn/input/accepted", "client/thread/start", "client/turn/start", "client/turn/requested",
          ],
        });
        for (const { type, data, scope } of events) {
          const turnId = scope.kind === "turn" ? scope.turnId : undefined;
          if (!lastUsedTurn) {
            const used = (type === "turn/completed" && data.status === "completed") ||
              (type === "item/agentMessage/delta" && Boolean(data.delta)) ||
              (type === "thread/tokenUsage/updated" && data.tokenUsage.last.totalTokens > 0);
            if (used) lastUsedTurn = turnId;
            continue;
          }
          const sameTurn = turnId === lastUsedTurn;
          if (sameTurn && type === "provider/modelFallback" && data.fallbackModel) return data.fallbackModel;
          if (sameTurn && type === "turn/input/accepted") acceptedRequest = data.clientRequestId;
          if (type === "turn/started") {
            nearTurnStart = sameTurn;
            foundTurnStart ||= sameTurn;
          }
          if (type === "client/thread/start" || type === "client/turn/start") {
            const { model } = data.request.params;
            if ((sameTurn || (turnId === undefined && nearTurnStart)) && typeof model === "string" && model) return model;
          }
          if (foundTurnStart && type === "client/turn/requested" && data.target.kind !== "steer" &&
            data.requestId === acceptedRequest && data.execution.model) {
            return data.execution.model;
          }
        }
        if (events.length < limit) return null;
        beforeSeq = events[events.length - 1].seq;
      }
    },
    agent_thread_set(selection, { experimental_signal: signal }) {
      const { projectId, threadId } = selection;
      return changeThreadProfile(threadId, async () => {
        const current = await boundOrchestrator(threadId, projectId, signal);
        if ("orchestratorId" in selection) {
          const binding = await prepareOrchestrator(projectId, selection.orchestratorId, threadId);
          if (binding.orchestrator.flat && (current.thread.parentThreadId !== null || current.thread.originKind === "fork")) {
            throw new Error("Select an orchestrator profile on a root thread.");
          }
          await prepareThreadProfileChange(current.thread, current.orchestrator !== null, signal, binding.orchestrator.execution);
          await threads.updatePluginMetadata({
            threadId, set: { agentOrchestrator: binding }, remove: ["agentTeam", "agentTeamLaunch", pausedProfileKey],
          });
          return { id: binding.orchestrator.id, name: binding.orchestrator.name, kind: "orchestrator" as const };
        }
        const binding = selection.teamId === null ? null : await prepareTeam(projectId, selection.teamId, threadId);
        await prepareThreadProfileChange(current.thread, current.orchestrator !== null, signal, binding?.team.orchestrator.execution);
        if (!binding) {
          await threads.updatePluginMetadata({ threadId, remove: [...profileMetadataKeys, pausedProfileKey] });
          return null;
        }
        await threads.updatePluginMetadata({
          threadId, set: { agentTeam: binding }, remove: ["agentTeamLaunch", "agentOrchestrator", pausedProfileKey],
        });
        return { id: binding.team.id, name: binding.team.name };
      });
    },
  });

  bb.events.on("experimental_thread.settled", async (event) => {
    const { thread, outcome } = event;
    if (outcome === "deleted" || thread.originPluginId !== bb.pluginId || !thread.parentThreadId || thread.originKind === "fork" ||
      assignmentThreads.active(thread.id) !== thread.id) return;
    const metadata = await threads.getPluginMetadata({ threadId: thread.id });
    const worker = workerMembership(thread, metadata);
    const rootId = assignmentThreads.root(thread.id);
    const assignment = readAssignment(metadata, thread.projectId, thread.parentThreadId);
    const flatWorker = assignment?.workerInstructions !== undefined ? assignment.member : null;
    const roundId = worker || flatWorker ? rootId : teamRounds.latest(rootId)?.id ?? rootId;
    if (outcome === "failed" && thread.failedTurn && await routeFor(thread, metadata) !== null && await reserveAvailable(bb)) return;
    if (!worker && thread.parentNotifications !== "off") return;
    const lead = await threads.get({ threadId: assignmentThreads.active(thread.parentThreadId) });
    if (lead.deletedAt !== null || lead.projectId !== thread.projectId) return;

    if (outcome === "cancelled" || outcome === "archived") {
      const detail = outcome === "archived" ? "The assignment thread was archived." : "A queued assignment request was cancelled.";
      const source = outcome === "archived" ? `archived:${thread.id}:${thread.archivedAt}` : `cancelled:${thread.id}:${event.entry.id}`;
      if (worker) conversation.add(worker.room, { author: worker.author, kind: "error", threadId: thread.id, text: detail, source });
      await notifyParent(thread, metadata, worker?.author ?? flatWorker?.name ?? thread.title ?? "Team lead", "error", detail, source, roundId);
      return;
    }

    const [terminal] = await threads.events.list({ threadId: thread.id, types: ["turn/completed"], order: "desc", limit: 1 });
    const text = outcome === "failed" ? event.error || "The worker's turn failed."
      : event.lastAssistantText || "The worker's turn ended without a written result.";
    const source = `${outcome}:${thread.id}:${terminal?.seq ?? thread.updatedAt}`;
    const kind = outcome === "failed" ? "error" : "result";
    if (worker) conversation.add(worker.room, { author: worker.author, kind, text: text.slice(0, 24000), threadId: thread.id, source });

    if (worker) {
      await notifyParent(thread, metadata, worker.author, kind, text, source);
    } else if (flatWorker) {
      await notifyParent(thread, metadata, flatWorker.name, kind, text, source);
    } else if (kind === "result") {
      // New rounds notify at commit time, so delayed settled events cannot deliver a later round's report.
      const report = await kv.get<string>(teamResultKey(rootId));
      if (report !== undefined) await notifyParent(thread, metadata, thread.title ?? "Team lead", kind, report, `team-result:${rootId}`);
    } else {
      const current = await threads.get({ threadId: thread.id });
      if (current.failedTurn?.turnRequestId === thread.failedTurn?.turnRequestId && current.status === "error") {
        await notifyParent(thread, metadata, thread.title ?? "Team lead", kind, text, source, roundId);
      }
    }
  });

  for (const event of ["thread.active", "thread.idle", "thread.failed"] as const) {
    bb.events.on(event, ({ thread }) => { bb.rpc.experimental_invalidate([threadModelTag(thread.id)]); });
  }

  bb.experimental_hooks.on("thread.delete_finalize", async ({ threadId }) => {
    conversation.delete(threadId);
    await Promise.all([kv.delete(assignedKey(threadId)), kv.delete(chatKey(threadId)), kv.delete(teamResultKey(threadId)), ...teamRounds.forThread(threadId).map(async ({ id }) => {
      await kv.delete(teamResultKey(id));
      teamRounds.delete(id);
    })]);
    return { action: "proceed" };
  });

  bb.rpc.register(orchestratorUsageRpc, {
    async agent_usage_catalog({ projectId }, { experimental_signal: signal }) {
      await projects.get({ projectId, signal });
      const [teams, coordinators] = await Promise.all([listTeams(projectId), listOrchestrators(projectId)]);
      return { teams, coordinators };
    },
    async agent_usage_threads({ projectId, threadIds }, { experimental_signal: signal }) {
      const { threads: entries } = await threads.experimental_listPluginMetadata({ threadIds, signal });
      const bindings = await Promise.all(entries.map(async ({ threadId, metadata }) => {
        const thread = await threads.get({ threadId, signal });
        if (thread.projectId !== projectId || thread.deletedAt !== null) return null;
        const allowLaunch = thread.originPluginId === bb.pluginId && thread.originKind !== "fork";
        return {
          threadId,
          team: await teamFromMetadata(metadata, threadId, projectId, allowLaunch),
          coordinator: orchestratorFromMetadata(metadata, threadId, projectId, allowLaunch),
          assignment: allowLaunch && thread.parentThreadId !== null ? readAssignment(metadata, projectId, thread.parentThreadId) : null,
        };
      }));
      return bindings.filter((binding) => binding !== null);
    },
  });
}
