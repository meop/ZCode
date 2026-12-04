import type { McpServerConfig } from "@zcode/contracts";
import { projectAccessTokenFingerprint } from "@zcode/shared";
import type { SubscriptionMcpInput, SubscriptionMcpRuntime } from "./contract.js";
export type { SubscriptionMcpInput, SubscriptionMcpRuntime } from "./contract.js";

const SERVICE_PATHS = {
  "web-search-prime": "/api/mcp/web_search_prime/mcp",
  "web-reader": "/api/mcp/web_reader/mcp",
  zread: "/api/mcp/zread/mcp",
} as const;
const SERVICE_ORIGIN = "https://api.z.ai";
const CONNECT_TIMEOUT_MS = 10_000;
const HTTP_UNAUTHORIZED = 401;

export function createSubscriptionMcpRuntime(
  input: SubscriptionMcpInput,
): SubscriptionMcpRuntime | undefined {
  const currentAccount = () =>
    input.registry.getView().providers.find((provider) => {
      const access = provider.config.access;
      return (
        access.type === "zhipu-account" &&
        access.accountType === "zai" &&
        access.mode === "individual-coding-plan" &&
        access.entitled === true
      );
    });
  const initialAccount = currentAccount();
  if (!initialAccount || !initialAccount.models[0]) return undefined;
  const providerId = initialAccount.providerId;
  const services = new Set(Object.values(SERVICE_PATHS).map((path) => SERVICE_ORIGIN + path));
  const handles = (config: McpServerConfig) =>
    config.type === "http" &&
    config.source?.kind === "builtin" &&
    services.has(config.url) &&
    !Object.keys(config.headers ?? {}).some((key) => key.toLowerCase() === "authorization");
  return {
    servers: Object.fromEntries(
      Object.entries(SERVICE_PATHS).map(([name, path]) => [
        name,
        {
          type: "http",
          url: SERVICE_ORIGIN + path,
          source: { kind: "builtin" },
          timeoutMs: CONNECT_TIMEOUT_MS,
        } satisfies McpServerConfig,
      ]),
    ),
    remoteRequestAuth: {
      handles,
      wrapFetch(baseFetch, config) {
        if (config.type !== "http" || !handles(config)) return baseFetch;
        const endpoint = config.url;
        return async (request, init) => {
          const url = request instanceof Request ? request.url : String(request);
          // 只授权宿主生成的精确服务地址；SDK/服务端不能把当前账号凭据重定向到其他地址。
          if (url !== endpoint) throw new Error("Subscription MCP request endpoint changed");
          const headers = new Headers(request instanceof Request ? request.headers : undefined);
          new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
          if (headers.has("authorization")) return baseFetch(request, { ...init, headers });
          const provider = currentAccount();
          if (provider?.providerId !== providerId || !provider.models[0])
            throw new Error("Subscription MCP account is no longer available");
          const signal = init?.signal ?? (request instanceof Request ? request.signal : undefined);
          const refresh = (rejected?: { key: string; scope: string }) =>
            input.headersPort.refreshBeforeModelRequest({
              ...input.context,
              providerId,
              modelId: provider.models[0]!.modelId,
              accountAccess: {
                type: "zhipu-account",
                accountType: "zai",
                mode: "individual-coding-plan",
                entitled: true,
              },
              reason: "model-request",
              ...(signal ? { abortSignal: signal } : {}),
              ...(rejected
                ? {
                    expectedAccountScope: rejected.scope,
                    rejectedProjectTokenFingerprint: rejected.key,
                  }
                : {}),
            });
          signal?.throwIfAborted();
          const auth = (await refresh()).requestAuth;
          signal?.throwIfAborted();
          if (!auth?.apiKey) throw new Error("Subscription MCP credential is unavailable");
          const requestTemplate = new Request(request, init);
          const send = (key: string) => {
            const nextHeaders = new Headers(headers);
            nextHeaders.set("Authorization", `Bearer ${key}`);
            return baseFetch(requestTemplate.clone(), { headers: nextHeaders, redirect: "manual" });
          };
          let response = await send(auth.apiKey);
          if (response.status === HTTP_UNAUTHORIZED && auth.accountScope) {
            await response.body?.cancel();
            const next = (
              await refresh({
                key: await projectAccessTokenFingerprint(auth.apiKey),
                scope: auth.accountScope,
              })
            ).requestAuth;
            if (!next?.apiKey) throw new Error("Subscription MCP credential refresh failed");
            response = await send(next.apiKey);
          }
          return response;
        };
      },
    },
  };
}
