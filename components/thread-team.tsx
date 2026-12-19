import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { agentTeamRpc, type AgentRole, type AgentTeam, type MainOrchestrator } from "@/lib/agent-team-contract";
import { useOrchestratorRpc } from "./orchestrator-rpc";
import { errorMessage } from "./utils";

const orchestratorPrefix = "orchestrator:";

export function hasAvailableTeam(profile: MainOrchestrator, teams: readonly AgentTeam[]) {
  return teams.some(({ id, scope }) => profile.teamIds.includes(id) && (profile.scope !== "global" || scope === "global"));
}

export function profileLabel({ name, scope }: { name: string; scope?: "global" }) {
  return scope === "global" ? `${name} (Global)` : name;
}

export function selectedOrchestratorId(value: string) {
  return value.startsWith(orchestratorPrefix) ? value.slice(orchestratorPrefix.length) : null;
}

export function profileOptions(teams: readonly AgentTeam[], orchestrators: readonly MainOrchestrator[]) {
  return [
    { label: "Coordinators", options: orchestrators.map((profile) => ({
      id: orchestratorPrefix + profile.id, name: profileLabel(profile), disabled: !hasAvailableTeam(profile, teams),
    })) },
    { label: "Teams", options: teams.map((profile) => ({ id: profile.id, name: profileLabel(profile), disabled: false })) },
  ];
}

export function useAgentTeams(projectId?: string) {
  const rpc = useOrchestratorRpc(agentTeamRpc);
  const [teams, setTeams] = useState<AgentTeam[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    setError(null);
    void rpc.call("agent_teams_list", projectId ? { projectId } : {}).then((result) => {
      if (current) setTeams(result);
    }).catch((cause) => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [rpc, projectId, revision]);

  return { teams, error, reload: () => setRevision((value) => value + 1) };
}

export function useMainOrchestrators(projectId?: string) {
  const rpc = useOrchestratorRpc(agentTeamRpc);
  const [orchestrators, setOrchestrators] = useState<MainOrchestrator[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setError(null);
    void rpc.call("agent_orchestrators_list", projectId ? { projectId } : {}).then((result) => {
      if (current) setOrchestrators(result);
    }).catch((cause) => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [rpc, projectId, revision]);
  return { orchestrators, error, reload: () => setRevision((value) => value + 1) };
}

export function NewThreadProfilePicker({ teams, orchestrators, value, onChange }: {
  teams: readonly AgentTeam[];
  orchestrators: readonly MainOrchestrator[];
  value: string;
  onChange: (id: string) => void;
}) {
  const name = useId();
  const orchestratorId = selectedOrchestratorId(value);
  const team = teams.find(({ id }) => id === value);
  const orchestrator = orchestrators.find(({ id }) => id === orchestratorId);
  const groups = profileOptions(teams, orchestrators);

  function option(id: string, label: string, disabled = false) {
    return (
      <label key={id} className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm hover:bg-muted has-[:checked]:border-primary has-[:checked]:bg-muted">
        <input type="radio" name={name} value={id} checked={value === id} disabled={disabled} onChange={() => onChange(id)}
          className="mt-1 shrink-0 accent-primary focus-visible:outline-ring" />
        <span className="min-w-0 break-words">{label}{disabled ? " (No available teams)" : ""}</span>
      </label>
    );
  }

  return (
    <fieldset className="min-w-0 space-y-3 rounded-lg border border-border px-3 pb-3 pt-1">
      <legend className="px-1 text-sm font-medium">Orchestrator</legend>
      <div className="flex flex-wrap gap-2">{option("", "No profile")}</div>
      {groups.filter(({ options }) => options.length > 0).map(({ label, options }) => (
        <div key={label} className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
          <div className="flex flex-wrap gap-2">{options.map(({ id, name, disabled }) => option(id, name, disabled))}</div>
        </div>
      ))}
      {team || orchestrator ? (
        <div className="min-w-0 space-y-3">
          {team ? <TeamComposition team={team} /> : null}
          {orchestrator ? <OrchestratorComposition orchestrator={orchestrator} teams={teams} /> : null}
        </div>
      ) : value ? <p className="text-sm text-muted-foreground">This profile is unavailable.</p> : null}
    </fieldset>
  );
}

export function OrchestratorComposition({ orchestrator, teams }: { orchestrator: MainOrchestrator; teams: readonly AgentTeam[] }) {
  return (
    <>
      <RoleDetails role={orchestrator} label="Team coordinator" />
      <h3 className="text-sm font-semibold">Teams</h3>
      {orchestrator.teamIds.map((teamId) => {
        const linkedTeam = teams.find(({ id, scope }) => id === teamId && (orchestrator.scope !== "global" || scope === "global"));
        return linkedTeam
          ? <TeamComposition key={teamId} team={linkedTeam} />
          : <p key={teamId} className="text-sm text-muted-foreground">Team unavailable.</p>;
      })}
    </>
  );
}

export function TeamComposition({ team }: { team: AgentTeam }) {
  return (
    <section className="space-y-2 rounded-md border border-border p-3">
      <h4 className="break-words text-sm font-semibold">{team.name}</h4>
      <RoleDetails role={team.orchestrator} label="Team lead" />
      {team.workers.map((role) => <RoleDetails key={role.id} role={role} label="Worker" />)}
    </section>
  );
}

function RoleDetails({ role, label }: { role: AgentRole; label: string }) {
  return (
    <div className="space-y-1 rounded-md bg-muted/50 p-2 text-sm">
      <div className="break-words"><span className="font-medium">{role.name}</span> <span className="text-xs text-muted-foreground">· {label}</span></div>
      <p className="break-words text-xs text-muted-foreground">Model <span className="font-medium text-foreground">{role.execution.model}</span> · {role.execution.providerId}</p>
      {role.instructions ? (
        <details>
          <summary className="w-fit cursor-pointer rounded-sm text-xs font-medium focus-visible:outline-ring">Instructions for {role.name}</summary>
          <p className="mt-2 whitespace-pre-wrap break-words text-sm">{role.instructions}</p>
        </details>
      ) : <p className="text-xs text-muted-foreground">No instructions</p>}
    </div>
  );
}

