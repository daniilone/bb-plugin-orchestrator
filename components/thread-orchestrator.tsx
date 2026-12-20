import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  experimental_useRpcQuery as useRpcQuery,
  experimental_usePluginId as usePluginId,
  useBbNavigate,
  useComposer,
  useRpc,
  type ComposerDraftSnapshot,
  type ComposerMention,
  type ComposerSelection,
  type PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { agentTeamRpc, requiredProfileModelMessage, type AgentTeam, type MainOrchestrator, type ThreadAgentSummary } from "@/lib/agent-team-contract";
import { draftProfileItem, draftProfileProvider, readDraftProfileItem } from "@/lib/agent-thread-launch";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { useProjectWorkspacePluginEnabled } from "@/lib/project-workspace-extension";
import { hasAvailableTeam, OrchestratorComposition, profileLabel, TeamComposition, useAgentTeams, useMainOrchestrators } from "./thread-team";
import { Button } from "./ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Icon } from "./ui/icon";
import { errorMessage } from "./utils";

export const orchestratorIcon = "bbflow-orchestrator/network";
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

function profileSelection(profile: Profile): ComposerSelection {
  const execution = profile.kind === "orchestrator" ? profile.value.execution : profile.value.orchestrator.execution;
  return {
    providerId: execution.providerId,
    model: execution.model,
    reasoningLevel: (execution.reasoningLevel || undefined) as ComposerSelection["reasoningLevel"],
    serviceTier: execution.serviceTier,
  };
}

function useThreadSelection({ projectId, threadId }: ThreadScope) {
  const composer = useComposer();
  const rpc = useRpc<typeof agentTeamRpc>();
  const input = { projectId, threadId };
  const query = useRpcQuery({ contract: agentTeamRpc, method: "agent_thread_selection", input });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function update(write: () => Promise<unknown>, done?: () => void, profile?: Profile) {
    setSaving(true);
    setError(undefined);
    try {
      await write();
      await query.refetch();
      if (profile && query.data?.parentThreadId === null) {
        const { providerId: _provider, ...selection } = profileSelection(profile);
        await composer.setSelection(selection);
      }
      done?.();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  function setActive(active: boolean) {
    if (!active) return select(null);
    return update(() => rpc.call("agent_thread_set_active", { ...input, active: true }));
  }

  function select(profile: Profile | null, done?: () => void) {
    const current = query.data;
    if (profile && isSelected(current?.profile, profile)) {
      if (current?.active) { done?.(); return; }
      return update(() => rpc.call("agent_thread_set_active", { ...input, active: true }), done, profile);
    }
    const selection = profile?.kind === "orchestrator"
      ? { ...input, orchestratorId: profile.value.id }
      : { ...input, teamId: profile?.value.id ?? null };
    return update(() => rpc.call("agent_thread_set", selection), done, profile ?? undefined);
  }

  return { ...query, saving, writeError: error, setActive, select };
}

type Selection = Pick<ReturnType<typeof useThreadSelection>, "saving" | "error" | "writeError" | "setActive" | "select"> & {
  data?: { active: boolean; profile: ThreadAgentSummary };
};
type MenuProps = { projectId: string; selection: Selection; more: (details: ProfileDetails) => void; close: () => void };

function withoutDraftMarker(draft: ComposerDraftSnapshot, marker: ComposerMention | undefined) {
  if (!marker || !draft.mentions.includes(marker)) return draft;
  const length = marker.to - marker.from;
  return {
    text: draft.text.slice(0, marker.from) + draft.text.slice(marker.to),
    mentions: draft.mentions.filter((mention) => mention !== marker).map((mention) =>
      mention.from >= marker.to ? { ...mention, from: mention.from - length, to: mention.to - length } : mention),
  };
}

function DraftButton({ projectId }: { projectId?: string }) {
  const composer = useComposer();
  const pluginId = usePluginId();
  const [details, setDetails] = useState<ProfileDetails | null>(null);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string>();
  const marker = composer.draft.mentions.find((mention) => mention.kind === "plugin" &&
    mention.pluginId === pluginId && mention.provider === draftProfileProvider);
  const item = marker?.kind === "plugin" ? readDraftProfileItem(marker.id) : null;
  const profile = item && item.projectId === projectId ? item.profile : null;

  useEffect(() => {
    if (!marker || profile) return;
    composer.replace((draft) => withoutDraftMarker(draft, marker));
  }, [composer, marker, profile]);

  if (!projectId) return null;

  const selection: Selection = {
    data: { active: !!profile, profile: profile && {
      id: profile.id, name: marker!.label, kind: profile.kind === "team" ? undefined : profile.kind,
    } },
    saving: saving || composer.isSubmitting, error: null, writeError,
    async select(next, done) {
      setWriteError(undefined);
      if (next) {
        setSaving(true);
        try {
          const requested = profileSelection(next);
          const applied = await composer.setSelection(requested);
          if (applied.providerId !== requested.providerId || applied.model !== requested.model) {
            throw new Error(`This composer does not offer ${requested.providerId} / ${requested.model}.`);
          }
        } catch (cause) {
          setWriteError(errorMessage(cause));
          return;
        } finally {
          setSaving(false);
        }
      }
      composer.replace((draft) => {
        const { text, mentions } = withoutDraftMarker(draft, marker);
        if (!next) return { text, mentions };
        const label = next.value.name;
        const mentionText = "@" + label;
        const from = text.length;
        return { text: text + mentionText, mentions: [...mentions, {
          kind: "plugin", pluginId, provider: draftProfileProvider, label,
          id: draftProfileItem(projectId, { kind: next.kind, id: next.value.id }), from, to: from + mentionText.length,
        }] };
      });
      done?.();
    },
    async setActive(active) { if (!active) await selection.select(null); },
  };

  return <>
    <AnchoredProfileMenu projectId={projectId} selection={selection} more={setDetails} />
    <ProfileDialog projectId={projectId} selection={selection} details={details} close={() => setDetails(null)} />
  </>;
}

const PROJECT_WORKSPACE_PATH_RE = /^\/plugins\/bbflow-project-workspace(?:\/|$)/;

function isProjectWorkspaceLocation(win: Window | null | undefined): boolean {
  try {
    return PROJECT_WORKSPACE_PATH_RE.test(win?.location?.pathname ?? "");
  } catch {
    return false;
  }
}

function useIsInsideProjectWorkspace() {
  const probeRef = useRef<HTMLSpanElement>(null);
  const [inWorkspace, setInWorkspace] = useState<boolean | null>(() =>
    typeof window !== "undefined" && isProjectWorkspaceLocation(window) ? true : null,
  );

  useLayoutEffect(() => {
    const element = probeRef.current;
    const matched = Boolean(element?.closest('[data-bb-plugin="bbflow-project-workspace"]'))
      || isProjectWorkspaceLocation(element?.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null));
    setInWorkspace(matched);
  }, []);

  return { inWorkspace, probeRef };
}

export function ThreadOrchestratorButton() {
  const composer = useComposer();
  const pluginId = usePluginId();
  const { inWorkspace, probeRef } = useIsInsideProjectWorkspace();
  const projectId = composer.scope.kind === "new-thread" || composer.scope.kind === "thread"
    ? composer.scope.projectId ?? undefined
    : undefined;
  const enabledInWorkspace = useProjectWorkspacePluginEnabled(pluginId, { projectId });

  if (inWorkspace === null) return <span ref={probeRef} hidden />;
  if (!inWorkspace || !enabledInWorkspace) return null;

  if (composer.scope.kind === "new-thread") {
    return <DraftButton key={composer.key + ":" + projectId} projectId={projectId} />;
  }
  if (composer.scope.kind !== "thread") return null;
  return <ThreadButton key={composer.key} scope={composer.scope} composerKey={composer.key} />;
}

function ThreadButton({ scope, composerKey }: { scope: ThreadScope; composerKey: string }) {
  const selection = useThreadSelection(scope);
  return <AnchoredProfileMenu projectId={scope.projectId} selection={selection} more={(details) => showDetails(composerKey, details)} />;
}

function AnchoredProfileMenu({ projectId, selection, more }: Omit<MenuProps, "close">) {
  const { data } = selection;
  const [open, setOpen] = useState(false);
  const openingDetails = useRef(false);
  const portalScope = usePortalScopeProps();
  const title = data?.profile ? `Orchestrator: ${data.profile.name}${data.active ? "" : " (inactive)"}` : "Orchestrator";

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button type="button" size="icon" variant={data?.active ? "secondary" : "ghost"}
          className={data?.active ? "size-8 bg-primary/10 text-primary" : "size-8 text-muted-foreground"}
          aria-label={title} title={title}>
          <Icon name={orchestratorIcon} aria-hidden="true" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content {...portalScope} aria-label="Orchestrator profiles" side="top" align="end"
          sideOffset={6} collisionPadding={8}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            if (openingDetails.current) event.preventDefault();
            openingDetails.current = false;
          }}
          className="z-50 max-h-[var(--radix-popover-content-available-height)] max-w-[var(--radix-popover-content-available-width)] overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-md">
          <ProfileMenu projectId={projectId} selection={selection} close={() => setOpen(false)} more={(details) => {
            openingDetails.current = true;
            setOpen(false);
            more(details);
          }} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Toggle({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}
      className="inline-flex shrink-0 items-center gap-2 rounded-sm text-xs text-muted-foreground focus-visible:outline-ring disabled:opacity-50">
      {label}
      <span aria-hidden="true" className={`inline-flex h-3.5 w-6 shrink-0 items-center rounded-full px-0.5 transition-colors ${checked ? "justify-end bg-primary" : "justify-start bg-muted-foreground/35"}`}>
        <span className="size-2.5 shrink-0 rounded-full bg-background" />
      </span>
    </button>
  );
}

export function OrchestratorProfileMenu() {
  const composer = useComposer();
  if (composer.scope.kind !== "thread") return null;
  return <ThreadPopup scope={composer.scope}
    more={(details) => {
      composer.experimental_closePopup();
      showDetails(composer.key, details);
    }} />;
}

const tabs = [{ kind: "team", label: "Teams" }, { kind: "orchestrator", label: "Orchestrators" }] as const;

function ThreadPopup({ scope, more }: { scope: ThreadScope; more: MenuProps["more"] }) {
  const selection = useThreadSelection(scope);
  const composer = useComposer();
  return <ProfileMenu projectId={scope.projectId} selection={selection} more={more} close={() => composer.experimental_closePopup()} />;
}

function ProfileMenu({ projectId, selection, more, close }: MenuProps) {
  const menuId = useId();
  const teamCatalog = useAgentTeams(projectId);
  const coordinatorCatalog = useMainOrchestrators(projectId);
  const [tabPreference, setTab] = useState<Profile["kind"]>();
  const tab = tabPreference ?? selection.data?.profile?.kind ?? "team";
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
    <div className="w-max max-w-full overflow-hidden rounded-md bg-popover text-popover-foreground">
      <div className="flex items-start gap-1 border-b border-border px-2.5 py-2">
        <div role="tablist" aria-label="Profile type" className="flex flex-1 flex-wrap gap-1">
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
        <ProfileSettingsButton close={close} />
      </div>
      <div role="tabpanel" id={menuId + "-profiles"} aria-labelledby={menuId + tab}
        className="max-h-[min(16rem,40dvh)] space-y-1 overflow-y-auto overscroll-contain p-1.5 [contain:inline-size]" aria-busy={selection.saving}>
        {catalogError ? <div className="p-2 text-xs text-destructive" role="alert">
          {catalogError}<Button type="button" variant="ghost" size="sm" onClick={() => { teamCatalog.reload(); coordinatorCatalog.reload(); }}>Retry</Button>
        </div> : loading ? <p className="px-2 py-1 text-xs text-muted-foreground" role="status">Loading profiles…</p> : null}
        {visible.map((profile) => {
          const name = profileLabel(profile.value);
          const checked = isSelected(selection.data?.profile, profile);
          const canClear = checked && selection.data?.active;
          const unavailable = !canClear && profile.kind === "orchestrator" && !hasAvailableTeam(profile.value, teams);
          return (
            <div key={profile.value.id} className={`flex min-w-0 items-center gap-1 rounded-md pr-1 ${checked ? "bg-state-active" : "hover:bg-state-hover"}`}>
              <Button type="button" variant="ghost" size="sm" aria-label={name} aria-pressed={checked}
                aria-disabled={busy || unavailable} title={unavailable ? "No available teams" : name}
                className="h-auto min-h-9 min-w-0 flex-1 justify-start whitespace-normal px-2 py-1.5 text-left aria-disabled:opacity-60"
                onClick={() => { if (!busy && !unavailable) void selection.select(canClear ? null : profile); }}>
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
      <footer className="border-t border-border px-3 py-1.5">
        {selectionError ? <p className="mb-1.5 break-words text-xs text-destructive [contain:inline-size]" role="alert">{selectionError}</p> : null}
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <Toggle label="Show global profiles" checked={showGlobal} onChange={setShowGlobal} />
          <div className="flex items-center gap-3">
            <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
            <Toggle label="Active" checked={selection.data?.active ?? false} disabled={!selection.data?.profile || busy}
              onChange={(active) => void selection.setActive(active)} />
          </div>
        </div>
      </footer>
    </div>
  );
}

function ProfileSettingsButton({ close }: { close: () => void }) {
  const navigate = useBbNavigate();

  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className="size-8 shrink-0"
      aria-label="Manage profiles"
      title="Manage profiles"
      onClick={() => {
        close();
        navigate.experimental_toSettings();
      }}
    >
      <Icon name="Settings" aria-hidden="true" />
    </Button>
  );
}

export function OrchestratorDetailsDialog() {
  const composer = useComposer();
  const pluginId = usePluginId();
  const details = useDetails(composer.key);
  const projectId = composer.scope.kind === "thread" ? composer.scope.projectId : undefined;
  const enabledInWorkspace = useProjectWorkspacePluginEnabled(pluginId, { projectId });
  if (composer.scope.kind !== "thread") return null;
  if (!enabledInWorkspace) return null;
  return <>
    <RequiredModelWarning scope={composer.scope} />
    {details ? <ThreadDialog scope={composer.scope} details={details} close={() => showDetails(composer.key, null)} /> : null}
  </>;
}

function RequiredModelWarning({ scope: { projectId, threadId } }: { scope: ThreadScope }) {
  const { selection } = useComposer();
  const { data } = useRpcQuery({ contract: agentTeamRpc, method: "agent_thread_selection", input: { projectId, threadId } });
  const required = data?.requiredModel;
  if (!required || (selection?.providerId === required.providerId && selection?.model === required.model)) return null;
  return <p role="alert" className="break-words px-3 py-2 text-sm text-destructive">
    {requiredProfileModelMessage(required)}
  </p>;
}

type DialogProps = { details: ProfileDetails | null; close: () => void };
function ThreadDialog({ scope, ...props }: DialogProps & { scope: ThreadScope }) {
  const selection = useThreadSelection(scope);
  return <ProfileDialog {...props} projectId={scope.projectId} selection={selection} />;
}

type ProfileDialogProps = DialogProps & { projectId: string; selection: Selection };
function ProfileDialog({ details, close, ...props }: ProfileDialogProps) {
  const composer = useComposer();
  return (
    <Dialog open={details !== null} onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent hideCloseButton className="flex h-[min(36rem,82dvh)] w-full max-w-[min(48rem,calc(100%-1rem))] flex-col gap-0 overflow-hidden p-0"
        onAfterCloseAutoFocus={() => composer.focus()}>
        {details ? <DetailsContent key={details.profile.value.id} {...props} details={details} close={close} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function DetailsContent({ projectId, selection, details, close }: ProfileDialogProps & { details: ProfileDetails }) {
  const { teams, coordinators } = details;
  const [profile, setProfile] = useState(details.profile);
  const selected = isSelected(selection.data?.profile, profile);
  const unavailable = profile.kind === "orchestrator" && !hasAvailableTeam(profile.value, teams);

  return (
    <>
      <header className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-4 py-2">
        <Icon name={orchestratorIcon} className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <DialogTitle className="min-w-0 flex-1 break-words text-base">Orchestrator</DialogTitle>
        <DialogDescription className="sr-only">Review the roles and instructions in this profile.</DialogDescription>
        <ProfileSettingsButton close={close} />
        <DialogClose asChild>
          <Button type="button" size="icon" variant="ghost" className="size-8 shrink-0" aria-label="Close Orchestrator" title="Close Orchestrator">
            <Icon name="X" aria-hidden="true" />
          </Button>
        </DialogClose>
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,2fr)_minmax(0,3fr)] grid-rows-[minmax(0,1fr)] gap-2 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:gap-4 sm:p-4">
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
                  onClick={() => setProfile(option)}>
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
      </div>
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
