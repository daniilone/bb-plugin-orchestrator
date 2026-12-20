// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import type { ExperimentalThread } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import { agentTeamRpc } from "../lib/agent-team-contract";
import {
  WORKSPACE_EXTENSIONS_SYMBOL,
  type WorkspaceExtensionRegistration,
  type WorkspaceTabContext,
} from "../lib/project-workspace-extension";

const projectId = "proj_agent_test";
const spaceBackingProjectId = "proj_space_backing";
const teamId = "ff757bae-10c0-4b16-bfaa-2627fca8e44b";
const reviewTeam = {
  id: teamId,
  name: "Review team",
  orchestrator: {
    id: "4050b09b-25ea-45ed-9812-3ea0e6eb5e0e",
    name: "Lead",
    instructions: "Review the changes.",
    execution: { providerId: "codex", model: "default", reasoningLevel: "" },
  },
  workers: [{
    id: "a6154d8f-5ba6-4118-83b3-c99cb848ac4c",
    name: "Reviewer",
    instructions: "Check the changes.",
    execution: { providerId: "codex", model: "default", reasoningLevel: "" },
  }],
};
const loadApp = () => loadPluginApp(() => import("../app"));

function installWorkspaceRegistryMock(initial: {
  enabledGlobal?: boolean;
  disabledProjects?: string[];
} = {}) {
  let enabledGlobal = initial.enabledGlobal ?? true;
  let disabledProjects = new Set(initial.disabledProjects ?? []);
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  (globalThis as Record<symbol, unknown>)[WORKSPACE_EXTENSIONS_SYMBOL] = {
    version: 1,
    registerExtension: () => () => {},
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isPluginEnabled: (_pluginId: string, target?: { projectId?: string | null }) => {
      if (!enabledGlobal) return false;
      if (target?.projectId && disabledProjects.has(target.projectId)) return false;
      return true;
    },
  };
  return {
    setGlobalEnabled(next: boolean) {
      enabledGlobal = next;
      notify();
    },
    setDisabledProjects(projectIds: string[]) {
      disabledProjects = new Set(projectIds);
      notify();
    },
  };
}

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[WORKSPACE_EXTENSIONS_SYMBOL];
  window.history.replaceState(null, "", "/");
});

it("hides the composer Orchestrator button outside Project Workspace and does not add a global plusMenu item", async () => {
  const app = await loadApp();
  const existing = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"));
  const draft = app.composerCustomizations.find(({ scopes }) => scopes?.includes("new-thread"));
  expect(existing).toBeDefined();
  expect(draft).toBeDefined();
  expect(existing?.plusMenu).toBeUndefined();
  expect(draft?.plusMenu).toBeUndefined();

  window.history.replaceState(null, "", "/threads/thr_native");
  const nativeThreadSlot = renderSlot(existing!.actions![0], {}, {
    context: { projectId, threadId: "thr_native" },
  });
  try {
    expect(nativeThreadSlot.queryByRole("button", { name: /Orchestrator/i })).toBeNull();
    expect(nativeThreadSlot.container.innerHTML).toBe("");
  } finally {
    nativeThreadSlot.lifecycle.unmount();
  }

  const nativeDraftSlot = renderSlot(draft!.actions![0], {}, {
    context: { projectId },
  });
  try {
    expect(nativeDraftSlot.queryByRole("button", { name: /Orchestrator/i })).toBeNull();
    expect(nativeDraftSlot.container.innerHTML).toBe("");
  } finally {
    nativeDraftSlot.lifecycle.unmount();
  }
});

it("shows the composer Orchestrator button in Project Workspace when enabled and navigates its gear button to Orchestrator settings", async () => {
  installWorkspaceRegistryMock({ enabledGlobal: true });
  const app = await loadApp();
  const existing = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"))!;
  const draft = app.composerCustomizations.find(({ scopes }) => scopes?.includes("new-thread"))!;
  const threadContract = {
    agent_teams_list: agentTeamRpc.agent_teams_list,
    agent_orchestrators_list: agentTeamRpc.agent_orchestrators_list,
    agent_thread_selection: agentTeamRpc.agent_thread_selection,
  };

  for (const path of [
    `/plugins/bbflow-project-workspace/workspace/project/${projectId}/thread/thr_proj`,
    `/plugins/bbflow-project-workspace/workspace/environment/wenv_1/thread/thr_env`,
    `/plugins/bbflow-project-workspace/workspace/space/spc_1/thread/thr_space`,
  ]) {
    window.history.replaceState(null, "", path);
    const slot = renderSlot<Record<string, never>, typeof threadContract>(existing.actions![0], {}, {
      context: { projectId, threadId: "thr_ws" },
      experimental_rpcContract: threadContract,
      rpc: {
        agent_teams_list: () => [reviewTeam],
        agent_orchestrators_list: () => [],
        agent_thread_selection: () => ({ profile: null, active: false, parentThreadId: null }),
      },
    });
    try {
      const button = slot.getByRole("button", { name: "Orchestrator" });
      fireEvent.click(button);
      const gear = await slot.findByRole("button", { name: "Manage profiles" });
      fireEvent.click(gear);
      expect(slot.inspection.navigateCalls).toContainEqual({
        method: "experimental_toSettings",
        target: undefined,
      });
    } finally {
      slot.lifecycle.unmount();
    }
  }

  // Also detects Project Workspace via [data-bb-plugin="bbflow-project-workspace"] DOM ancestor on new-thread composers.
  window.history.replaceState(null, "", "/");
  const { component: DraftAction } = draft.actions![0];
  const domSlot = renderSlot({
    component: () => (
      <div data-bb-plugin="bbflow-project-workspace">
        <DraftAction />
      </div>
    ),
  }, {}, {
    context: { projectId },
  });
  try {
    expect(await domSlot.findByRole("button", { name: "Orchestrator" })).toBeTruthy();
  } finally {
    domSlot.lifecycle.unmount();
  }
});

it.each(["other-model", "profile-model"])("warns before sending when the profile requires a different model (selected: %s)", async (model) => {
  installWorkspaceRegistryMock();
  const app = await loadApp();
  const banner = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"))!.banners![0];
  const contract = { agent_thread_selection: agentTeamRpc.agent_thread_selection };
  const slot = renderSlot<Record<string, never>, typeof contract>(banner, {}, {
    context: { projectId, threadId: "thr_ws" },
    composer: { selection: { providerId: "codex", model } },
    experimental_rpcContract: contract,
    rpc: {
      agent_thread_selection: () => ({
        profile: { id: teamId, name: reviewTeam.name },
        active: true,
        parentThreadId: null,
        requiredModel: { providerId: "codex", model: "profile-model" },
      }),
    },
  });
  try {
    await waitFor(() => expect(slot.inspection.rpcCalls).toHaveLength(1));
    if (model === "other-model") {
      expect((await slot.findByRole("alert")).textContent).toContain("codex / profile-model");
    } else {
      expect(slot.queryByRole("alert")).toBeNull();
    }
  } finally {
    slot.lifecycle.unmount();
  }
});

it.each([null, "thr_parent"])("only applies profile models to a root composer (parent: %s)", async (parentThreadId) => {
  installWorkspaceRegistryMock();
  window.history.replaceState(null, "", "/plugins/bbflow-project-workspace");
  const app = await loadApp();
  const action = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"))!.actions![0];
  const coordinator = {
    ...reviewTeam.orchestrator,
    name: "Coordinator",
    execution: { providerId: "codex", model: "coordinator-model", reasoningLevel: "high" },
    teamIds: [teamId],
  };
  const threadContract = {
    agent_teams_list: agentTeamRpc.agent_teams_list,
    agent_orchestrators_list: agentTeamRpc.agent_orchestrators_list,
    agent_thread_selection: agentTeamRpc.agent_thread_selection,
    agent_thread_set: agentTeamRpc.agent_thread_set,
  };
  let profile: { id: string; name: string; kind?: "orchestrator" } | null = null;
  const slot = renderSlot<Record<string, never>, typeof threadContract>(action, {}, {
    context: { projectId, threadId: "thr_ws" },
    experimental_rpcContract: threadContract,
    rpc: {
      agent_teams_list: () => [reviewTeam],
      agent_orchestrators_list: () => [coordinator],
      agent_thread_selection: () => ({ profile, active: !!profile, parentThreadId }),
      agent_thread_set: (input) => {
        profile = "orchestratorId" in input
          ? { id: coordinator.id, name: coordinator.name, kind: "orchestrator" }
          : { id: teamId, name: reviewTeam.name };
        return profile;
      },
    },
  });
  try {
    fireEvent.click(slot.getByRole("button", { name: "Orchestrator" }));
    const teamButton = await slot.findByRole("button", { name: reviewTeam.name });
    await waitFor(() => expect(teamButton.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(teamButton);
    await waitFor(() => expect(teamButton.getAttribute("aria-pressed")).toBe("true"));

    fireEvent.click(slot.getByRole("tab", { name: "Orchestrators" }));
    const coordinatorButton = await slot.findByRole("button", { name: coordinator.name });
    await waitFor(() => expect(coordinatorButton.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(coordinatorButton);
    await waitFor(() => {
      expect(coordinatorButton.getAttribute("aria-pressed")).toBe("true");
      expect(coordinatorButton.getAttribute("aria-disabled")).toBe("false");
    });
    expect(slot.inspection.composer.selections.map(({ model }) => model)).toEqual(
      parentThreadId === null ? [reviewTeam.orchestrator.execution.model, coordinator.execution.model] : [],
    );
  } finally {
    slot.lifecycle.unmount();
  }
});

it("hides the composer Orchestrator button when disabled globally or in the project's space and reacts live to toggles", async () => {
  const workspaceRegistry = installWorkspaceRegistryMock({ enabledGlobal: false });
  const app = await loadApp();
  const existing = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"))!;
  const threadContract = {
    agent_teams_list: agentTeamRpc.agent_teams_list,
    agent_orchestrators_list: agentTeamRpc.agent_orchestrators_list,
    agent_thread_selection: agentTeamRpc.agent_thread_selection,
  };

  window.history.replaceState(null, "", `/plugins/bbflow-project-workspace/workspace/project/${projectId}/thread/thr_proj`);
  const slot = renderSlot<Record<string, never>, typeof threadContract>(existing.actions![0], {}, {
    context: { projectId, threadId: "thr_ws" },
    experimental_rpcContract: threadContract,
    rpc: {
      agent_teams_list: () => [reviewTeam],
      agent_orchestrators_list: () => [],
      agent_thread_selection: () => ({ profile: null, active: false, parentThreadId: null }),
    },
  });
  try {
    // Disabled globally -> hidden.
    expect(slot.queryByRole("button", { name: /Orchestrator/i })).toBeNull();

    // Enable globally -> appears immediately.
    act(() => workspaceRegistry.setGlobalEnabled(true));
    expect(slot.getByRole("button", { name: "Orchestrator" })).toBeTruthy();

    // Disable for this project's space -> disappears immediately.
    act(() => workspaceRegistry.setDisabledProjects([projectId]));
    expect(slot.queryByRole("button", { name: /Orchestrator/i })).toBeNull();

    // Re-enable for this project's space -> reappears.
    act(() => workspaceRegistry.setDisabledProjects([]));
    expect(slot.getByRole("button", { name: "Orchestrator" })).toBeTruthy();
  } finally {
    slot.lifecycle.unmount();
  }
});

it("registers the Project Workspace extension with a space-only Orchestrator tab", async () => {
  const app = await loadApp();
  const script = app.contentScripts.find(({ id }) => id === "register-workspace-extension");
  expect(script).toBeDefined();
  if (!script) throw new Error("Expected register-workspace-extension content script");

  // 1. Before Project Workspace loads: queues extension registration in pending buffer and cleans up on dispose.
  const controller1 = new AbortController();
  const disposeQueued = script.mount({
    pluginId: "bbflow-orchestrator",
    generation: 1,
    signal: controller1.signal,
  } as Parameters<typeof script.mount>[0]);
  const queued = (globalThis as Record<symbol, unknown>)[WORKSPACE_EXTENSIONS_SYMBOL] as {
    version: number;
    pending: Array<{ kind: string; registration: WorkspaceExtensionRegistration; disposed: boolean }>;
  };
  expect(queued?.version).toBe(1);
  expect(queued?.pending).toHaveLength(1);
  expect(queued.pending[0].kind).toBe("extension");
  expect(queued.pending[0].registration).toMatchObject({
    pluginId: "bbflow-orchestrator",
    name: "Orchestrator",
    tabs: [expect.objectContaining({ id: "orchestrator", title: "Orchestrator", scopes: ["space"] })],
  });
  expect(typeof disposeQueued).toBe("function");
  if (typeof disposeQueued === "function") disposeQueued();
  expect(queued.pending).toHaveLength(0);

  // 2. After Project Workspace loads: registers via registerExtension and routes RPCs to orchestrator for space scope.
  const registered: WorkspaceExtensionRegistration[] = [];
  const disposeSpy = vi.fn();
  (globalThis as Record<symbol, unknown>)[WORKSPACE_EXTENSIONS_SYMBOL] = {
    version: 1,
    registerExtension(registration: WorkspaceExtensionRegistration) {
      registered.push(registration);
      return disposeSpy;
    },
  };

  const controller2 = new AbortController();
  const disposeActive = script.mount({
    pluginId: "bbflow-orchestrator",
    generation: 2,
    signal: controller2.signal,
  } as Parameters<typeof script.mount>[0]);
  expect(registered).toHaveLength(1);
  expect(registered[0].tabs).toHaveLength(1);
  expect(registered[0].tabs![0].scopes).toEqual(["space"]);

  const callRpc = vi.fn(async ({ method }: { pluginId: string; method: string }) => {
    if (method === "agent_teams_list") return [reviewTeam];
    return [];
  });
  const spaceContext: WorkspaceTabContext = {
    scopeKind: "space",
    scopeId: "spc_1",
    scopeName: "Platform",
    projectId: null,
    backingProjectId: spaceBackingProjectId,
    spaceId: "spc_1",
    environmentId: null,
  };
  const tabSlot = renderSlot(
    { component: registered[0].tabs![0].component },
    spaceContext,
    {
      pluginId: "bbflow-project-workspace",
      experimental_rpcContract: {
        reserve_provider_available: agentTeamRpc.reserve_provider_available,
      },
      rpc: {
        reserve_provider_available: () => false,
      },
      sdk: {
        plugins: {
          callRpc: callRpc as never,
        },
      },
    },
  );
  try {
    expect(await tabSlot.findByText("Review team")).toBeTruthy();
    expect(tabSlot.getByRole("button", { name: "This space" })).toBeTruthy();
    expect(tabSlot.getByRole("button", { name: "Global library" })).toBeTruthy();
    expect(callRpc).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "bbflow-orchestrator",
      method: "agent_teams_list",
      input: { projectId: spaceBackingProjectId },
    }));
  } finally {
    tabSlot.lifecycle.unmount();
  }

  if (typeof disposeActive === "function") disposeActive();
  expect(disposeSpy).toHaveBeenCalledTimes(1);
});

it("shows a Team chat toggle in the thread header row and renders the Team chat side-panel tab", async () => {
  const app = await loadApp();
  const headerRow = app.threadHeaderRows.find(({ id }) => id === "team-chat-toggle");
  const tab = app.tabs.find(({ id, context }) => id === "team-chat" && context.kind === "thread");
  expect(headerRow).toBeDefined();
  expect(tab).toBeDefined();

  const chatContract = { agent_team_chat: agentTeamRpc.agent_team_chat };
  const threadId = "thr_team_lead";
  const chatPage = {
    name: "Review team",
    teamId,
    threadId,
    messages: [{
      id: 1,
      author: "Lead",
      kind: "task" as const,
      text: "Check the diff for regressions.",
      threadId,
      recipient: "Reviewer",
      time: "2026-12-17T14:00:00.000Z",
    }],
    nextBefore: null,
  };

  const emptyRow = renderSlot(headerRow!, { threadId, projectId, environment: null }, {
    experimental_rpcContract: chatContract,
    rpc: { agent_team_chat: () => null },
  });
  try {
    await waitFor(() => expect(emptyRow.inspection.rpcCalls).toHaveLength(1));
    expect(emptyRow.queryByRole("button", { name: /Team chat/i })).toBeNull();
  } finally {
    emptyRow.lifecycle.unmount();
  }

  const activeRow = renderSlot(headerRow!, { threadId, projectId, environment: null }, {
    pluginId: "bbflow-orchestrator",
    experimental_rpcContract: chatContract,
    rpc: { agent_team_chat: () => chatPage },
    experimental_panel: { toggleTab: () => true },
    experimental_panelTabs: {
      open: true,
      selectedKey: "tab-team-chat",
      tabs: [{
        key: "tab-team-chat",
        title: "Team chat",
        status: null,
        closable: false,
        detail: {
          kind: "plugin",
          pluginId: "bbflow-orchestrator",
          tab: { id: "team-chat", context: { kind: "thread" }, availability: "fixed" },
          params: null,
        },
      }],
    },
  });
  try {
    const toggle = await activeRow.findByRole("button", { name: /Team chat/i });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(activeRow.container.textContent).toContain("Review team");
    expect(toggle.textContent).toContain("1");
    fireEvent.click(toggle);
    expect(activeRow.inspection.experimental_panelCalls).toContainEqual({
      method: "toggleTab",
      options: { tab: { id: "team-chat", context: { kind: "thread" }, availability: "fixed" } },
    });
  } finally {
    activeRow.lifecycle.unmount();
  }

  const tabSlot = renderSlot(
    { component: tab!.component as React.ComponentType<{ threadId: string; environment: null }> },
    { threadId, environment: null },
    {
      experimental_rpcContract: chatContract,
      threads: {
        [threadId]: {
          status: "ready",
          thread: { id: threadId, projectId } as ExperimentalThread,
        },
      },
      rpc: { agent_team_chat: () => chatPage },
    },
  );
  try {
    expect(await tabSlot.findByText("Check the diff for regressions.")).toBeTruthy();
    expect(tabSlot.getByRole("region", { name: "Team chat" }).textContent).toContain("Review team");
  } finally {
    tabSlot.lifecycle.unmount();
  }
});
