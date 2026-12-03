import { useState } from "react";
import { MCP_SECRET_MASK, type Id, type StudioMcpServer } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { parsePasted } from "./shared.js";

const EXAMPLE = `{
  "mcpServers": {
    "figma": { "type": "http", "url": "https://mcp.figma.com/mcp" }
  }
}`;
const FIGMA_DESKTOP = { type: "http", url: "http://127.0.0.1:3845/mcp" } as const;
const APPSFLYER_ENDPOINT = "https://mcp.appsflyer.com/auth/mcp";

/** Adding (no server) or editing one of Studio's servers: a name and the pasted JSON. */
export function ServerForm({ link, server, workspaceId, preset, onDone, onSaved }: { link: HostLink; server?: StudioMcpServer; workspaceId?: Id; preset?: "figma" | "appsflyer"; onDone(): void; onSaved?(): void }) {
  const appsFlyer = server?.provider === "appsflyer" || preset === "appsflyer";
  const figma = server?.provider === "figma-desktop" || preset === "figma";
  const provider = appsFlyer ? "appsflyer" : figma ? "figma-desktop" : undefined;
  const [name, setName] = useState(server?.name ?? provider ?? "");
  const [json, setJson] = useState(server && !provider ? JSON.stringify(server.spec, null, 2) : "");
  const [token, setToken] = useState(server?.spec.headers?.Authorization ? MCP_SECRET_MASK : "");
  const [note, setNote] = useState(server?.note ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const value = token.trim();
      const found = appsFlyer ? [{ name: "appsflyer", spec: { type: "http" as const, url: APPSFLYER_ENDPOINT, headers: { Authorization: value && value !== MCP_SECRET_MASK ? `Bearer ${value}` : value } } }]
        : figma ? [{ name: "figma-desktop", spec: FIGMA_DESKTOP }] : parsePasted(json);
      if (server) {
        if (found.length !== 1) throw new Error("编辑时只能放一个 MCP 的配置");
        await call(link, "PATCH /api/mcp/servers/:id", { id: server.id }, { name: name.trim(), spec: found[0]!.spec, note });
      } else {
        // Several servers pasted at once (a whole mcpServers block): each under its own name.
        if (found.length > 1 && name.trim()) throw new Error("粘贴了好几个 MCP：名字留空，各用 JSON 里的名字");
        for (const f of found) {
          const n = found.length === 1 ? name.trim() || f.name : f.name;
          if (!n) throw new Error("给它起个名字（英文字母、数字、_ 和 -）");
          await call(link, "POST /api/mcp/servers", {}, { name: n, spec: f.spec, ...(note ? { note } : {}), ...(workspaceId ? { workspaceId } : {}), ...(provider ? { provider } : {}) });
        }
      }
      onDone();
      onSaved?.();
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : err instanceof SyntaxError ? `JSON 格式不对：${err.message}` : err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mcp-form" data-testid="mcp-form">
      {appsFlyer ? (
        <>
          <label className="stack-field">
            AppsFlyer MCP Token
            <input className="field" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} data-testid="mcp-appsflyer-token" />
          </label>
          <span className="settings-hint">在 AppsFlyer 的 Security Center → AppsFlyer Tokens 生成 MCP Token。查询使用游戏工作台绑定的 App ID，令牌保存在系统凭据管理器。</span>
        </>
      ) : figma ? (
        <span className="settings-hint">在 Figma 桌面端打开游戏工作台绑定的文件，在开发模式中启用桌面 MCP。检查连接可查看支持限定文件的读取工具。</span>
      ) : (
        <>
          <label className="stack-field">
            名字{server ? "" : "（粘贴的 JSON 里带名字时可以留空）"}
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 figma" data-testid="mcp-form-name" />
          </label>
          <label className="stack-field">
            配置（MCP 文档里给的 JSON，和 Claude Code 的 mcpServers 一样）
            <textarea className="field" value={json} onChange={(e) => setJson(e.target.value)} placeholder={EXAMPLE} spellCheck={false} data-testid="mcp-form-json" />
          </label>
        </>
      )}
      {server && !figma && <span className="settings-hint">保留 {MCP_SECRET_MASK} 即沿用已保存的密钥。</span>}
      {workspaceId && !provider && <span className="settings-hint">将密钥写在 headers 或 env 中。自定义项目连接用于 Claude 和 DeepSeek，Codex 的共享进程使用全局连接。</span>}
      <label className="stack-field">
        备注（可以留空）
        <input className="field" value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：生图，用公司的账号" />
      </label>
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" onClick={onDone} disabled={busy}>
          取消
        </button>
        <button type="button" className="btn-primary small" onClick={() => void save()} disabled={busy || (!provider && !json.trim()) || (appsFlyer && !token.trim())} data-testid="mcp-form-save">
          {onSaved ? "保存并连接" : "保存"}
        </button>
      </div>
    </div>
  );
}
