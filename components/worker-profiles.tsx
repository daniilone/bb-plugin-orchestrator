import { useState, type FormEvent } from "react";
import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { agentTeamRpc, defaultThreadBadgeColors, type AgentRole, type AgentScope, type MainOrchestrator, type Worker } from "@/lib/orchestrator-contract";
import { useOrchestratorPluginId, useOrchestratorRpc } from "./orchestrator-rpc";
import { ProfileRow, ReserveAvailable, RoleEditor, TargetScope, useProfileExecution } from "./project-agents";
import { Button } from "./ui/button";
import { useFlatProfiles, useWorkerProfiles } from "./worker-queries";
import { errorMessage } from "./utils";

type Draft = Omit<Worker, "execution"> & { execution?: AgentRole["execution"]; workerIds?: string[] };

export function WorkerProfiles({ projectId }: { projectId?: string }) {
  const pluginId = useOrchestratorPluginId();
  const workers = useWorkerProfiles(projectId);
  const orchestrators = useFlatProfiles(projectId);
  const reserve = useRpcQuery({
    contract: agentTeamRpc, pluginId: pluginId ?? undefined, method: "reserve_provider_available", input: null,
  });
  const [scope, setScope] = useState<AgentScope>(projectId ? "project" : "global");
  const [kind, setKind] = useState<"worker" | "orchestrator">("orchestrator");
  const [draft, setDraft] = useState<Draft>();
  const profiles = kind === "worker" ? workers.data : orchestrators.data;
  const visible = profiles?.filter((profile) => (profile.scope ?? "project") === scope);
  const error = workers.error ?? orchestrators.error;

  function newDraft() {
    setDraft({ id: crypto.randomUUID(), name: "", instructions: "", ...(kind === "orchestrator" ? { workerIds: [] } : {}) });
  }

  return (
    <ReserveAvailable.Provider value={reserve.data === true}>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {draft ? <ProfileEditor key={draft.id} initial={draft} existing={!!profiles?.some(({ id }) => id === draft.id)}
          kind={kind} projectId={projectId} scope={scope} workers={workers.data ?? []} cancel={() => setDraft(undefined)}
          done={(target) => {
            setDraft(undefined);
            setScope(target);
            void workers.refetch();
            void orchestrators.refetch();
          }} /> : <div className="max-w-2xl space-y-3">
          <nav aria-label="Profile type" className="flex flex-wrap gap-2">
            <Button size="sm" variant={kind === "orchestrator" ? "secondary" : "ghost"} onClick={() => setKind("orchestrator")} aria-pressed={kind === "orchestrator"}>Orchestrators</Button>
            <Button size="sm" variant={kind === "worker" ? "secondary" : "ghost"} onClick={() => setKind("worker")} aria-pressed={kind === "worker"}>Workers</Button>
          </nav>
          {projectId ? <TargetScope projectId={projectId} scope={scope} editable disabled={false} onChange={setScope} /> : null}
          {error ? <div role="alert" className="text-sm text-destructive">{errorMessage(error)}
            <Button size="sm" variant="ghost" onClick={() => { void workers.refetch(); void orchestrators.refetch(); }}>Retry</Button>
          </div> : null}
          <Button size="sm" onClick={newDraft} disabled={!workers.data || !orchestrators.data}>
            {kind === "worker" ? "New worker" : "New orchestrator"}
          </Button>
          {visible?.map((profile) => <ProfileRow key={profile.id} name={profile.name}
            detail={[profile.execution.providerId, profile.execution.model, profile.execution.reasoningLevel].filter(Boolean).join(" / ")}
            onEdit={() => setDraft(profile)}
            onCopy={() => setDraft({ ...profile, id: crypto.randomUUID(), name: profile.name.slice(0, 73).trimEnd() + " (copy)" })} />)}
        </div>}
      </div>
    </ReserveAvailable.Provider>
  );
}

function ProfileEditor({ initial, existing, kind, projectId, scope, workers, done, cancel }: {
  initial: Draft;
  existing: boolean;
  kind: "worker" | "orchestrator";
  projectId?: string;
  scope: AgentScope;
  workers: Worker[];
  done: (scope: AgentScope) => void;
  cancel: () => void;
}) {
  const rpc = useOrchestratorRpc(agentTeamRpc);
  const [draft, setDraft] = useState(initial);
  const [target, setTarget] = useState(scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const executionProject = target === "project" ? projectId : undefined;
  const { seed, catalogError } = useProfileExecution(executionProject);
  const workerIds = draft.workerIds ?? [];
  const eligible = workers.filter(({ scope }) => target === "project" || scope === "global");
  const context = { ...(projectId ? { projectId } : {}), scope: target };

  async function save(event: FormEvent) {
    event.preventDefault();
    const execution = draft.execution ?? seed;
    if (busy || !execution) return;
    setBusy(true);
    setError(undefined);
    try {
      const { id, name, instructions, reserves, badgeColor } = draft;
      // Pickers can supply undefined optional fields, which are excluded from the JSON payload.
      const profile: Worker = JSON.parse(JSON.stringify({ id, name, instructions, execution, reserves, badgeColor }));
      if (kind === "worker") await rpc.call("agent_workers_save", { ...context, worker: profile });
      else {
        const orchestrator: MainOrchestrator = { ...profile, workerIds };
        await rpc.call("agent_flat_orchestrators_save", { ...context, orchestrator });
      }
      done(target);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(undefined);
    try {
      if (kind === "worker") await rpc.call("agent_workers_delete", { ...context, workerId: draft.id });
      else await rpc.call("agent_flat_orchestrators_delete", { ...context, orchestratorId: draft.id });
      done(target);
    } catch (cause) {
      setError(errorMessage(cause));
      setBusy(false);
    }
  }

  return <form className="max-w-2xl space-y-3" onSubmit={(event) => void save(event)}>
    <TargetScope projectId={projectId} scope={target} disabled={busy} editable={!existing} onChange={(scope) => {
      setTarget(scope);
      setDraft((value) => ({ ...value, workerIds: scope === "global"
        ? value.workerIds?.filter((id) => workers.some((worker) => worker.id === id && worker.scope === "global"))
        : value.workerIds }));
    }} />
    <RoleEditor role={draft} legend={kind === "worker" ? "Worker" : "Orchestrator"} nameLabel="Name" projectId={executionProject}
      seed={seed} disabled={busy} defaultBadgeColor={kind === "worker" ? defaultThreadBadgeColors.agent : defaultThreadBadgeColors.orchestrator}
      onChange={(role) => setDraft({ ...draft, ...role })} />
    {kind === "orchestrator" ? <fieldset className="space-y-2 rounded-md border border-border p-3" disabled={busy}>
      <legend className="px-1 text-sm font-medium">Worker pool</legend>
      {eligible.length === 0 ? <p className="text-sm text-muted-foreground">Create a worker in the Workers tab to add it here.</p> : null}
      {eligible.map((worker) => <label key={worker.id} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={workerIds.includes(worker.id)} onChange={(event) => {
          const checked = event.currentTarget.checked;
          setDraft({ ...draft, workerIds: checked ? [...workerIds, worker.id] : workerIds.filter((id) => id !== worker.id) });
        }} />
        {worker.name}{worker.scope === "global" ? " (Global)" : ""}
      </label>)}
    </fieldset> : null}
    {error || catalogError ? <p role="alert" className="text-sm text-destructive">{error ?? catalogError}</p> : null}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" size="sm" disabled={busy || !(draft.execution ?? seed)}>Save</Button>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={cancel}>Cancel</Button>
      {existing ? <Button type="button" size="sm" variant="ghost" disabled={busy}
        onClick={() => confirmDelete ? void remove() : setConfirmDelete(true)}>{confirmDelete ? "Confirm deletion" : "Delete"}</Button> : null}
    </div>
  </form>;
}
