import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppsFlyerOAuth } from "./appsflyer-oauth.js";
import { APPSFLYER_URL } from "./appsflyer.js";

const issuer = new URL("/", APPSFLYER_URL).href;

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function callbackUrl(authorizationUrl: string): URL {
  const authorization = new URL(authorizationUrl);
  const callback = new URL(authorization.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  callback.searchParams.set("code", "test-code");
  return callback;
}

function mockProvider(options: { registrationDenied?: boolean; tokenEndpoint?: string } = {}) {
  const register = vi.fn<(metadata: Record<string, unknown>) => void>();
  const exchange = vi.fn<(body: URLSearchParams) => void>();
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe(new URL(issuer).origin);
    expect(init?.redirect).toBe("error");
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/auth/mcp":
        return Response.json({ resource: APPSFLYER_URL, authorization_servers: [issuer], scopes_supported: ["user"] });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer,
          authorization_endpoint: new URL("/authorize", issuer).href,
          token_endpoint: options.tokenEndpoint ?? new URL("/token", issuer).href,
          registration_endpoint: new URL("/register", issuer).href,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      case "/register": {
        const metadata = JSON.parse(String(init?.body));
        register(metadata);
        if (options.registrationDenied) return Response.json({ error: "invalid_client" }, { status: 401 });
        return Response.json({ ...metadata, client_id: "test-client", client_secret: "test-client-secret" });
      }
      case "/token":
        expect(new Headers(init?.headers).get("Authorization")).toMatch(/^Basic /);
        exchange(new URLSearchParams(init?.body as URLSearchParams));
        return Response.json({ access_token: "test-access-token", token_type: "Bearer" });
      default:
        throw new Error("Unexpected request");
    }
  };
  return { fetcher, register, exchange };
}

let oauth: AppsFlyerOAuth | undefined;
afterEach(() => {
  oauth?.close();
  vi.useRealTimers();
});

describe("AppsFlyer browser authorization", () => {
  it("binds a single-use PKCE callback to its workspace and stores only the token", async () => {
    const { fetcher, register, exchange } = mockProvider();
    const accepting = pending<void>();
    const store = pending<void>();
    const accept = vi.fn(async () => {
      accepting.resolve();
      await store.promise;
    });
    oauth = new AppsFlyerOAuth(fetcher);
    const start = await oauth.start("project-one", accept);
    expect(start.status).toBe("waiting");
    expect(oauth.status("other-project")).toEqual({ status: "idle" });
    const authorize = new URL(start.authorizationUrl!);
    const redirect = new URL(authorize.searchParams.get("redirect_uri")!);
    expect(`${authorize.origin}${authorize.pathname}`).toBe(new URL("/authorize", issuer).href);
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(authorize.searchParams.get("resource")).toBe(APPSFLYER_URL);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(register).toHaveBeenCalledOnce();
    expect(register.mock.calls[0]?.[0]).toMatchObject({ redirect_uris: [redirect.href] });
    redirect.searchParams.set("code", "test-code");
    redirect.searchParams.set("state", "invalid-state");
    expect((await fetch(redirect)).status).toBe(400);
    const state = authorize.searchParams.get("state")!;
    const wrongPath = new URL("./other", redirect);
    wrongPath.searchParams.set("state", state);
    wrongPath.searchParams.set("code", "test-code");
    expect((await fetch(wrongPath)).status).toBe(404);
    expect(exchange).not.toHaveBeenCalled();
    redirect.searchParams.set("state", state);
    const callback = fetch(redirect);
    await accepting.promise;
    expect(oauth.status("project-one")).toEqual({ status: "waiting" });
    try {
      expect((await fetch(redirect)).status).toBe(400);
    } finally {
      store.resolve();
    }
    const success = await callback;
    expect(success.ok).toBe(true);
    expect(success.headers.get("cache-control")).toBe("no-store");
    expect(accept).toHaveBeenCalledExactlyOnceWith("test-access-token", expect.any(AbortSignal));
    expect(exchange).toHaveBeenCalledOnce();
    const request = exchange.mock.calls[0]?.[0] as URLSearchParams;
    expect(request.get("code")).toBe("test-code");
    expect(request.get("resource")).toBe(APPSFLYER_URL);
    expect(createHash("sha256").update(request.get("code_verifier")!).digest("base64url")).toBe(authorize.searchParams.get("code_challenge"));
    expect(oauth.status("project-one")).toEqual({ status: "connected" });
  });

  it("offers the token fallback if registration fails or metadata advertises an untrusted endpoint", async () => {
    const accept = vi.fn(async () => {});
    const denied = mockProvider({ registrationDenied: true });
    oauth = new AppsFlyerOAuth(denied.fetcher);
    await expect(oauth.start("project-one", accept)).resolves.toMatchObject({ status: "error", message: expect.stringContaining("MCP Token") });
    expect(denied.exchange).not.toHaveBeenCalled();
    oauth.close();
    const untrusted = mockProvider({ tokenEndpoint: "https://invalid.example/token" });
    oauth = new AppsFlyerOAuth(untrusted.fetcher);
    await expect(oauth.start("project-one", accept)).resolves.toMatchObject({ status: "error", message: expect.stringContaining("MCP Token") });
    expect(untrusted.register).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });

  it("cancels an authorization, closes its callback, and can start again", async () => {
    const { fetcher, register, exchange } = mockProvider();
    const accept = vi.fn(async () => {});
    oauth = new AppsFlyerOAuth(fetcher);
    const started = await oauth.start("project-one", accept);
    const redirect = callbackUrl(started.authorizationUrl!);
    expect(await oauth.start("project-one", accept)).toEqual(started);
    expect(register).toHaveBeenCalledOnce();
    expect(oauth.cancel("project-one")).toEqual({ status: "idle" });
    await expect(fetch(redirect)).rejects.toThrow();
    expect(exchange).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    const retry = await oauth.start("project-one", accept);
    expect(retry.status).toBe("waiting");
    expect(retry.authorizationUrl).not.toBe(started.authorizationUrl);
  });

  it("aborts token verification on shutdown and drops the transient status", async () => {
    const { fetcher } = mockProvider();
    const accepting = pending<AbortSignal>();
    const save = vi.fn();
    const accept = async (_token: string, signal: AbortSignal) => {
      accepting.resolve(signal);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      signal.throwIfAborted();
      save();
    };
    oauth = new AppsFlyerOAuth(fetcher);
    const started = await oauth.start("project-one", accept);
    const browser = fetch(callbackUrl(started.authorizationUrl!)).catch(() => undefined);
    const signal = await accepting.promise;
    oauth.close();
    expect(signal.aborted).toBe(true);
    expect(await browser).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(oauth.status("project-one")).toEqual({ status: "idle" });
  });

  it("expires an unused browser authorization and releases its listener", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { fetcher, exchange } = mockProvider();
    const accept = vi.fn(async () => {});
    oauth = new AppsFlyerOAuth(fetcher);
    const started = await oauth.start("project-one", accept);
    const redirect = callbackUrl(started.authorizationUrl!);
    vi.advanceTimersByTime(5 * 60 * 1000);
    vi.useRealTimers();
    expect(oauth.status("project-one")).toEqual({ status: "error", message: expect.stringContaining("过期") });
    await expect(fetch(redirect)).rejects.toThrow();
    expect(exchange).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });
});
