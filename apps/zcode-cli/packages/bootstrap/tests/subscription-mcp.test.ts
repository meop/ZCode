import { describe, it, expect, vi } from "vitest";
import { createSubscriptionMcpRuntime } from "../src/app/subscription-mcp/module.js";
import type { SubscriptionMcpInput } from "../src/app/subscription-mcp/contract.js";
import type { McpServerConfig } from "@zcode/contracts";
function fixture() {
  const provider = {
    providerId: "account:zai",
    models: [{ modelId: "glm" }],
    config: {
      access: {
        type: "zhipu-account",
        accountType: "zai",
        mode: "individual-coding-plan",
        entitled: true,
      },
    },
  };
  let providers = [provider];
  const refresh = vi.fn(async (_input: unknown) => ({
    headersApplied: true,
    requestAuth: { apiKey: "private-request-token", accountScope: "scope-a" },
  }));
  const input = {
    registry: { getView: () => ({ providers }) },
    headersPort: { refreshBeforeModelRequest: refresh },
    context: { sessionId: "test-session", traceContext: { traceId: "test-trace" } },
  } as unknown as SubscriptionMcpInput;
  return {
    runtime: createSubscriptionMcpRuntime(input)!,
    input,
    refresh,
    logout: () => {
      providers = [];
    },
    provider,
  };
}
describe("subscription MCP account boundary", () => {
  it("creates only credential-free documented HTTP defaults for an entitled account", () => {
    const f = fixture();
    expect(Object.keys(f.runtime.servers)).toEqual(["web-search-prime", "web-reader", "zread"]);
    for (const config of Object.values(f.runtime.servers)) {
      expect(config.type).toBe("http");
      expect(config.source).toEqual({ kind: "builtin" });
    }
    expect(JSON.stringify(f.runtime.servers)).not.toContain("private-request-token");
    expect(f.refresh).not.toHaveBeenCalled();
    f.logout();
    expect(createSubscriptionMcpRuntime(f.input)).toBeUndefined();
  });
  it("resolves current credentials per request, preserving the configured transport", async () => {
    const f = fixture(),
      config = f.runtime.servers.zread!;
    const base = vi.fn(
      async (_request: RequestInfo | URL, _init?: RequestInit) => new Response("{}"),
    );
    const send = f.runtime.remoteRequestAuth.wrapFetch(base, config);
    await send("https://api.z.ai/api/mcp/zread/mcp", {
      method: "POST",
      body: "fixture",
      headers: { "X-Trace": "keep" },
    });
    await send("https://api.z.ai/api/mcp/zread/mcp", { method: "POST", body: "fixture" });
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(f.refresh.mock.calls[0]![0]).toMatchObject({
      providerId: "account:zai",
      modelId: "glm",
      sessionId: "test-session",
      traceContext: { traceId: "test-trace" },
    });
    const init = base.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer private-request-token");
    expect(new Headers(init.headers).get("X-Trace")).toBe("keep");
    expect(init.redirect).toBe("manual");
    expect(JSON.stringify(f.runtime.servers)).not.toContain("private-request-token");
  });
  it("does not claim user overrides or send account credentials to another endpoint", async () => {
    const f = fixture(),
      config = f.runtime.servers.zread!;
    expect(f.runtime.remoteRequestAuth.handles({ ...config, source: { kind: "user" } })).toBe(
      false,
    );
    expect(
      f.runtime.remoteRequestAuth.handles({
        ...config,
        url: "https://elsewhere.invalid/mcp",
      } as McpServerConfig),
    ).toBe(false);
    const base = vi.fn(
      async (_request: RequestInfo | URL, _init?: RequestInit) => new Response("{}"),
    );
    const send = f.runtime.remoteRequestAuth.wrapFetch(base, config);
    await expect(send("https://elsewhere.invalid/mcp")).rejects.toThrow("endpoint changed");
    expect(f.refresh).not.toHaveBeenCalled();
    expect(base).not.toHaveBeenCalled();
    await send("https://api.z.ai/api/mcp/zread/mcp", {
      headers: { authorization: "Bearer explicit-user-token" },
    });
    expect(f.refresh).not.toHaveBeenCalled();
    expect(new Headers(base.mock.calls[0]![1]?.headers).get("authorization")).toBe(
      "Bearer explicit-user-token",
    );
  });
  it("refuses logout and retries an auth rejection once with the existing scope contract", async () => {
    const f = fixture(),
      config = f.runtime.servers.zread!;
    const base = vi.fn(
      async (_request: RequestInfo | URL, _init?: RequestInit) =>
        new Response("{}", { status: 401 }),
    );
    const send = f.runtime.remoteRequestAuth.wrapFetch(base, config);
    await send(
      new Request("https://api.z.ai/api/mcp/zread/mcp", { method: "POST", body: "replayable" }),
    );
    expect(base).toHaveBeenCalledTimes(2);
    expect(f.refresh).toHaveBeenCalledTimes(2);
    expect(f.refresh.mock.calls[1]![0]).toMatchObject({
      expectedAccountScope: "scope-a",
      rejectedProjectTokenFingerprint: expect.any(String),
    });
    f.logout();
    await expect(send("https://api.z.ai/api/mcp/zread/mcp")).rejects.toThrow("no longer available");
    expect(base).toHaveBeenCalledTimes(2);
  });
});
