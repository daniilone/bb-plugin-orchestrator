import { useCallback, useId, useState, useSyncExternalStore } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  useComposer,
  useRpc,
  type PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { agentTeamRpc, type AgentTeam, type MainOrchestrator, type ThreadAgentSummary } from "@/lib/agent-team-contract";
import { TeamChat } from "./team-chat";
import { hasAvailableTeam, OrchestratorComposition, profileLabel, TeamComposition, useAgentTeams, useMainOrchestrators } from "./thread-team";
import { Button } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { errorMessage } from "./utils";

export const orchestratorIcon = "orchestrator/network";
export const orchestratorPopupId = "orchestrator-profiles";

type ThreadScope = Extract<PluginComposerScope, { kind: "thread" }>;
type Profile = { kind: "orchestrator"; value: MainOrchestrator } | { kind: "team"; value: AgentTeam };
type ProfileDetails = { profile: Profile; teams: readonly AgentTeam[]; coordinators: readonly MainOrchestrator[] };
const detailsByComposer = new Map<string, { details: ProfileDetails | null; listeners: Set<() => void> }>();

function showDetails(key: string, details: ProfileDetails | null) {
  const entry = detailsByComposer.get(key);
  if (!entry) return;
  entry.details = details;
  for (const notify of entry.listeners) notify();
}

function useDetails(key: string) {
  const subscribe = useCallback((notify: () => void) => {
    const entry = detailsByComposer.get(key) ?? { details: null, listeners: new Set<() => void>() };
    detailsByComposer.set(key, entry);
    entry.listeners.add(notify);
    return () => {
      entry.listeners.delete(notify);
      if (entry.listeners.size === 0) detailsByComposer.delete(key);
    };
  }, [key]);
  return useSyncExternalStore(subscribe, () => detailsByComposer.get(key)?.details ?? null, () => null);
}

function isSelected(current: ThreadAgentSummary | undefined, profile: Profile) {
  return current?.id === profile.value.id && (current.kind ?? "team") === profile.kind;
}

function useThreadSelection({ projectId, threadId }: ThreadScope) {
  const rpc = useRpc<typeof agentTeamRpc>();
  const input = { projectId, threadId };
  const query = useRpcQuery({ contract: agentTeamRpc, method: "agent_thread_selection", input });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function update(write: () => Promise<unknown>, done?: () => void) {
    setSaving(true);
    setError(undefined);
    try {
      await write();
      await query.refetch();
      done?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  function setActive(active: boolean) {
    return update(() => rpc.call("agent_thread_set_active", { ...input, active }));
  }

  function select(profile: Profile | null, done?: () => void) {
    const current = query.data;
    if (profile && isSelected(current?.profile, profile)) {
      if (current?.active) { done?.(); return; }
      return update(() => rpc.call("agent_thread_set_active", { ...input, active: true }), done);
    }
    const selection = profile?.kind === "orchestrator"
      ? { ...input, orchestratorId: profile.value.id }
      : { ...input, teamId: profile?.value.id ?? null };
    return update(() => rpc.call("agent_thread_set", selection), done);
  }

  return { ...query, saving, writeError: error, setActive, select };
}

export function ThreadOrchestratorButton() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <ProfileButton scope={composer.scope} open={() => {
    if (!composer.experimental_closePopup()) composer.experimental_openPopup(orchestratorPopupId);
  }} />;
}

function ProfileButton({ scope, open }: { scope: ThreadScope; open: () => void }) {
  const { projectId, threadId } = scope;
  const { data } = useRpcQuery({ contract: agentTeamRpc, method: "agent_thread_selection", input: { projectId, threadId } });
  const title = data?.profile ? `Orchestrator: ${data.profile.name}${data.active ? "" : " (inactive)"}` : "Orchestrator";
  return (
    <Button type="button" size="icon" variant={data?.active ? "secondary" : "ghost"}
      className={data?.active ? "size-8 bg-primary/10 text-primary" : "size-8 text-muted-foreground"}
      aria-label={title} aria-haspopup="dialog" title={title} onClick={open}>
      <Icon name={orchestratorIcon} aria-hidden="true" />
    </Button>
  );
}

function Toggle({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}
      className="inline-flex shrink-0 items-center gap-2 rounded-sm text-xs text-muted-foreground focus-visible:outline-ring disabled:opacity-50">
      {label}
      <span aria-hidden="true" className={`relative h-3.5 w-6 rounded-full transition-colors ${checked ? "bg-primary" : "bg-muted-foreground/35"}`}>
        <span className={`absolute top-0.5 size-2.5 rounded-full bg-background transition-transform ${checked ? "translate-x-[12px]" : "translate-x-0.5"}`} />
      </span>
    </button>
  );
}

export function OrchestratorProfileMenu() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <ProfileMenu scope={composer.scope}
    more={(details) => {
      composer.experimental_closePopup();
      showDetails(composer.key, details);
    }} />;
}

const tabs = [{ kind: "orchestrator", label: "Orchestrators" }, { kind: "team", label: "Teams" }] as const;

function ProfileMenu({ scope, more }: { scope: ThreadScope; more: (details: ProfileDetails) => void }) {
  const menuId = useId();
  const selection = useThreadSelection(scope);
  const teamCatalog = useAgentTeams(scope.projectId);
  const coordinatorCatalog = useMainOrchestrators(scope.projectId);
  const [tabPreference, setTab] = useState<Profile["kind"]>();
  const tab = tabPreference ?? (selection.data?.profile && !selection.data.profile.kind ? "team" : "orchestrator");
  const [showGlobal, setShowGlobal] = useState(true);
  const teams = teamCatalog.teams ?? [];
  const coordinators = coordinatorCatalog.orchestrators ?? [];
  const profiles: Profile[] = tab === "orchestrator"
    ? coordinators.map((value) => ({ kind: "orchestrator", value }))
    : teams.map((value) => ({ kind: "team", value }));
  const visible = profiles.filter(({ value }) => showGlobal || value.scope !== "global");
  const busy = selection.saving || selection.data === undefined;
  const catalogError = teamCatalog.error || coordinatorCatalog.error;
  const loading = !teamCatalog.teams || !coordinatorCatalog.orchestrators;
  const selectionError = selection.writeError || (selection.error ? errorMessage(selection.error) : undefined);

  return (
    <div className="w-[min(23rem,calc(100vw-1.5rem))] max-w-full overflow-hidden rounded-md bg-popover text-popover-foreground">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border px-2.5 py-2">
        <div role="tablist" aria-label="Profile type" className="flex gap-1">
          {tabs.map(({ kind, label }) => (
            <Button key={kind} id={menuId + kind} type="button" role="tab" size="sm" variant={tab === kind ? "secondary" : "ghost"}
              aria-selected={tab === kind} aria-controls={menuId + "-profiles"} tabIndex={tab === kind ? 0 : -1}
              onClick={() => setTab(kind)} onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                const next = kind === "team" ? "orchestrator" : "team";
                setTab(next);
                event.currentTarget.ownerDocument.getElementById(menuId + next)?.focus();
              }}>{label}</Button>
          ))}
        </div>
        <Toggle label="Global profiles" checked={showGlobal} onChange={setShowGlobal} />
      </div>
      <div role="tabpanel" id={menuId + "-profiles"} aria-labelledby={menuId + tab}
        className="max-h-[min(16rem,40dvh)] space-y-1 overflow-y-auto overscroll-contain p-1.5" aria-busy={selection.saving}>
        {catalogError ? <div className="p-2 text-xs text-destructive" role="alert">
          {catalogError}<Button type="button" variant="ghost" size="sm" onClick={() => { teamCatalog.reload(); coordinatorCatalog.reload(); }}>Retry</Button>
        </div> : loading ? <p className="px-2 py-1 text-xs text-muted-foreground" role="status">Loading profiles…</p> : null}
        {visible.map((profile) => {
          const name = profileLabel(profile.value);
          const checked = isSelected(selection.data?.profile, profile);
          const unavailable = profile.kind === "orchestrator" && !hasAvailableTeam(profile.value, teams);
          return (
            <div key={profile.value.id} className={`flex min-w-0 items-center gap-1 rounded-md pr-1 ${checked ? "bg-state-active" : "hover:bg-state-hover"}`}>
              <Button type="button" variant="ghost" size="sm" aria-label={name} aria-pressed={checked}
                aria-disabled={busy || unavailable} title={unavailable ? "No available teams" : name}
                className="h-auto min-h-9 min-w-0 flex-1 justify-start whitespace-normal px-2 py-1.5 text-left aria-disabled:opacity-60"
                onClick={() => { if (!busy && !unavailable) void selection.select(profile); }}>
                <span className="min-w-0 flex-1 break-words">
                  {profile.value.name}
                  {profile.value.scope === "global" ? <span className="ml-1.5 text-[10px] text-muted-foreground">Global</span> : null}
                </span>
                {checked ? <Icon name="Check" className="size-4 text-primary" aria-hidden="true" /> : null}
              </Button>
              <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0 text-muted-foreground"
                aria-label={`Details for ${name}`} title={`Details for ${name}`} disabled={selection.saving}
                onClick={() => more({ profile, teams, coordinators })}><Icon name="Info" aria-hidden="true" /></Button>
            </div>
          );
        })}
        {!catalogError && !loading && visible.length === 0 ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">No {tab === "team" ? "teams" : "orchestrators"} to show.</p>
        ) : null}
      </div>
      <footer className="flex min-h-10 flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-1.5">
        {selectionError ? <p className="w-full break-words text-xs text-destructive" role="alert">{selectionError}</p> : null}
        <Toggle label="Active" checked={selection.data?.active ?? false} disabled={!selection.data?.profile || busy}
          onChange={(active) => void selection.setActive(active)} />
        {selection.data?.profile ? <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-muted-foreground"
          disabled={busy} onClick={() => void selection.select(null)}>Clear selection</Button> : null}
      </footer>
    </div>
  );
}

export function OrchestratorDetailsDialog() {
  const composer = useComposer();
  const details = useDetails(composer.key);
  if (composer.scope.kind !== "thread") return null;
  return (
    <Dialog open={details !== null} onOpenChange={(open) => { if (!open) showDetails(composer.key, null); }}>
      <DialogContent hideCloseButton className="flex h-[min(36rem,82dvh)] w-full max-w-[min(48rem,calc(100%-1rem))] flex-col gap-0 overflow-hidden p-0"
        onAfterCloseAutoFocus={() => composer.focus()}>
        {details ? <DetailsContent key={details.profile.value.id} scope={composer.scope} details={details}
          close={() => showDetails(composer.key, null)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function DetailsContent({ scope, details, close }: { scope: ThreadScope; details: ProfileDetails; close: () => void }) {
  const navigate = useBbNavigate();
  const selection = useThreadSelection(scope);
  const { teams, coordinators } = details;
  const [profile, setProfile] = useState(details.profile);
  const selected = isSelected(selection.data?.profile, profile);
  const unavailable = profile.kind === "orchestrator" && !hasAvailableTeam(profile.value, teams);
  const { projectId, threadId } = scope;
  const { data: chat } = useRpcQuery({ contract: agentTeamRpc, method: "agent_team_chat", input: { projectId, threadId }, enabled: selected });
  const [showChat, setShowChat] = useState(false);

  return (
    <>
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-4 py-2">
        <Icon name={orchestratorIcon} className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <DialogTitle className="min-w-0 flex-1 break-words text-base">Orchestrator</DialogTitle>
        <DialogDescription className="sr-only">Review the roles and instructions in this profile.</DialogDescription>
        <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0" aria-label="Manage profiles" title="Manage profiles"
          onClick={() => { close(); navigate.toPluginPanel("orchestrator", { subPath: `project/${projectId}` }); }}>
          <Icon name="Settings" aria-hidden="true" />
        </Button>
        <DialogClose asChild>
          <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0" aria-label="Close Orchestrator" title="Close Orchestrator">
            <Icon name="X" aria-hidden="true" />
          </Button>
        </DialogClose>
      </header>
      {chat ? <div className="flex shrink-0 gap-1 border-b border-border px-4 py-2">
        <Button type="button" size="sm" variant={showChat ? "ghost" : "secondary"} aria-pressed={!showChat} onClick={() => setShowChat(false)}>Profile</Button>
        <Button type="button" size="sm" variant={showChat ? "secondary" : "ghost"} aria-pressed={showChat} onClick={() => setShowChat(true)}>Team chat</Button>
      </div> : null}
      {showChat && chat ? (
        <TeamChat projectId={projectId} threadId={threadId} name={chat.name}
          leadId={chat.threadId} messages={chat.messages} nextBefore={chat.nextBefore} />
      ) : <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] grid-rows-[minmax(0,1fr)] gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:gap-4 sm:p-4">
        <nav aria-label="Profiles" className="min-w-0 space-y-3 overflow-y-auto rounded-lg border border-border p-1.5">
          {tabs.map(({ kind, label }) => {
            const options: Profile[] = kind === "orchestrator"
              ? coordinators.map((value) => ({ kind, value }))
              : teams.map((value) => ({ kind, value }));
            if (!options.length) return null;
            return <div key={kind} className="space-y-1">
              <h3 className="px-2 pt-1 text-xs font-medium text-muted-foreground">{label}</h3>
              {options.map((option) => {
                const focused = profile.kind === option.kind && profile.value.id === option.value.id;
                return <Button key={option.value.id} type="button" size="sm" variant={focused ? "secondary" : "ghost"}
                  aria-pressed={focused} disabled={selection.saving}
                  className="h-auto min-h-8 w-full justify-start whitespace-normal text-left"
                  onClick={() => { setProfile(option); setShowChat(false); }}>
                  <span className="min-w-0 flex-1 break-words">{profileLabel(option.value)}</span>
                  {isSelected(selection.data?.profile, option) ? <Icon name="Check" className="size-4 text-primary" aria-label="Selected" /> : null}
                </Button>;
              })}
            </div>;
          })}
        </nav>
        <section className="min-w-0 space-y-3 overflow-y-auto rounded-lg border border-border bg-card p-2 sm:p-3" aria-label="Profile details">
          <h3 className="break-words text-sm font-semibold">{profileLabel(profile.value)}</h3>
          {profile.kind === "orchestrator" ? <OrchestratorComposition orchestrator={profile.value} teams={teams} />
            : <TeamComposition team={profile.value} />}
        </section>
      </div>}
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-2">
        {selection.writeError || selection.error ? <p className="mr-auto break-words text-xs text-destructive" role="alert">
          {selection.writeError || errorMessage(selection.error)}
        </p> : null}
        {unavailable ? <p className="mr-auto text-xs text-muted-foreground">No available teams.</p> : null}
        <Button type="button" size="sm" disabled={selection.saving || !selection.data || (unavailable && !selected)}
          onClick={() => void selection.select(profile, close)}>{selection.saving ? "Selecting…" : "Select profile"}</Button>
      </footer>
    </>
  );
}
