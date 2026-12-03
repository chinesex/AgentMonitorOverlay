import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { discoverOAuthServerInfo, exchangeAuthorization, registerClient, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Id, McpProviderAuthStatus } from "@amo-studio/protocol";
import { listenInStudioRange } from "../../net.js";
import { APPSFLYER_URL } from "./appsflyer.js";

const resource = new URL(APPSFLYER_URL);
const issuer = new URL("/", resource).href;
const resourceMetadataUrl = new URL(`/.well-known/oauth-protected-resource${resource.pathname}`, issuer);
const authorizeUrl = new URL("/authorize", issuer).href;
const registerUrl = new URL("/register", issuer).href;
const tokenUrl = new URL("/token", issuer).href;
const trustedFetchUrls = new Set([resourceMetadataUrl.href, new URL("/.well-known/oauth-authorization-server", issuer).href, registerUrl, tokenUrl]);
const callbackPath = "/xplatform/appsflyer/callback";
const attemptLifetimeMs = 5 * 60 * 1000;
const requestTimeoutMs = 10 * 1000;
const maxAttempts = 8;
const fallbackMessage = "AppsFlyer 未完成浏览器授权。请重试，或使用由管理员签发的 AppsFlyer MCP Token。";
const expiredMessage = "AppsFlyer 授权已过期。请重试，或使用由管理员签发的 AppsFlyer MCP Token。";

type Attempt = {
  abort: AbortController;
  server: Server;
  timer: NodeJS.Timeout;
};

function respond(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
  });
  res.end(message);
}

/** A project-scoped, short-lived native OAuth attempt. Only the access token is handed to the caller. */
export class AppsFlyerOAuth {
  private readonly attempts = new Map<Id, Attempt>();
  private readonly states = new Map<Id, McpProviderAuthStatus>();

  constructor(private readonly fetcher: typeof fetch = fetch) {}

  status(workspaceId: Id): McpProviderAuthStatus {
    return this.states.get(workspaceId) ?? { status: "idle" };
  }

  cancel(workspaceId: Id): McpProviderAuthStatus {
    const attempt = this.attempts.get(workspaceId);
    if (attempt) this.end(workspaceId, attempt, true);
    this.states.delete(workspaceId);
    return this.status(workspaceId);
  }

  close(): void {
    for (const workspaceId of this.attempts.keys()) this.cancel(workspaceId);
    this.states.clear();
  }

  async start(workspaceId: Id, accept: (accessToken: string, signal: AbortSignal) => Promise<void>): Promise<McpProviderAuthStatus> {
    if (this.attempts.has(workspaceId)) return this.status(workspaceId);
    if (this.attempts.size >= maxAttempts) return { status: "error", message: "正在等待多个 AppsFlyer 授权，请稍后重试。" };

    const state = randomBytes(32).toString("base64url");
    const expectedState = Buffer.from(state);
    let callback: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined;
    const server = createServer({ headersTimeout: requestTimeoutMs, requestTimeout: requestTimeoutMs, maxHeaderSize: 8192 }, (req, res) => {
      if (callback) void callback(req, res);
      else respond(res, 404, "AppsFlyer authorization callback is unavailable.");
    });
    server.maxConnections = maxAttempts;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      this.states.set(workspaceId, { status: "error", message: expiredMessage });
      this.end(workspaceId, attempt, true);
    }, attemptLifetimeMs);
    timer.unref();
    const attempt = { abort, server, timer };
    this.attempts.set(workspaceId, attempt);
    this.states.set(workspaceId, { status: "waiting" });

    const fetchFn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
      if (!trustedFetchUrls.has(String(url))) throw new Error("Untrusted AppsFlyer OAuth endpoint");
      return this.fetcher(url, { ...init, redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(requestTimeoutMs)]) });
    };

    try {
      const { authorizationServerUrl, authorizationServerMetadata: metadata, resourceMetadata } = await discoverOAuthServerInfo(resource, { resourceMetadataUrl, fetchFn });
      if (authorizationServerUrl !== issuer || resourceMetadata?.resource !== resource.href || !resourceMetadata.scopes_supported?.includes("user") ||
          !metadata || !("authorization_endpoint" in metadata) || metadata.issuer !== issuer || metadata.authorization_endpoint !== authorizeUrl ||
          metadata.token_endpoint !== tokenUrl || metadata.registration_endpoint !== registerUrl ||
          !metadata.code_challenge_methods_supported?.includes("S256") || !metadata.response_types_supported.includes("code")) {
        throw new Error("Unexpected AppsFlyer OAuth metadata");
      }
      const supportedMethods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
      const authMethod = (["client_secret_basic", "client_secret_post"] as const).find((method) => supportedMethods.includes(method));
      if (!authMethod) throw new Error("AppsFlyer OAuth registration authentication is unavailable");
      abort.signal.throwIfAborted();
      const port = await listenInStudioRange(server, "127.0.0.1");
      abort.signal.throwIfAborted();
      server.unref();
      const redirect = new URL(`http://127.0.0.1:${port}${callbackPath}`);
      const clientInformation = await registerClient(issuer, {
        metadata,
        clientMetadata: {
          client_name: "XPlatform",
          redirect_uris: [redirect.href],
          token_endpoint_auth_method: authMethod,
          grant_types: ["authorization_code"],
          response_types: ["code"],
        },
        scope: "user",
        fetchFn,
      });
      if (!clientInformation.client_secret || (clientInformation.token_endpoint_auth_method ?? authMethod) !== authMethod) throw new Error("Unsupported AppsFlyer OAuth registration");
      abort.signal.throwIfAborted();
      const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
        metadata, clientInformation, redirectUrl: redirect, scope: "user", state, resource,
      });
      abort.signal.throwIfAborted();

      let used = false;
      callback = async (req, res) => {
        if (req.method !== "GET" || req.headers.host !== redirect.host || req.url?.split("?", 1)[0] !== callbackPath) {
          respond(res, 404, "AppsFlyer authorization callback is unavailable.");
          return;
        }
        const params = new URL(req.url, redirect).searchParams;
        const [returnedState, duplicateState] = params.getAll("state");
        const returnedBytes = Buffer.from(returnedState ?? "");
        if (duplicateState !== undefined || returnedBytes.length !== expectedState.length || !timingSafeEqual(returnedBytes, expectedState) || used) {
          respond(res, 400, "AppsFlyer authorization callback is invalid or expired.");
          return;
        }
        const [code, duplicateCode] = params.getAll("code");
        const [error, duplicateError] = params.getAll("error");
        if (duplicateCode !== undefined || duplicateError !== undefined || Boolean(code) === Boolean(error)) {
          respond(res, 400, "AppsFlyer authorization callback is invalid.");
          return;
        }
        used = true;
        this.states.set(workspaceId, { status: "waiting" });
        try {
          abort.signal.throwIfAborted();
          if (!code) throw new Error("AppsFlyer did not grant browser authorization");
          const tokens = await exchangeAuthorization(issuer, {
            metadata, clientInformation: { ...clientInformation, token_endpoint_auth_method: authMethod },
            authorizationCode: code, codeVerifier, redirectUri: redirect.href, resource, fetchFn,
          });
          if (tokens.token_type.toLowerCase() !== "bearer" || !/^[\x21-\x7e]+$/.test(tokens.access_token)) throw new Error("Unsupported AppsFlyer OAuth token");
          abort.signal.throwIfAborted();
          await accept(tokens.access_token, abort.signal);
          abort.signal.throwIfAborted();
          this.states.set(workspaceId, { status: "connected" });
          respond(res, 200, "AppsFlyer 授权已完成。您可以关闭此页面并返回 XPlatform。");
        } catch {
          if (!abort.signal.aborted) {
            this.states.set(workspaceId, { status: "error", message: fallbackMessage });
            respond(res, 400, fallbackMessage);
          }
        } finally {
          this.end(workspaceId, attempt);
        }
      };
      this.states.set(workspaceId, { status: "waiting", authorizationUrl: authorizationUrl.href });
    } catch {
      if (!abort.signal.aborted) this.states.set(workspaceId, { status: "error", message: fallbackMessage });
      this.end(workspaceId, attempt, true);
    }
    return this.status(workspaceId);
  }

  private end(workspaceId: Id, attempt: Attempt, abort = false): void {
    if (this.attempts.get(workspaceId) === attempt) this.attempts.delete(workspaceId);
    clearTimeout(attempt.timer);
    if (abort) attempt.abort.abort();
    if (attempt.server.listening) attempt.server.close();
    if (abort) attempt.server.closeAllConnections();
  }
}
