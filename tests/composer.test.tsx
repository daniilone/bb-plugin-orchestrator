// @vitest-environment jsdom
import { fireEvent, waitFor, within } from "@testing-library/react";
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

it("submits the native draft with the profile chosen for the current project", async () => {
  const app = await loadApp();
  const banner = app.composerCustomizations.find(({ scopes }) => scopes?.includes("new-thread"))!.banners![0];
  const slot = renderSlot<Record<string, never>, typeof profileReadContract>(banner, {}, {
    experimental_rpcContract: profileReadContract,
    context: { projectId },
    composer: { text: "Review the changes" },
    rpc: {
      agent_teams_list: ({ projectId: requestedProject }) => requestedProject === projectId ? [reviewTeam] : [],
      agent_orchestrators_list: () => [],
    },
  });
  try {
    await slot.findByRole("option", { name: "Review team" });
    const picker = slot.getByRole("combobox", { name: "Orchestrator" });
    fireEvent.change(picker, { target: { value: teamId } });
    fireEvent.click(slot.getByRole("button", { name: "Start with profile" }));
    expect(slot.inspection.composer.submits).toEqual([{
      experimental_data: { projectId, profile: { kind: "team", id: teamId } },
    }]);
    await slot.behavior.setComposerScope({ kind: "new-thread", projectId: "proj_other" });
    await waitFor(() => expect(slot.queryByRole("button", { name: "Start with profile" })).toBeNull());
  } finally {
    slot.lifecycle.unmount();
  }
});

it("filters profiles, distinguishes preview from selection and toggles the selected profile", async () => {
  const app = await loadApp();
  const existing = app.composerCustomizations.find(({ scopes }) => scopes?.includes("thread"))!;
  const { component: Action } = existing.actions![0];
  const { component: Banner } = existing.banners![0];
  const { component: Menu } = existing.experimental_popups![0];
  const panelContract = {
    ...profileReadContract,
    agent_team_chat: agentTeamRpc.agent_team_chat,
    agent_thread_selection: agentTeamRpc.agent_thread_selection,
    agent_thread_set_active: agentTeamRpc.agent_thread_set_active,
    agent_thread_set: agentTeamRpc.agent_thread_set,
  };
  let current: { id: string; name: string } | null = null;
  let active = false;
  const slot = renderSlot<Record<string, never>, typeof panelContract>({
    component: () => <><Action /><Menu /><Banner /></>,
  }, {}, {
    context: { projectId, threadId: "thr_agent_test" },
    experimental_rpcContract: panelContract,
    rpc: {
      agent_teams_list: () => [{ ...reviewTeam, scope: "global" }],
      agent_orchestrators_list: () => [],
      agent_team_chat: () => null,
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
    expect(button.textContent).toBe("");
    expect((slot.getByRole("switch", { name: "Active" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(slot.getByRole("tab", { name: "Teams" }));
    const detailsButton = await slot.findByRole("button", { name: "Details for Review team (Global)" });
    const globalFilter = slot.getByRole("switch", { name: "Global profiles" });
    expect(globalFilter.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(globalFilter);
    expect(slot.queryByRole("button", { name: "Details for Review team (Global)" })).toBeNull();
    fireEvent.click(globalFilter);
    fireEvent.click(await slot.findByRole("button", { name: "Details for Review team (Global)" }));
    const dialog = await slot.findByRole("dialog", { name: "Orchestrator" });
    expect(slot.container.contains(dialog)).toBe(false);
    expect(within(dialog).getByRole("navigation", { name: "Profiles" }).nextElementSibling)
      .toBe(within(dialog).getByRole("region", { name: "Profile details" }));
    expect(slot.getByRole("button", { name: "Manage profiles" }).nextElementSibling)
      .toBe(slot.getByRole("button", { name: "Close Orchestrator" }));
    expect(slot.getByRole("region", { name: "Profile details" }).textContent).toContain("Reviewer");
    expect(dialog.querySelector('[aria-label="Selected"]')).toBeNull();
    expect(current).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Select profile" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    expect(slot.getByRole("button", { name: "Orchestrator: Review team" }).textContent).toBe("");
    const activeSwitch = slot.getByRole("switch", { name: "Active" });
    expect(activeSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(activeSwitch);
    await slot.findByRole("button", { name: "Orchestrator: Review team (inactive)" });
    expect(slot.getByRole("button", { name: "Review team (Global)" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot.getByRole("button", { name: "Details for Review team (Global)" }));
    const selectedDialog = await slot.findByRole("dialog", { name: "Orchestrator" });
    expect(selectedDialog.querySelector('[aria-label="Selected"]')).not.toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Close Orchestrator" }));
    await waitFor(() => expect(slot.queryByRole("dialog")).toBeNull());
    fireEvent.click(slot.getByRole("button", { name: "Clear selection" }));
    await waitFor(() => expect(slot.getByRole("switch", { name: "Active" }).hasAttribute("disabled")).toBe(true));
    fireEvent.click(slot.getByRole("button", { name: "Review team (Global)" }));
    await waitFor(() => expect(slot.getByRole("switch", { name: "Active" }).getAttribute("aria-checked")).toBe("true"));
    expect(slot.getByRole("button", { name: "Review team (Global)" }).getAttribute("aria-pressed")).toBe("true");
  } finally {
    slot.lifecycle.unmount();
  }
});
