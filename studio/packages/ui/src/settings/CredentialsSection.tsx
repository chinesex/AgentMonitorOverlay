import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { CredentialStatus } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";

// 设置 → 模型: built-in key status and the GLM Coding Plan key. The Host returns presence, never the saved values.

export type SettingsMessage = { text: string; error?: boolean } | null;

/** The credentials the profiles use (whether stored, never the values). */
export function useCredentials(link: HostLink) {
  const [list, setList] = useState<CredentialStatus[] | null>(null);
  const version = useRef(0);
  const setCredentials = useCallback((next: CredentialStatus[]) => {
    version.current++;
    setList(next);
  }, []);
  const reloadCredentials = useCallback(async (refresh = false) => {
    const request = ++version.current;
    const next = await call(link, "GET /api/credentials", {}, undefined, refresh ? { refresh: "1" } : undefined);
    if (request === version.current) setList(next);
  }, [link]);
  useEffect(() => {
    void reloadCredentials().catch(() => undefined);
  }, [reloadCredentials]);
  return { list, setCredentials, reloadCredentials };
}

export function CredentialMessage({ message }: { message: SettingsMessage }) {
  if (!message) return null;
  return (
    <span className={message.error ? "form-error" : "settings-hint"} role={message.error ? "alert" : "status"} data-testid="credential-message">
      {message.text}
    </span>
  );
}

export function CredentialLink({ href, onOpenError, children }: { href: string; onOpenError(): void; children: ReactNode }) {
  return (
    <a className="link-btn" href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => {
      if (!window.amo?.openExternal) return;
      e.preventDefault();
      void window.amo.openExternal(href).catch(onOpenError);
    }}>
      {children}
    </a>
  );
}

export function GlmCredentialSection({ link, credential, onSaved, onCheck }: { link: HostLink; credential: CredentialStatus | undefined; onSaved(list: CredentialStatus[]): void; onCheck(): Promise<void> }) {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState<"save" | "check" | null>(null);
  const [message, setMessage] = useState<SettingsMessage>(null);
  const openError = () => setMessage({ text: "未能打开系统浏览器，请在浏览器中访问智谱的编程套餐页面。", error: true });

  async function save() {
    setBusy("save");
    setMessage(null);
    try {
      onSaved(await call(link, "PUT /api/credentials/:id", { id: "glm-5.2" }, { secret: secret.trim() }));
      setSecret("");
      setMessage({ text: "点「一键获取最新型号」，用已保存的 Key 检查渠道连接。" });
    } catch (err) {
      setMessage({ text: err instanceof HostApiError ? err.message : "保存 API Key 失败，请重试。", error: true });
    } finally {
      setBusy(null);
    }
  }

  async function check() {
    setBusy("check");
    setMessage(null);
    try {
      await onCheck();
    } catch (err) {
      setMessage({ text: err instanceof HostApiError ? err.message : "没能读取 API Key 的保存状态，请重试。", error: true });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="credential" aria-label="GLM 凭据" data-testid="glm-credential">
      <div className="settings-row">
        <b>GLM 编程套餐</b>
        <span className={`credential-state${credential?.saved ? " saved" : ""}`} role="status">
          {!credential || credential.error ? "API Key 状态未确认" : credential.saved ? "API Key 已保存" : "API Key 未设置"}
        </span>
        <span className="spacer" />
        <CredentialLink href="https://bigmodel.cn/apikey/coding-plan-per" onOpenError={openError}>获取个人套餐 Key</CredentialLink>
        <CredentialLink href="https://bigmodel.cn/apikey/coding-plan-team" onOpenError={openError}>获取团队套餐 Key</CredentialLink>
      </div>
      {credential?.error && <span className="form-error" role="alert">{credential.error}</span>}
      <form className="settings-row" onSubmit={(e) => { e.preventDefault(); if (credential?.writable && secret.trim() && !busy) void save(); }}>
        <input className="field" type="password" autoComplete="off" spellCheck={false} value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={credential?.saved ? "粘贴新 Key 以替换" : "粘贴编程套餐 API Key"} aria-label="GLM 编程套餐 API Key" disabled={!credential?.writable || !!busy} />
        <button type="submit" className="btn-primary small" disabled={!credential?.writable || !secret.trim() || !!busy}>{busy === "save" ? "正在保存…" : "保存 API Key"}</button>
        <button type="button" className="btn-ghost small" disabled={!!busy} onClick={() => void check()}>{busy === "check" ? "正在检测…" : "重新检测 Key"}</button>
      </form>
      <CredentialMessage message={message} />
    </div>
  );
}
