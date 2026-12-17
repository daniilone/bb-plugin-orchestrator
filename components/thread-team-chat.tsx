import {
  experimental_useAppPanel as useAppPanel,
  experimental_usePanelTabs as usePanelTabs,
  experimental_usePluginId as usePluginId,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useThread as useThread,
  type ExperimentalThreadHeaderRowProps,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import { agentTeamRpc } from "@/lib/agent-team-contract";
import { TeamChat } from "./team-chat";
import { orchestratorIcon } from "./thread-orchestrator";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";
import { errorMessage } from "./utils";

export const teamChatTabId = "team-chat";
export const teamChatTabReference = {
  id: teamChatTabId,
  context: { kind: "thread" as const },
  availability: "fixed" as const,
};

function useThreadTeamChat(threadId: string, projectId?: string) {
  const threadState = useThread(threadId);
  const resolvedProjectId = projectId ?? (threadState.status === "ready" ? threadState.thread.projectId : undefined);
  const query = useRpcQuery({
    contract: agentTeamRpc,
    method: "agent_team_chat",
    input: { projectId: resolvedProjectId ?? "", threadId },
    enabled: !!resolvedProjectId,
  });
  return { projectId: resolvedProjectId, threadStatus: threadState.status, ...query };
}

export function useTeamChatVisible({ threadId }: ExperimentalThreadTabProps) {
  const { data } = useThreadTeamChat(threadId);
  return data != null;
}

export function ThreadTeamChatTab({ threadId }: ExperimentalThreadTabProps) {
  const { projectId, threadStatus, data, error, refetch } = useThreadTeamChat(threadId);

  if (error) {
    return (
      <div className="flex h-full flex-col items-start gap-2 p-4 text-sm text-destructive" role="alert">
        <p>{errorMessage(error)}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>Retry</Button>
      </div>
    );
  }
  if (!projectId) {
    if (threadStatus === "error" || threadStatus === "notFound") {
      return <p className="p-4 text-sm text-muted-foreground">Team chat is not available for this thread.</p>;
    }
    return <p className="p-4 text-sm text-muted-foreground" role="status">Loading team chat…</p>;
  }
  if (data === undefined) {
    return <p className="p-4 text-sm text-muted-foreground" role="status">Loading team chat…</p>;
  }
  if (data === null) {
    return <p className="p-4 text-sm text-muted-foreground">Team chat is not available for this thread.</p>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <TeamChat
        projectId={projectId}
        threadId={threadId}
        name={data.name}
        leadId={data.threadId}
        messages={data.messages}
        nextBefore={data.nextBefore}
      />
    </div>
  );
}

export function ThreadTeamChatBar({ threadId, projectId }: ExperimentalThreadHeaderRowProps) {
  const { data } = useThreadTeamChat(threadId, projectId);
  const panel = useAppPanel();
  const panelTabs = usePanelTabs();
  const pluginId = usePluginId();

  if (!data) return null;

  const activeTab = panelTabs.open && panelTabs.selectedKey
    ? panelTabs.tabs.find((tab) => tab.key === panelTabs.selectedKey)
    : undefined;
  const isOpen = activeTab?.detail.kind === "plugin"
    && activeTab.detail.pluginId === pluginId
    && activeTab.detail.tab.id === teamChatTabId;
  const count = data.messages.length > 0
    ? (data.nextBefore !== null ? `${data.messages.length}+` : String(data.messages.length))
    : null;

  return (
    <div className="flex items-center justify-between gap-2 border-b border-border bg-card/50 px-3 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <Icon name={orchestratorIcon} className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate font-medium text-foreground">{data.name}</span>
      </div>
      <Button
        type="button"
        size="sm"
        variant={isOpen ? "secondary" : "outline"}
        aria-pressed={isOpen}
        className={isOpen ? "h-7 gap-1.5 border border-primary/30 bg-primary/10 px-2.5 text-xs text-primary" : "h-7 gap-1.5 px-2.5 text-xs"}
        onClick={() => panel.toggleTab({ tab: teamChatTabReference })}
      >
        <Icon name="MessageSquare" className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Team chat</span>
        {count ? (
          <span className="rounded-full bg-muted px-1.5 py-0.2 text-[10px] font-medium text-muted-foreground">
            {count}
          </span>
        ) : null}
      </Button>
    </div>
  );
}
