import { useCallback, useSyncExternalStore, type ComponentType } from "react";

export type WorkspaceScope = "space" | "environment" | "project";

export interface WorkspaceTabContext {
  scopeKind: WorkspaceScope;
  scopeId: string;
  scopeName: string;
  projectId: string | null;
  backingProjectId: string | null;
  spaceId: string | null;
  environmentId: string | null;
}

export interface WorkspaceTabContribution {
  id: string;
  title: string;
  icon?: string;
  description?: string;
  scopes?: readonly WorkspaceScope[];
  component: ComponentType<WorkspaceTabContext>;
}

export interface WorkspaceExtensionRegistration {
  pluginId: string;
  name?: string;
  description?: string;
  tabs?: readonly WorkspaceTabContribution[];
}

export interface WorkspacePluginActivationTarget {
  spaceId?: string | null;
  projectId?: string | null;
}

interface PendingExtensionEntry {
  kind: "extension";
  registration: WorkspaceExtensionRegistration;
  disposed: boolean;
  dispose?: () => void;
}

interface PendingListenerEntry {
  listener: () => void;
  disposed: boolean;
  dispose?: () => void;
}

interface PendingRegistryBuffer {
  version: 1;
  pending: PendingExtensionEntry[];
  pendingListeners?: PendingListenerEntry[];
}

interface ActiveWorkspaceRegistry {
  version: 1;
  registerExtension: (registration: WorkspaceExtensionRegistration) => () => void;
  subscribe?: (listener: () => void) => () => void;
  isPluginEnabled?: (pluginId: string, target?: WorkspacePluginActivationTarget) => boolean;
}

export const WORKSPACE_EXTENSIONS_SYMBOL = Symbol.for("bb.project-workspace.extensions.v1");

export function registerProjectWorkspaceExtension(registration: WorkspaceExtensionRegistration): () => void {
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[WORKSPACE_EXTENSIONS_SYMBOL] as Partial<ActiveWorkspaceRegistry & PendingRegistryBuffer> | undefined;

  if (existing?.version === 1 && typeof existing.registerExtension === "function") {
    return existing.registerExtension(registration);
  }

  // Project Workspace hasn't loaded yet — queue the registration so it hydrates on load.
  const buffer: PendingRegistryBuffer = existing?.version === 1 && Array.isArray(existing.pending)
    ? (existing as PendingRegistryBuffer)
    : (host[WORKSPACE_EXTENSIONS_SYMBOL] = { version: 1 as const, pending: [] as PendingExtensionEntry[] });

  const entry: PendingExtensionEntry = {
    kind: "extension",
    registration,
    disposed: false,
  };
  buffer.pending.push(entry);

  return () => {
    entry.disposed = true;
    entry.dispose?.();
    const index = buffer.pending.indexOf(entry);
    if (index !== -1) buffer.pending.splice(index, 1);
  };
}

export function isProjectWorkspacePluginEnabled(
  pluginId: string,
  target?: WorkspacePluginActivationTarget,
): boolean {
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[WORKSPACE_EXTENSIONS_SYMBOL] as Partial<ActiveWorkspaceRegistry> | undefined;
  if (existing?.version === 1 && typeof existing.isPluginEnabled === "function") {
    return existing.isPluginEnabled(pluginId, target);
  }
  return false;
}

export function subscribeProjectWorkspacePluginState(listener: () => void): () => void {
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[WORKSPACE_EXTENSIONS_SYMBOL] as Partial<ActiveWorkspaceRegistry & PendingRegistryBuffer> | undefined;

  if (existing?.version === 1 && typeof existing.subscribe === "function") {
    return existing.subscribe(listener);
  }

  const buffer: PendingRegistryBuffer = existing?.version === 1 && Array.isArray(existing.pending)
    ? (existing as PendingRegistryBuffer)
    : (host[WORKSPACE_EXTENSIONS_SYMBOL] = { version: 1 as const, pending: [] as PendingExtensionEntry[] });
  if (!Array.isArray(buffer.pendingListeners)) {
    buffer.pendingListeners = [];
  }

  const entry: PendingListenerEntry = { listener, disposed: false };
  buffer.pendingListeners.push(entry);

  return () => {
    entry.disposed = true;
    entry.dispose?.();
    if (Array.isArray(buffer.pendingListeners)) {
      const index = buffer.pendingListeners.indexOf(entry);
      if (index !== -1) buffer.pendingListeners.splice(index, 1);
    }
  };
}

export function useProjectWorkspacePluginEnabled(
  pluginId: string,
  target?: WorkspacePluginActivationTarget,
): boolean {
  const spaceId = target?.spaceId ?? null;
  const projectId = target?.projectId ?? null;
  const getSnapshot = useCallback(
    () => isProjectWorkspacePluginEnabled(pluginId, { spaceId, projectId }),
    [pluginId, spaceId, projectId],
  );
  return useSyncExternalStore(subscribeProjectWorkspacePluginState, getSnapshot, () => false);
}
