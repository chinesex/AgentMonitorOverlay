import type { CodexAuthStatus } from "@amo-studio/protocol";
import { RpcError, type CodexRpcClient, type ServerNotification } from "./rpc-client.js";

const requestOptions = { timeoutMs: 10_000 };
const unavailable: CodexAuthStatus = { status: "unavailable", message: "无法连接 Codex，请检查 Codex 的安装和运行状态。" };

interface LoginAttempt {
  client: CodexRpcClient;
  id?: string;
  url?: string;
  removeListeners(): void;
}

/** Runs the built-in profile's OAuth through Codex's own listener and credential store. */
export class CodexLogin {
  private starting?: Promise<CodexAuthStatus>;
  private canceling?: Promise<CodexAuthStatus>;
  private attempt?: LoginAttempt;
  private completionError?: string;

  constructor(private readonly getClient: () => Promise<CodexRpcClient | null>, private readonly onConnected: () => void) {}

  async read(): Promise<CodexAuthStatus> {
    if (this.canceling) return this.canceling;
    if (this.starting) return this.starting;
    const waiting = this.waiting();
    if (waiting) return waiting;
    const status = await this.readAccount(await this.client());
    if (this.completionError) {
      if (status.status === "signed_out") return { status: "error", message: this.completionError };
      if (status.status === "connected") return { ...status, message: this.completionError };
    }
    return status;
  }

  async login(): Promise<CodexAuthStatus> {
    if (this.canceling) await this.canceling;
    if (this.starting) return this.starting;
    const waiting = this.waiting();
    if (waiting) return waiting;
    this.completionError = undefined;
    this.starting = this.start();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  async cancel(): Promise<CodexAuthStatus> {
    if (this.canceling) return this.canceling;
    this.canceling = this.cancelAttempt();
    try {
      return await this.canceling;
    } finally {
      this.canceling = undefined;
    }
  }

  private async client(): Promise<CodexRpcClient | null> {
    try {
      return await this.getClient();
    } catch {
      return null;
    }
  }

  private async readAccount(client: CodexRpcClient | null): Promise<CodexAuthStatus> {
    if (!client) return unavailable;
    try {
      const { account, requiresOpenaiAuth } = await client.request("account/read", { refreshToken: false }, requestOptions);
      if (account) {
        const method = account.type === "chatgpt" || account.type === "apiKey" ? account.type : "managed";
        return { status: "connected", method };
      }
      return requiresOpenaiAuth ? { status: "signed_out" } : { status: "connected", method: "managed" };
    } catch (err) {
      return loginError(err, "无法读取 Codex 的登录状态，请重试。");
    }
  }

  private async start(): Promise<CodexAuthStatus> {
    const client = await this.client();
    if (!client) return unavailable;
    const status = await this.readAccount(client);
    if (status.status === "unavailable" || status.status === "error" || status.method === "managed") return status;

    // The callback can finish before the start response is handled. Match by the server's login ID in either order.
    const earlyCompletions = new Map<string, boolean>();
    const onNotification = (notification: ServerNotification) => {
      if (notification.method !== "account/login/completed" || !notification.params.loginId) return;
      const { loginId, success } = notification.params;
      if (!attempt.id) earlyCompletions.set(loginId, success);
      else if (attempt.id === loginId) this.complete(attempt, success);
    };
    const onClose = () => {
      this.finish(attempt);
      this.completionError = "Codex 已断开连接，请重新登录。";
    };
    const attempt: LoginAttempt = {
      client,
      removeListeners: () => {
        client.off("notification", onNotification);
        client.off("close", onClose);
      },
    };
    client.on("notification", onNotification);
    client.once("close", onClose);
    this.attempt = attempt;

    try {
      const result = await client.request("account/login/start", { type: "chatgpt" }, requestOptions);
      if (result.type !== "chatgpt" || !result.loginId) {
        this.finish(attempt);
        return { status: "error", message: "Codex 未提供有效的官方登录地址。" };
      }
      attempt.id = result.loginId;
      const earlySuccess = earlyCompletions.get(attempt.id);
      if (earlySuccess !== undefined) {
        this.complete(attempt, earlySuccess);
        return earlySuccess ? await this.readAccount(client) : { status: "error", message: this.completionError };
      }
      attempt.url = officialAuthorizationUrl(result.authUrl);
      if (!attempt.url) {
        this.finish(attempt);
        await client.request("account/login/cancel", { loginId: attempt.id }, requestOptions).catch(() => undefined);
        return { status: "error", message: "Codex 未提供有效的官方登录地址。" };
      }
      return this.waiting() ?? { status: "error", message: this.completionError ?? "Codex 登录已中断，请重试。" };
    } catch (err) {
      this.finish(attempt);
      return loginError(err, "无法启动 Codex 登录，请重试。");
    }
  }

  private async cancelAttempt(): Promise<CodexAuthStatus> {
    if (this.starting) await this.starting;
    const attempt = this.attempt;
    this.completionError = undefined;
    if (!attempt?.id) return this.readAccount(await this.client());
    try {
      await attempt.client.request("account/login/cancel", { loginId: attempt.id }, requestOptions);
    } catch {
      const waiting = this.waiting();
      if (waiting) return { ...waiting, message: "无法取消 Codex 登录，请重试。" };
    }
    this.finish(attempt);
    this.completionError = undefined;
    return this.readAccount(attempt.client.isOpen ? attempt.client : await this.client());
  }

  private waiting(): CodexAuthStatus | undefined {
    if (this.attempt?.url) return { status: "waiting", method: "chatgpt", authorizationUrl: this.attempt.url };
  }

  private complete(attempt: LoginAttempt, success: boolean): void {
    this.finish(attempt);
    this.completionError = success ? undefined : "Codex 登录未完成，请重新登录。";
    if (success) this.onConnected();
  }

  private finish(attempt: LoginAttempt): void {
    attempt.removeListeners();
    if (this.attempt === attempt) this.attempt = undefined;
  }
}

function loginError(err: unknown, message: string): CodexAuthStatus {
  if (err instanceof RpcError && err.code === -32601) return { status: "unavailable", message: "当前 Codex 版本不支持此登录操作，请更新 Codex。" };
  return { status: "error", message };
}

function officialAuthorizationUrl(value: string): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.origin !== "https://auth.openai.com" || url.pathname !== "/oauth/authorize" || url.username || url.password || url.hash) return undefined;
  if (Array.from(url.searchParams.keys()).some((key) => /^(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|code)$/i.test(key))) return undefined;
  return url.href;
}
