import { useCallback, useEffect, useState } from "react";
import { agentTeamRpc } from "@/lib/orchestrator-contract";
import { useOrchestratorRpc } from "./orchestrator-rpc";

type Rpc = ReturnType<typeof useOrchestratorRpc<typeof agentTeamRpc>>;
const listWorkers = (rpc: Rpc, input: { projectId?: string }) => rpc.call("agent_workers_list", input);
const listOrchestrators = (rpc: Rpc, input: { projectId?: string }) => rpc.call("agent_flat_orchestrators_list", input);

function useCatalog<T>(load: (rpc: Rpc, input: { projectId?: string }) => Promise<T>, projectId?: string) {
  const rpc = useOrchestratorRpc(agentTeamRpc);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ projectId?: string; data?: T; error?: unknown }>();
  useEffect(() => {
    let current = true;
    load(rpc, projectId ? { projectId } : {}).then(
      (data) => { if (current) setResult({ projectId, data }); },
      (error: unknown) => { if (current) setResult({ projectId, error }); },
    );
    return () => { current = false; };
  }, [rpc, load, projectId, revision]);
  const refetch = useCallback(() => setRevision((value) => value + 1), []);
  return { ...(result?.projectId === projectId ? result : {}), refetch };
}

export function useWorkerProfiles(projectId?: string) {
  return useCatalog(listWorkers, projectId);
}

export function useFlatProfiles(projectId?: string) {
  return useCatalog(listOrchestrators, projectId);
}
