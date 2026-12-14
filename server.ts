import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { registerAgentTeams } from "./lib/agent-teams";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  await registerAgentTeams(bb);
}
