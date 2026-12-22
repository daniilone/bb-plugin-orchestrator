import { useState } from "react";
import {
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  useBbNavigate,
  useSdk,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { OrchestratorPluginProvider, useOrchestratorRpc } from "./components/orchestrator-rpc";
import { WorkerProfiles } from "./components/worker-profiles";
import { Button } from "./components/ui/button";
import { OrchestratorDetailsDialog, ThreadOrchestratorButton, orchestratorIcon } from "./components/thread-orchestrator";
import { NewThreadProfilePicker, selectedOrchestratorId, useMainOrchestrators } from "./components/thread-team";
import { agentThreadLaunchRpc } from "./lib/orchestrator-thread-launch";
import { registerProjectWorkspaceExtension, type WorkspaceTabContext } from "./lib/project-workspace-extension";
const panelPath = "orchestrator";

function OrchestratorSettings() {
  const navigate = useBbNavigate();

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 justify-end px-3 py-2">
        <Button size="sm" variant="outline" onClick={() => navigate.toPluginPanel(panelPath, { subPath: "new" })}>
          New agent thread
        </Button>
      </div>
      <WorkerProfiles />
    </div>
  );
}

function OrchestratorPage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const compose = subPath === "new" || subPath.startsWith("new/");

  return (
    <main className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-border p-3">
        <h1 className="mr-auto text-lg font-semibold">{compose ? "New agent thread" : "Orchestrator"}</h1>
        {compose ? <Button size="sm" variant="outline" onClick={() => navigate.experimental_toSettings()}>Manage profiles</Button> : null}
      </header>
      {compose ? <AgentComposer /> : <OrchestratorSettings />}
    </main>
  );
}

function AgentComposer({ projectId }: { projectId?: string }) {
  const sdk = useSdk();
  const rpc = useOrchestratorRpc(agentThreadLaunchRpc);
  const navigate = useBbNavigate();
  const { orchestrators, error: orchestratorsError, reload: reloadOrchestrators } = useMainOrchestrators(projectId);
  const [selection, setSelection] = useState("");
  const coordinatorId = selectedOrchestratorId(selection);
  const coordinator = orchestrators?.find(({ id }) => id === coordinatorId);
  const execution = coordinator?.execution;

  async function submit(request: NewThreadRequest) {
    const profile = coordinator;
    if (selection && (!profile || (profile.scope !== "global" && projectId !== request.projectId))) {
      throw new Error("Select a profile available in the thread’s project.");
    }
    const thread = profile ? await rpc.call("agent_thread_spawn", {
      request,
      profile: { kind: "orchestrator", id: profile.id },
    }) : await sdk.threads.spawn(request);
    navigate.toThread(thread.id);
  }

  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-[760px] flex-col overflow-auto p-4">
      <NewThreadProfilePicker projectId={projectId} value={selection} onChange={setSelection} teams={[]} orchestrators={orchestrators ?? []} />
      {orchestratorsError ? <div className="p-2 text-sm text-destructive" role="alert">
        {orchestratorsError}
        <Button size="sm" variant="ghost" onClick={() => { void reloadOrchestrators(); }}>Retry</Button>
      </div> : null}
      <NewThreadComposer defaultProjectId={projectId} defaultProviderId={execution?.providerId}
        defaultModel={execution?.model} defaultReasoningLevel={execution?.reasoningLevel || undefined}
        defaultServiceTier={execution?.serviceTier} onSubmit={submit} />
    </div>
  );
}

function WorkspaceSpaceOrchestratorTab({
  pluginId,
  backingProjectId,
  scopeName,
}: WorkspaceTabContext & { pluginId: string }) {
  if (!backingProjectId) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        Orchestrator profiles require a space backing project.
      </div>
    );
  }

  return (
    <OrchestratorPluginProvider pluginId={pluginId}>
      <div className="flex h-full min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <h2 className="text-sm font-semibold">Orchestrator — {scopeName}</h2>
        </header>
        <WorkerProfiles key={backingProjectId} projectId={backingProjectId} />
      </div>
    </OrchestratorPluginProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "orchestrator", component: OrchestratorSettings });
  app.slots.navPanel({
    id: "orchestrator",
    title: "Orchestrator",
    icon: orchestratorIcon,
    path: panelPath,
    component: OrchestratorPage,
    experimental_hideFromNavigation: true,
  });
  app.composer.customize({
    id: "existing-thread", scopes: ["thread"],
    actions: [{ id: "open-orchestrator", component: ThreadOrchestratorButton }],
    banners: [{ id: "orchestrator-dialog", chrome: "bare", component: OrchestratorDetailsDialog }],
  });
  app.composer.customize({
    id: "new-thread", scopes: ["new-thread"],
    actions: [{ id: "open-orchestrator", component: ThreadOrchestratorButton }],
  });
  app.contentScripts.register({
    id: "register-workspace-extension",
    mount({ pluginId }) {
      function BoundWorkspaceSpaceOrchestratorTab(ctx: WorkspaceTabContext) {
        return <WorkspaceSpaceOrchestratorTab {...ctx} pluginId={pluginId} />;
      }
      return registerProjectWorkspaceExtension({
        pluginId,
        name: "Orchestrator",
        description: "Configure space workers and orchestrators, and select orchestrator profiles in Project Workspace chats.",
        tabs: [
          {
            id: "orchestrator",
            title: "Orchestrator",
            icon: orchestratorIcon,
            description: "Configure workers and orchestrators for this space.",
            scopes: ["space"],
            component: BoundWorkspaceSpaceOrchestratorTab,
          },
        ],
      });
    },
  });
});
