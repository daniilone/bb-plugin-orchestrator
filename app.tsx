import { useEffect, useState } from "react";
import {
  definePluginApp,
  experimental_NewThreadComposer as NewThreadComposer,
  useBbNavigate,
  useComposer,
  useRpc,
  useSdk,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { ProjectAgents } from "./components/project-agents";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { OrchestratorDetailsDialog, OrchestratorProfileMenu, ThreadOrchestratorButton, orchestratorIcon, orchestratorPopupId } from "./components/thread-orchestrator";
import { NewThreadProfilePicker, profileOptions, selectedOrchestratorId, useAgentTeams, useMainOrchestrators } from "./components/thread-team";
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

function NewThreadOrchestrator() {
  const { scope, key } = useComposer();
  return scope.kind === "new-thread" && scope.projectId
    ? <ComposeProfile key={`${key}:${scope.projectId}`} projectId={scope.projectId} />
    : null;
}

function ComposeProfile({ projectId }: { projectId: string }) {
  const composer = useComposer();
  const navigate = useBbNavigate();
  const { teams, error: teamsError, reload: reloadTeams } = useAgentTeams(projectId);
  const { orchestrators, error: orchestratorsError, reload: reloadOrchestrators } = useMainOrchestrators(projectId);
  const [selection, setSelection] = useState("");
  const [error, setError] = useState<string>();
  const groups = profileOptions(teams ?? [], orchestrators ?? []);
  const selected = groups.some(({ options }) => options.some(({ id, disabled }) => id === selection && !disabled));
  const catalogError = teamsError || orchestratorsError;
  const loading = !teams || !orchestrators;

  async function start() {
    setError(undefined);
    const coordinatorId = selectedOrchestratorId(selection);
    try {
      await composer.submit({
        experimental_data: {
          projectId,
          profile: coordinatorId ? { kind: "orchestrator", id: coordinatorId } : { kind: "team", id: selection },
        },
      });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-border bg-card px-3 py-2">
      <label className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
        <Icon name={orchestratorIcon} className="size-4 shrink-0 text-muted-foreground" />
        Orchestrator
        <select className="min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1 text-sm"
          value={selection} disabled={loading || Boolean(catalogError) || composer.isSubmitting}
          onChange={({ target }) => { setSelection(target.value); setError(undefined); }}>
          <option value="">{loading && !catalogError ? "Loading profiles…" : "No profile"}</option>
          {groups.filter(({ options }) => options.length > 0).map(({ label, options }) => (
            <optgroup key={label} label={label}>
              {options.map(({ id, name, disabled }) => (
                <option key={id} value={id} disabled={disabled}>{name}{disabled ? " (No available teams)" : ""}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {selection ? (
        <Button type="button" size="sm" disabled={!selected || loading || Boolean(catalogError) || composer.isSubmittingBlocked || composer.isSubmitting}
          title={composer.submittingBlockedReason ?? undefined} onClick={() => void start()}>
          {composer.isSubmitting ? "Starting…" : "Start with profile"}
        </Button>
      ) : (
        <Button type="button" size="sm" variant="ghost"
          onClick={() => navigate.toPluginPanel(panelPath, { subPath: `project/${projectId}` })}>Manage profiles</Button>
      )}
      {catalogError || error ? (
        <div className="flex w-full items-center gap-2 text-xs text-destructive" role="alert">
          {catalogError || error}
          {catalogError ? <Button type="button" size="sm" variant="ghost"
            onClick={() => { reloadTeams(); reloadOrchestrators(); }}>Retry</Button> : null}
        </div>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "orchestrator", title: "Orchestrator", icon: orchestratorIcon, path: panelPath, component: OrchestratorPage });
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
    banners: [{ id: "choose-profile", chrome: "bare", component: NewThreadOrchestrator }],
  });
  app.slots.experimental_newThreadPanelAction({
    id: "agent-profile", title: "New agent thread", icon: orchestratorIcon, component: () => null,
    run: ({ projectId, navigate }) => navigate.toPluginPanel(panelPath, { subPath: projectId ? `new/${projectId}` : "new" }),
  });
});
