import { useCallback, useEffect, useState } from "react";
import type { McpFigmaSelection, McpProjectState, StudioMcpServer, Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { ChoiceChips, EntryLine, useMcpChanges } from "./shared.js";
import { ServerForm } from "./ServerForm.js";

/**
 * 编辑项目 → MCP (2026-11-04): which MCP servers this project's sessions get — each follows the global choice (设置 →
 * MCP) unless turned on or off here; the project's own .mcp.json and ~/.claude.json entry are listed too. Saved at once.
 */
export function ProjectMcp({ link, workspace }: { link: HostLink; workspace: Workspace }) {
  const [state, setState] = useState<McpProjectState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<StudioMcpServer | "custom" | "figma" | "appsflyer" | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [selection, setSelection] = useState<McpFigmaSelection | null>(null);
  const reload = useCallback(() => {
    call(link, "GET /api/mcp/projects/:id", { id: workspace.id })
      .then(setState)
      .catch((err: unknown) => setError(err instanceof HostApiError ? err.message : String(err)));
  }, [link, workspace.id]);
  useEffect(reload, [reload]);
  useEffect(() => { setEditing(null); setChecking(null); setSelection(null); }, [workspace.id]);
  useMcpChanges(reload);

  async function choose(name: string, choice: boolean | null) {
    setBusy(true);
    setError(null);
    try {
      setState(await call(link, "PUT /api/mcp/projects/:id", { id: workspace.id }, { choices: { [name]: choice } }));
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function check(id: string) {
    setChecking(id);
    setError(null);
    try {
      await call(link, "POST /api/mcp/projects/:id/check", { id: workspace.id }, { serverId: id });
      reload();
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setChecking(null);
    }
  }

  async function remove(id: string, name: string) {
    if (!window.confirm(`删除项目连接「${name}」？`)) return;
    setBusy(true);
    setError(null);
    try {
      await call(link, "DELETE /api/mcp/servers/:id", { id });
      reload();
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function readSelection() {
    setBusy(true);
    setError(null);
    setSelection(null);
    try {
      const { figmaUrl } = await call(link, "GET /api/workspaces/:id/game", { id: workspace.id });
      if (!figmaUrl) {
        setError("请先在游戏工作台绑定 Figma 文件链接");
        return;
      }
      if (!window.confirm(`项目绑定 ${figmaUrl}\n\n请先在 Figma 桌面应用打开这个文件并选中页面或图层。Studio 无法确认当前选区属于绑定文件。读取当前选区？`)) return;
      setSelection(await call(link, "POST /api/mcp/projects/:id/figma-selection", { id: workspace.id }, { figmaUrl }));
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack-field" data-testid="edit-project-mcp">
      <span>MCP</span>
      <span className="settings-hint">添加仅在这个项目启用的连接，或调整从全局设置继承的开关。</span>
      {state && editing === null && (
        <div className="mcp-actions">
          <button type="button" className="btn-ghost small" onClick={() => setEditing("custom")} disabled={busy}>添加项目 MCP</button>
          {!state.servers?.some((s) => s.provider === "appsflyer") && <button type="button" className="btn-ghost small" onClick={() => setEditing("appsflyer")} disabled={busy}>添加 AppsFlyer 只读连接</button>}
          {!state.servers?.some((s) => s.provider === "figma-desktop") && <button type="button" className="btn-ghost small" onClick={() => setEditing("figma")} disabled={busy}>添加 Figma 桌面只读连接</button>}
        </div>
      )}
      {typeof editing === "string" && <ServerForm link={link} workspaceId={workspace.id} {...(editing === "custom" ? {} : { preset: editing })} onDone={() => { setEditing(null); reload(); }} />}
      <div className="edit-project-mcp mcp-list">
        {!state && !error && <span className="settings-hint">正在读取…</span>}
        {state && state.entries.length === 0 && <span className="settings-hint">没有连接。</span>}
        {state?.entries.map((e) => {
          const owned = state.servers?.find((s) => s.id === e.serverId);
          if (owned && typeof editing === "object" && editing?.id === owned.id) return <ServerForm key={owned.id} link={link} server={owned} workspaceId={workspace.id} onDone={() => { setEditing(null); reload(); }} />;
          return (
            <EntryLine key={e.name} entry={e}>
              <span className="mcp-actions">
                <ChoiceChips entry={e} aboveLabel={owned ? "默认" : "全局"} disabled={busy} onChange={(c) => void choose(e.name, c)} />
                {owned?.provider && <button type="button" className="btn-ghost small" disabled={checking !== null || busy} onClick={() => void check(owned.id)}>{checking === owned.id ? "正在检查…" : "检查连接"}</button>}
                {owned?.provider === "figma-desktop" && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void readSelection()}>读取当前 Figma 选区</button>}
                {owned && <button type="button" className="btn-ghost small" disabled={editing !== null || busy} onClick={() => setEditing(owned)}>编辑</button>}
                {owned && <button type="button" className="btn-ghost small" disabled={editing !== null || busy} onClick={() => void remove(owned.id, owned.name)}>删除</button>}
              </span>
            </EntryLine>
          );
        })}
      </div>
      {selection && (
        <div className="mcp-form">
          <div className="settings-row"><strong>Figma 桌面当前选区</strong><span className="spacer" /><button type="button" className="btn-ghost small" onClick={() => setSelection(null)}>关闭</button></div>
          <span className="settings-hint">项目绑定 {selection.figmaUrl}。Studio 无法核对选区是否属于此文件。</span>
          <pre className="mcp-selection">{selection.text}</pre>
          {selection.truncated && <span className="settings-hint">选区文本过长，仅显示前 16,000 个字符。</span>}
        </div>
      )}
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
