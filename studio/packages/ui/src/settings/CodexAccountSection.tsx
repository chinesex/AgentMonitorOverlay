import { useEffect, useState } from "react";
import type { CodexAuthStatus } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { invalidateProfileChoices } from "../lib/choices.js";
import { CredentialLink, CredentialMessage, type SettingsMessage } from "./CredentialsSection.js";

const AUTH_LABEL: Record<CodexAuthStatus["status"], string> = {
  unavailable: "Codex 登录不可用",
  signed_out: "未登录",
  connected: "Codex 已连接",
  waiting: "等待浏览器授权…",
  error: "登录状态待确认",
};

const METHOD_LABEL: Record<NonNullable<CodexAuthStatus["method"]>, string> = { chatgpt: "ChatGPT 已连接", apiKey: "API Key 已连接", managed: "托管账号已连接" };
const POLL_INTERVAL = 1_500;

export function CodexAccountSection({ link }: { link: HostLink }) {
  const [auth, setAuth] = useState<CodexAuthStatus | null>(null);
  const [busy, setBusy] = useState<"check" | "login" | "cancel" | null>("check");
  const [message, setMessage] = useState<SettingsMessage>(null);
  const waiting = auth?.status === "waiting";
  const connected = auth?.status === "connected";
  const openError = () => setMessage({ text: "未能打开系统浏览器，可以使用下方的登录页链接。", error: true });

  useEffect(() => {
    let stopped = false;
    call(link, "GET /api/codex/account").then((next) => {
      if (!stopped) setAuth(next);
    }).catch(() => {
      if (!stopped) setMessage({ text: "没能读取 Codex 登录状态，请重新检测。", error: true });
    }).finally(() => {
      if (!stopped) setBusy(null);
    });
    return () => { stopped = true; };
  }, [link]);

  useEffect(() => {
    if (!waiting || busy) return;
    let stopped = false;
    let timer = window.setTimeout(poll, POLL_INTERVAL);
    async function poll() {
      try {
        const next = await call(link, "GET /api/codex/account");
        if (stopped) return;
        setAuth((previous) => next.status === "waiting" && !next.authorizationUrl ? { ...next, authorizationUrl: previous?.authorizationUrl } : next);
        if (next.status !== "waiting") {
          setMessage(null);
          if (next.status === "connected") invalidateProfileChoices();
          return;
        }
      } catch {
        // Keep the fallback URL and retry after a temporary Host connection failure.
      }
      if (!stopped) timer = window.setTimeout(poll, POLL_INTERVAL);
    }
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [busy, link, waiting]);

  async function update(action: "check" | "login" | "cancel") {
    setBusy(action);
    setMessage(null);
    try {
      const route = action === "check" ? "GET /api/codex/account" : action === "login" ? "POST /api/codex/account/login" : "DELETE /api/codex/account/login";
      const next = await call(link, route);
      setAuth(next);
      if (action === "check" && next.status === "connected") invalidateProfileChoices();
      if (action === "login" && next.status === "waiting" && next.authorizationUrl) void window.amo?.openExternal?.(next.authorizationUrl).catch(openError);
    } catch (err) {
      setMessage({ text: err instanceof HostApiError ? err.message : "没能连接到 Host，请重试。", error: true });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="credential" aria-label="Codex 账号" data-testid="codex-account">
      <div className="settings-row">
        <b>Codex 账号</b>
        <span className={`credential-state${connected ? " saved" : ""}`} role="status">
          {connected && auth.method ? METHOD_LABEL[auth.method] : auth ? AUTH_LABEL[auth.status] : busy === "check" ? "正在检测登录…" : "登录状态待确认"}
        </span>
        <span className="spacer" />
        {waiting ? (
          <>
            {auth.authorizationUrl && <CredentialLink href={auth.authorizationUrl} onOpenError={openError}>打开登录页</CredentialLink>}
            <button type="button" className="btn-ghost small" disabled={!!busy} onClick={() => void update("cancel")}>取消登录</button>
          </>
        ) : (
          <>
            <button type="button" className="btn-ghost small" disabled={!!busy} onClick={() => void update("check")}>重新检测</button>
            {auth?.status !== "unavailable" && auth?.method !== "managed" && <button type="button" className={connected ? "btn-ghost small" : "btn-primary small"} disabled={!!busy} onClick={() => void update("login")}>{busy === "login" ? "正在启动…" : connected ? "重新登录 ChatGPT" : "登录 ChatGPT"}</button>}
          </>
        )}
      </div>
      {auth?.message && <span className="settings-hint">{auth.message}</span>}
      {waiting && <span className="settings-hint">在浏览器完成授权后，这里会自动更新。</span>}
      {connected && <span className="settings-hint">点「一键获取最新型号」，读取当前账号的型号。</span>}
      <CredentialMessage message={message} />
    </div>
  );
}
