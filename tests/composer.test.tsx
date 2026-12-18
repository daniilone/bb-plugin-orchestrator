// @vitest-environment jsdom
import { fireEvent, waitFor, within } from "@testing-library/react";
import type { ExperimentalThread, PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect, it } from "vitest";
import { agentTeamRpc } from "../lib/agent-team-contract";

const projectId = "proj_agent_test";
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
const profileReadContract = {
  agent_teams_list: agentTeamRpc.agent_teams_list,
  agent_orchestrators_list: agentTeamRpc.agent_orchestrators_list,
};

it("attaches the selected profile to the native draft for its current project", async () => {
  const app = await loadApp();
  const draft = app.composerCustomizations.find(({ scopes }) => scopes?.includes("new-thread"))!;
  expect(draft.banners).toBeUndefined();
  const slot = renderSlot<Record<string, never>, typeof profileReadContract>(draft.actions![0], {}, {
    experimental_rpcContract: profileReadContract,
    context: { projectId },
    composer: { text: "Review the changes" },
    sdk: { plugins: { list: async () => ({ plugins: [] }) } },
    rpc: {
      agent_teams_list: ({ projectId: requestedProject }) => requestedProject === projectId ? [reviewTeam] : [],
      agent_orchestrators_list: () => [],
    },
  });
  try {
    const button = slot.getByRole("button", { name: "Orchestrator" });
    expect(slot.queryByRole("combobox")).toBeNull();
    fireEvent.click(button);
    const tabs = slot.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Teams", "Orchestrators"]);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    fireEvent.click(await slot.findByRole("button", { name: "Details for Review team" }));
    fireEvent.click(await slot.findByRole("button", { name: "Select profile" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(slot.inspection.composer.selection).toMatchObject({ providerId: "codex", model: reviewTeam.orchestrator.execution.model });
    fireEvent.click(slot.getByRole("button", { name: "Orchestrator: Review team" }));
    await slot.findByRole("button", { name: "Review team" });
    expect(slot.queryByRole("button", { name: "Start with profile" })).toBeNull();
    expect(slot.inspection.composer.draft.mentions).toMatchObject([{
      kind: "plugin", provider: "draft-profile", id: `${projectId}/team/${teamId}`, label: "Review team",
    }]);
    expect(slot.inspection.composer.draft.text).toContain("Review the changes");
    await slot.behavior.setComposerScope({ kind: "new-thread", projectId: "proj_other" });
    expect(slot.getByRole("button", { name: "Orchestrator" }).getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => expect(slot.inspection.composer.draft.mentions).toEqual([]));
    expect(slot.inspection.composer.draft.text).toBe("Review the changes");
    fireEvent.click(slot.getByRole("button", { name: "Orchestrator" }));
    const settings = slot.getByRole("button", { name: "Manage profiles" }) as HTMLButtonElement;
    await waitFor(() => expect(settings.disabled).toBe(false));
    fireEvent.click(settings);
    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toPluginPanel", path: "orchestrator", options: { subPath: "project/proj_other" },
    });
  } finally {
    slot.lifecycle.unmount();
  }
});

it("filters profiles, previews details and clears the selected profile when turned off", async () => {
  const app = await loadApp();
  const existing = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"))!;
  const { component: Action } = existing.actions![0];
  const { component: Banner } = existing.banners![0];
  const panelContract = {
    ...profileReadContract,
    agent_thread_selection: agentTeamRpc.agent_thread_selection,
    agent_thread_set_active: agentTeamRpc.agent_thread_set_active,
    agent_thread_set: agentTeamRpc.agent_thread_set,
  };
  let current: { id: string; name: string } | null = null;
  let active = false;
  const slot = renderSlot<Record<string, never>, typeof panelContract>({
    component: () => <><Action /><Banner /></>,
  }, {}, {
    context: { projectId, threadId: "thr_agent_test" },
    sdk: { plugins: { list: async () => ({
      plugins: [{
        id: "project-workspace", enabled: true, status: "running", app: { bundle: { compatible: true } },
      }],
    }) as Awaited<ReturnType<PluginBrowserBbSdk["plugins"]["list"]>> } },
    experimental_rpcContract: panelContract,
    rpc: {
      agent_teams_list: () => [{ ...reviewTeam, scope: "global" }],
      agent_orchestrators_list: () => [],
      agent_thread_selection: () => ({ profile: current, active }),
      agent_thread_set_active: (input) => {
        active = input.active;
        return { profile: current, active };
      },
      agent_thread_set: (input) => {
        current = "teamId" in input && input.teamId ? { id: reviewTeam.id, name: reviewTeam.name } : null;
        active = current !== null;
        return current;
      },
    },
  });
  try {
    const button = slot.getByRole("button", { name: "Orchestrator" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    const popover = await slot.findByRole("dialog", { name: "Orchestrator profiles" });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const settings = await within(popover).findByRole("link", { name: "Manage profiles" });
    const tabList = within(popover).getByRole("tablist", { name: "Profile type" });
    expect(settings.parentElement?.firstElementChild).toBe(tabList);
    const teamsTab = within(tabList).getByRole("tab", { name: "Teams", selected: true });
    const orchestratorsTab = within(tabList).getByRole("tab", { name: "Orchestrators", selected: false });
    expect(within(tabList).getAllByRole("tab")).toEqual([teamsTab, orchestratorsTab]);
    expect(settings.getAttribute("href")).toBe(`/plugins/project-workspace/workspace/project/${projectId}/agents`);
    expect(slot.container.contains(popover)).toBe(false);
    fireEvent.keyDown(popover, { key: "Escape" });
    await waitFor(() => expect(button.getAttribute("aria-expanded")).toBe("false"));
    fireEvent.click(button);
    expect((slot.getByRole("switch", { name: "Active" }) as HTMLButtonElement).disabled).toBe(true);
    await slot.findByRole("button", { name: "Details for Review team (Global)" });
    const globalFilter = slot.getByRole("switch", { name: "Show global profiles" });
    expect(globalFilter.nextElementSibling?.contains(slot.getByRole("switch", { name: "Active" }))).toBe(true);
    expect(globalFilter.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(globalFilter);
    expect(slot.queryByRole("button", { name: "Details for Review team (Global)" })).toBeNull();
    fireEvent.click(globalFilter);
    fireEvent.click(await slot.findByRole("button", { name: "Details for Review team (Global)" }));
    const dialog = await slot.findByRole("dialog", { name: "Orchestrator" });
    expect(slot.container.contains(dialog)).toBe(false);
    expect(within(dialog).getByRole("navigation", { name: "Profiles" }).nextElementSibling)
      .toBe(within(dialog).getByRole("region", { name: "Profile details" }));
    expect((await within(dialog).findByRole("link", { name: "Manage profiles" })).nextElementSibling)
      .toBe(slot.getByRole("button", { name: "Close Orchestrator" }));
    expect(slot.getByRole("region", { name: "Profile details" }).textContent).toContain("Reviewer");
    expect(dialog.querySelector('[aria-label="Selected"]')).toBeNull();
    expect(current).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Select profile" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(slot.inspection.composer.selection).toMatchObject({ model: reviewTeam.orchestrator.execution.model });
    fireEvent.click(await slot.findByRole("button", { name: "Orchestrator: Review team" }));
    expect((await slot.findByRole("button", { name: "Review team (Global)" })).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot.getByRole("button", { name: "Details for Review team (Global)" }));
    const selectedDialog = await slot.findByRole("dialog", { name: "Orchestrator" });
    expect(selectedDialog.querySelector('[aria-label="Selected"]')).not.toBeNull();
    expect(within(selectedDialog).queryByRole("button", { name: "Team chat" })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Close Orchestrator" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());

    fireEvent.click(slot.getByRole("button", { name: "Orchestrator: Review team" }));
    const activeSwitch = slot.getByRole("switch", { name: "Active" });
    expect(activeSwitch.getAttribute("aria-checked")).toBe("true");
    expect(slot.queryByRole("button", { name: "Clear selection" })).toBeNull();
    fireEvent.click(activeSwitch);
    await slot.findByRole("button", { name: "Orchestrator" });
    expect(current).toBeNull();
    expect(activeSwitch.getAttribute("aria-checked")).toBe("false");
    expect(activeSwitch.hasAttribute("disabled")).toBe(true);
    fireEvent.click(slot.getByRole("tab", { name: "Teams" }));
    expect((await slot.findByRole("button", { name: "Review team (Global)" })).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(slot.getByRole("button", { name: "Review team (Global)" }));
    await waitFor(() => expect(slot.getByRole("switch", { name: "Active" }).getAttribute("aria-checked")).toBe("true"));
    const teamButton = await slot.findByRole("button", { name: "Review team (Global)" });
    expect(teamButton.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(teamButton);
    await waitFor(() => expect(teamButton.getAttribute("aria-pressed")).toBe("false"));
    expect(activeSwitch.getAttribute("aria-checked")).toBe("false");
    expect(current).toBeNull();
  } finally {
    slot.lifecycle.unmount();
  }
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
    pluginId: "orchestrator",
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
          pluginId: "orchestrator",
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
