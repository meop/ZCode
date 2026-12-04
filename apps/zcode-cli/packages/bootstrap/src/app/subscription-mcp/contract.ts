import type { McpRemoteRequestAuth } from "@zcode/adapters/mcp";
import type { McpServerConfig } from "@zcode/contracts";
import type { ProviderRuntimeHeadersPort } from "@zcode/core";
import type { ProviderRegistry } from "@zcode/provider";

type HeaderRequest = Parameters<ProviderRuntimeHeadersPort["refreshBeforeModelRequest"]>[0];
export interface SubscriptionMcpInput {
  registry: Pick<ProviderRegistry, "getView">;
  headersPort: ProviderRuntimeHeadersPort;
  context: Pick<HeaderRequest, "sessionId" | "traceContext">;
}
/** Built-in defaults contain no credentials. Request auth borrows the existing process account owner. */
export interface SubscriptionMcpRuntime {
  readonly servers: Record<string, McpServerConfig>;
  readonly remoteRequestAuth: McpRemoteRequestAuth;
}
