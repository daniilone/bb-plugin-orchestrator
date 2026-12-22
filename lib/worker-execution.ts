import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { AgentRole } from "./agent-team-contract";

type Execution = AgentRole["execution"];
type Location = { projectId: string; environmentId: string | null };

export async function workerReasoningLevels(
  providers: BbPluginApi["sdk"]["providers"], location: Location, execution: Execution, signal: AbortSignal,
) {
  const target = location.environmentId ? { environmentId: location.environmentId } : { projectId: location.projectId };
  const catalog = await providers.models({
    ...target, providerId: execution.providerId, selectedModel: execution.model, preferCached: true, signal,
  });
  const model = [...catalog.models, ...catalog.selectedOnlyModels].find((item) =>
    (item.routeProviderId ?? execution.providerId) === execution.providerId && item.model === execution.model);
  return model?.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort) ?? [];
}

export async function resolveWorkerExecution(
  providers: BbPluginApi["sdk"]["providers"], location: Location,
  execution: Execution, reasoningLevel: string | undefined, signal: AbortSignal,
) {
  if (reasoningLevel === undefined || reasoningLevel === execution.reasoningLevel) return execution;
  if (!(await workerReasoningLevels(providers, location, execution, signal)).includes(reasoningLevel)) {
    throw new Error("The worker model does not support this reasoning level.");
  }
  return { ...execution, reasoningLevel };
}
