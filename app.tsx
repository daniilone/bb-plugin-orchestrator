import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  useBbNavigate,
  useRpc,
  useSdk,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { ProjectAgents } from "./components/project-agents";
import { Button } from "./components/ui/button";
import { OrchestratorDetailsDialog, OrchestratorProfileMenu, ThreadOrchestratorButton, orchestratorIcon, orchestratorPopupId } from "./components/thread-orchestrator";
import { ThreadTeamChatBar, ThreadTeamChatTab, teamChatTabId, useTeamChatVisible } from "./components/thread-team-chat";
import { NewThreadProfilePicker, selectedOrchestratorId, useAgentTeams, useMainOrchestrators } from "./components/thread-team";
import { errorMessage } from "./components/utils";
import { agentThreadLaunchRpc } from "./lib/agent-thread-launch";
const panelPath = "orchestrator";

function OrchestratorPage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const compose = subPath === "new" || subPath.startsWith("new/");
  const initialProject = /^(?:project|new)\/([a-zA-Z0-9_-]+)$/.exec(subPath)?.[1];
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    void sdk.projects.list({ includePersonal: true, signal: controller.signal }).then(setProjects).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [sdk]);

  return (
    <main className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-border p-3">
        <h1 className="mr-auto text-lg font-semibold">{compose ? "New agent thread" : "Orchestrator"}</h1>
        <label className="flex items-center gap-2 text-sm">
          Profile scope
          <select className="rounded-md border border-input bg-background p-1.5" value={initialProject ?? ""}
            onChange={({ target }) => navigate.toPluginPanel(panelPath, {
              subPath: target.value ? `${compose ? "new" : "project"}/${target.value}` : compose ? "new" : "",
            })}>
            <option value="">Global library</option>
            {initialProject && !projects.some(({ id }) => id === initialProject) ? <option value={initialProject}>{initialProject}</option> : null}
            {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel(panelPath, {
          subPath: compose ? initialProject ? `project/${initialProject}` : "" : initialProject ? `new/${initialProject}` : "new",
        })}>{compose ? "Manage profiles" : "New agent thread"}</Button>
      </header>
      {error ? <p className="p-3 text-sm text-destructive" role="alert">{error}</p> : null}
      {compose ? <AgentComposer key={initialProject} projectId={initialProject} /> : <ProjectAgents key={initialProject} projectId={initialProject} />}
    </main>
  );
}

function AgentComposer({ projectId }: { projectId?: string }) {
  const sdk = useSdk();
  const rpc = useRpc<typeof agentThreadLaunchRpc>();
  const navigate = useBbNavigate();
  const { teams, error: teamsError, reload: reloadTeams } = useAgentTeams(projectId);
  const { orchestrators, error: orchestratorsError, reload: reloadOrchestrators } = useMainOrchestrators(projectId);
  const [selection, setSelection] = useState("");
  const coordinatorId = selectedOrchestratorId(selection);
  const team = teams?.find(({ id }) => id === selection);
  const coordinator = orchestrators?.find(({ id }) => id === coordinatorId);
  const execution = coordinator?.execution ?? team?.orchestrator.execution;

  async function submit(request: NewThreadRequest) {
    const profile = coordinator ?? team;
    if (selection && (!profile || (profile.scope !== "global" && projectId !== request.projectId))) {
      throw new Error("Select a profile available in the thread’s project.");
    }
    const thread = profile ? await rpc.call("agent_thread_spawn", {
      request,
      profile: { kind: coordinator ? "orchestrator" : "team", id: profile.id },
    }) : await sdk.threads.spawn(request);
    navigate.toThread(thread.id);
  }

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[760px] flex-col overflow-auto p-4">
      <NewThreadProfilePicker value={selection} onChange={setSelection} teams={teams ?? []} orchestrators={orchestrators ?? []} />
      {teamsError || orchestratorsError ? <div className="p-2 text-sm text-destructive" role="alert">
        {teamsError || orchestratorsError}
        <Button size="sm" variant="ghost" onClick={() => { reloadTeams(); reloadOrchestrators(); }}>Retry</Button>
      </div> : null}
      <NewThreadComposer defaultProjectId={projectId} defaultProviderId={execution?.providerId}
        defaultModel={execution?.model} defaultReasoningLevel={execution?.reasoningLevel || undefined}
        defaultServiceTier={execution?.serviceTier} onSubmit={submit} />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "orchestrator", title: "Orchestrator", icon: orchestratorIcon, path: panelPath, component: OrchestratorPage });
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: teamChatTabId,
    title: "Team chat",
    icon: "MessageSquare",
    layout: "flush",
    useVisible: useTeamChatVisible,
    component: ThreadTeamChatTab,
  });
  app.slots.experimental_threadHeaderRow({
    id: "team-chat-toggle",
    order: 10,
    component: ThreadTeamChatBar,
  });
  app.composer.customize({
    id: "existing-thread", scopes: ["thread"],
    actions: [{ id: "open-orchestrator", component: ThreadOrchestratorButton }],
    banners: [{ id: "orchestrator-dialog", chrome: "bare", component: OrchestratorDetailsDialog }],
    experimental_popups: [{ id: orchestratorPopupId, label: "Orchestrator", component: OrchestratorProfileMenu }],
    plusMenu: [{ id: "orchestrator", label: "Orchestrator", icon: orchestratorIcon, run: ({ composer }) => {
      if (composer.scope.kind === "thread") composer.experimental_openPopup(orchestratorPopupId);
    } }],
  });
  app.composer.customize({
    id: "new-thread", scopes: ["new-thread"],
    actions: [{ id: "open-orchestrator", component: ThreadOrchestratorButton }],
  });
});
