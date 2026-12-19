import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useRpc, useSdk, type JsonValue, type PluginRpcContract } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";

const OrchestratorPluginIdContext = createContext<string | null>(null);

export function OrchestratorPluginProvider({
  pluginId,
  children,
}: {
  pluginId: string;
  children: ReactNode;
}) {
  return (
    <OrchestratorPluginIdContext.Provider value={pluginId}>
      {children}
    </OrchestratorPluginIdContext.Provider>
  );
}

export function useOrchestratorPluginId(): string | null {
  return useContext(OrchestratorPluginIdContext);
}

type ZodRpcContract = PluginRpcContract & Record<string, { input: z.ZodType; output: z.ZodType }>;

export function useOrchestratorRpc<TContract extends ZodRpcContract>(contract: TContract) {
  const rpc = useRpc<TContract>();
  const sdk = useSdk();
  const pluginId = useOrchestratorPluginId();

  return useMemo(() => {
    if (!pluginId) return rpc;
    return {
      call<TMethod extends keyof TContract & string>(
        method: TMethod,
        input: z.input<TContract[TMethod]["input"]>,
      ): Promise<z.output<TContract[TMethod]["output"]>> {
        return sdk.plugins.callRpc({
          pluginId,
          method,
          input: input as JsonValue,
          outputSchema: contract[method].output as z.ZodType<z.output<TContract[TMethod]["output"]>>,
        });
      },
    };
  }, [contract, pluginId, rpc, sdk]);
}
