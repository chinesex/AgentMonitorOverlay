import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { GameProjectSettings, McpAppsFlyerApp, McpEntry, McpFigmaSelection, McpProjectState, McpProviderAuthStatus, StudioMcpServer, Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { CredentialLink } from "../settings/CredentialsSection.js";
import { ChoiceChips, EntryLine, McpStatus, useMcpChanges } from "./shared.js";
import { ServerForm } from "./ServerForm.js";

type Provider = NonNullable<StudioMcpServer["provider"]>;
type Props = { link: HostLink; workspace: Workspace; onOpenBindings?(): void };
const FIGMA_HELP = "https://developers.figma.com/docs/figma-mcp-server/local-server-installation/";
const APPSFLYER_HELP = "https://support.appsflyer.com/hc/en-us/articles/360004562377-Managing-AppsFlyer-tokens";
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

export function ProjectMcp(props: Props) {
  return <ProjectConnections key={props.workspace.id} {...props} />;
}

function ProjectConnections({ link, workspace, onOpenBindings }: Props) {
  const id = workspace.id;
  const [state, setState] = useState<McpProjectState | null>(null);
  const [bindings, setBindings] = useState<GameProjectSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<StudioMcpServer | "custom" | "appsflyer" | null>(null);
  const [connecting, setConnecting] = useState<Provider | null>(null);
  const [selection, setSelection] = useState<McpFigmaSelection | null>(null);
  const [auth, setAuth] = useState<McpProviderAuthStatus | null>(null);
  const [apps, setApps] = useState<McpAppsFlyerApp[] | null>(null);
  const [chosenApp, setChosenApp] = useState("");
  const [findingApps, setFindingApps] = useState(false);

  const figma = state?.entries.find((e) => e.provider === "figma-desktop");
  const appsFlyer = state?.entries.find((e) => e.provider === "appsflyer");
  const appsServer = state?.servers?.find((s) => s.provider === "appsflyer");
  const waiting = auth?.status === "waiting";
  const unavailable = state === null || busy || connecting !== null || !!workspace.archivedAt;

  const reload = useCallback(() => {
    void call(link, "GET /api/mcp/projects/:id", { id }).then(setState).catch((err: unknown) => setError(errorText(err)));
  }, [link, id]);
  useEffect(reload, [reload]);
  useMcpChanges(reload);
  useEffect(() => {
    let active = true;
    void call(link, "GET /api/workspaces/:id/game", { id }).then((next) => { if (active) setBindings(next); }).catch((err: unknown) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [link, id]);

  const loadApps = useCallback(async () => {
    setFindingApps(true);
    try {
      const next = await call(link, "GET /api/mcp/projects/:id/appsflyer/apps", { id });
      setApps(next);
      setChosenApp(next.length === 1 ? next[0]!.id : "");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setFindingApps(false);
    }
  }, [link, id]);

  // Resume a pending authorization if the person leaves this tab while the browser is open.
  const hasAppsFlyer = !!appsFlyer;
  useEffect(() => {
    if (!hasAppsFlyer) return;
    let active = true;
    void call(link, "GET /api/mcp/projects/:id/appsflyer/login", { id }).then((next) => {
      if (active) setAuth((previous) => previous ?? next);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [hasAppsFlyer, link, id]);

  useEffect(() => {
    if (!waiting || connecting === "appsflyer") return;
    let active = true;
    let timer = window.setTimeout(poll, 1_500);
    async function poll() {
      try {
        const next = await call(link, "GET /api/mcp/projects/:id/appsflyer/login", { id });
        if (!active) return;
        setAuth((previous) => next.status === "waiting" ? { ...next, authorizationUrl: next.authorizationUrl ?? previous?.authorizationUrl } : next);
        if (next.status === "connected") {
          reload();
          void loadApps();
          return;
        }
        if (next.status !== "waiting") return;
      } catch {
        // Leave the browser link visible if the Host is temporarily away.
      }
      if (active) timer = window.setTimeout(poll, 1_500);
    }
    return () => { active = false; window.clearTimeout(timer); };
  }, [connecting, link, id, waiting, loadApps, reload]);

  async function connect(provider: Provider, signIn = true) {
    setConnecting(provider);
    setError(null);
    if (provider === "appsflyer") {
      setAuth(null);
      setApps(null);
    }
    try {
      const next = await call(link, "POST /api/mcp/projects/:id/connect", { id }, { provider });
      setState(next);
      if (provider !== "appsflyer") return;
      const status = next.entries.find((e) => e.provider === provider)?.status?.status;
      if (status === "connected") await loadApps();
      if (status === "needs-auth" && signIn) {
        const login = await call(link, "POST /api/mcp/projects/:id/appsflyer/login", { id });
        setAuth(login);
        if (login.status === "waiting" && login.authorizationUrl) void window.amo?.openExternal?.(login.authorizationUrl).catch(() => setError("未能打开浏览器，请点击「打开授权页」。"));
        if (login.status === "connected") { reload(); await loadApps(); }
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setConnecting(null);
    }
  }

  async function cancelLogin() {
    setConnecting("appsflyer");
    setError(null);
    try {
      setAuth(await call(link, "DELETE /api/mcp/projects/:id/appsflyer/login", { id }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setConnecting(null);
    }
  }

  async function bindApp() {
    setBusy(true);
    setError(null);
    try {
      setState(await call(link, "PUT /api/mcp/projects/:id/appsflyer/app", { id }, { appId: chosenApp }));
      setBindings((previous) => previous && { ...previous, appsFlyerAppId: chosenApp });
      setApps(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function choose(name: string, choice: boolean | null) {
    setBusy(true);
    setError(null);
    try {
      setState(await call(link, "PUT /api/mcp/projects/:id", { id }, { choices: { [name]: choice } }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(serverId: string, name: string) {
    if (!window.confirm(`删除项目连接「${name}」？`)) return;
    setBusy(true);
    setError(null);
    try {
      await call(link, "DELETE /api/mcp/servers/:id", { id: serverId });
      if (name === appsFlyer?.name) { setAuth(null); setApps(null); }
      if (name === figma?.name) setSelection(null);
      reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function readSelection() {
    const figmaUrl = bindings?.figmaUrl;
    if (!figmaUrl || !window.confirm(`项目绑定 ${figmaUrl}\n\n请先在 Figma 桌面应用打开这个文件并选中页面或图层。Studio 无法确认当前选区属于绑定文件。读取当前选区？`)) return;
    setBusy(true);
    setError(null);
    setSelection(null);
    try {
      setSelection(await call(link, "POST /api/mcp/projects/:id/figma-selection", { id }, { figmaUrl }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const finishEdit = () => { setEditing(null); reload(); };
  const openError = () => setError("未能打开系统浏览器。");
  const figmaConnected = figma?.status?.status === "connected";
  const appsConnected = appsFlyer?.status?.status === "connected" || auth?.status === "connected";
  const appId = bindings?.appsFlyerAppId;
  const existing = state?.entries.filter((entry) => !entry.provider) ?? [];

  function controls(entry: McpEntry) {
    return (
      <div className="mcp-actions">
        <ChoiceChips entry={entry} aboveLabel="默认" disabled={unavailable} onChange={(choice) => void choose(entry.name, choice)} />
        {entry.serverId && <button type="button" className="btn-ghost small" disabled={unavailable || waiting} onClick={() => void remove(entry.serverId!, entry.name)}>移除连接</button>}
      </div>
    );
  }

  return (
    <div className="stack-field" data-testid="edit-project-mcp">
      <span className="mcp-heading">MCP</span>
      <div className="mcp-project-providers">
        <ProviderCard title="Figma 桌面" provider="figma-desktop" entry={figma}>
          <div className="settings-row">
            <button type="button" className={figma?.on ? "btn-ghost small" : "btn-primary small"} disabled={unavailable} onClick={() => void connect("figma-desktop")}>{connecting === "figma-desktop" ? "正在连接…" : !figma ? "连接 Figma 桌面" : figma.on ? "重新检测 Figma" : "启用并连接 Figma"}</button>
            {!figmaConnected && <CredentialLink href={FIGMA_HELP} onOpenError={openError}>启用桌面 MCP</CredentialLink>}
            {figmaConnected && bindings?.figmaUrl && <button type="button" className="btn-ghost small" disabled={unavailable} onClick={() => void readSelection()}>读取当前 Figma 选区</button>}
          </div>
          <div className="settings-row">
            <span className="settings-hint mcp-binding" title={bindings?.figmaUrl}>{bindings?.figmaUrl ? `项目绑定 ${bindings.figmaUrl}` : bindings ? "尚未绑定 Figma 文件" : "正在读取项目绑定…"}</span>
            {onOpenBindings && <button type="button" className="link-btn" onClick={onOpenBindings}>{bindings?.figmaUrl ? "更换绑定" : "绑定文件"}</button>}
          </div>
          {figma && controls(figma)}
        </ProviderCard>
        <ProviderCard title="AppsFlyer" provider="appsflyer" entry={appsFlyer} authorizing={waiting}>
          <div className="settings-row">
            {waiting ? (
              <>
                <span className="settings-hint" role="status">等待浏览器授权…</span>
                {auth?.authorizationUrl && <CredentialLink href={auth.authorizationUrl} onOpenError={openError}>打开授权页</CredentialLink>}
                <button type="button" className="btn-ghost small" disabled={!!connecting} onClick={() => void cancelLogin()}>取消授权</button>
              </>
            ) : (
              <>
                <button type="button" className={appsConnected && appsFlyer?.on ? "btn-ghost small" : "btn-primary small"} disabled={unavailable} onClick={() => void connect("appsflyer")}>{connecting === "appsflyer" ? "正在连接…" : appsFlyer?.on === false ? "启用并连接 AppsFlyer" : appsConnected ? "重新检测 AppsFlyer" : "连接 AppsFlyer"}</button>
                {appsFlyer && <button type="button" className="link-btn" disabled={unavailable || !!editing} onClick={() => setEditing(appsServer ?? "appsflyer")}>使用 MCP Token</button>}
                {appsConnected && apps === null && <button type="button" className="btn-ghost small" disabled={unavailable || findingApps} onClick={() => { setError(null); void loadApps(); }}>{findingApps ? "正在读取应用…" : "选择应用"}</button>}
              </>
            )}
          </div>
          {auth?.message && <span className={auth.status === "error" ? "form-error" : "settings-hint"} role={auth.status === "error" ? "alert" : undefined}>{auth.message}</span>}
          <span className="settings-hint">{appId ? `已绑定 ${appId}` : bindings ? "尚未绑定 AppsFlyer 应用" : "正在读取项目绑定…"}</span>
          {apps?.length ? (
            <div className="settings-row">
              <select className="field" aria-label="AppsFlyer 应用" value={chosenApp} onChange={(e) => setChosenApp(e.target.value)} disabled={busy}>
                <option value="">选择已授权的应用</option>
                {apps.map((app) => <option key={app.id} value={app.id}>{app.name === app.id ? app.id : `${app.name} · ${app.id}`}{app.platform ? ` · ${app.platform}` : ""}</option>)}
              </select>
              <button type="button" className="btn-primary small" disabled={unavailable || !chosenApp || chosenApp === appId} onClick={() => void bindApp()}>绑定应用</button>
              <button type="button" className="btn-ghost small" disabled={busy} onClick={() => setApps(null)}>关闭列表</button>
            </div>
          ) : apps && <span className="settings-hint">AppsFlyer 没有返回已授权的应用。</span>}
          {appsFlyer && controls(appsFlyer)}
          {(editing === "appsflyer" || typeof editing === "object" && editing?.provider === "appsflyer") && (
            <>
              <CredentialLink href={APPSFLYER_HELP} onOpenError={openError}>如何获取官方 MCP Token</CredentialLink>
              <ServerForm link={link} workspaceId={id} preset="appsflyer" server={typeof editing === "object" ? editing ?? undefined : undefined} onDone={finishEdit} onSaved={() => void connect("appsflyer", false)} />
            </>
          )}
        </ProviderCard>
      </div>
      <div className="mcp-actions">
        <button type="button" className="btn-ghost small" disabled={unavailable || !!editing} onClick={() => setEditing("custom")}>高级 · 添加自定义 MCP</button>
      </div>
      {editing === "custom" && <ServerForm link={link} workspaceId={id} onDone={finishEdit} />}
      {existing.length > 0 && (
        <div className="edit-project-mcp mcp-list">
          {existing.map((entry) => {
            const server = state?.servers?.find((s) => s.id === entry.serverId);
            if (server && typeof editing === "object" && editing?.id === server.id) return <ServerForm key={server.id} link={link} server={server} workspaceId={id} onDone={finishEdit} />;
            return (
              <EntryLine key={entry.name} entry={entry}>
                <span className="mcp-actions">
                  <ChoiceChips entry={entry} aboveLabel={server ? "默认" : "全局"} disabled={unavailable} onChange={(choice) => void choose(entry.name, choice)} />
                  {server && <button type="button" className="btn-ghost small" disabled={!!editing || unavailable} onClick={() => setEditing(server)}>编辑</button>}
                  {server && <button type="button" className="btn-ghost small" disabled={!!editing || unavailable} onClick={() => void remove(server.id, server.name)}>删除</button>}
                </span>
              </EntryLine>
            );
          })}
        </div>
      )}
      {selection && (
        <div className="mcp-form">
          <div className="settings-row"><strong>Figma 桌面当前选区</strong><span className="spacer" /><button type="button" className="btn-ghost small" onClick={() => setSelection(null)}>关闭</button></div>
          <span className="settings-hint">项目绑定 {selection.figmaUrl}。Studio 无法核对选区是否属于此文件。</span>
          <pre className="mcp-selection">{selection.text}</pre>
          {selection.truncated && <span className="settings-hint">选区文本过长，仅显示前 16,000 个字符。</span>}
        </div>
      )}
      {!state && !error && <span className="settings-hint">正在读取项目连接…</span>}
      {error && <span className="form-error" role="alert">{error}</span>}
    </div>
  );
}

function ProviderCard({ title, provider, entry, authorizing = false, children }: { title: string; provider: Provider; entry: McpEntry | undefined; authorizing?: boolean; children: ReactNode }) {
  return (
    <section className="mcp-provider" aria-label={title} data-testid={`mcp-provider-${provider}`}>
      <div className="settings-row"><strong>{title}</strong><span className="settings-hint">项目 · 只读</span><span className="spacer" />{!authorizing && (entry?.status ? <McpStatus status={entry.status} /> : <span className="settings-hint">未连接</span>)}</div>
      {!authorizing && entry?.status?.error && <span className="form-error">{entry.status.error}</span>}
      {entry?.status?.detail && <span className="settings-hint">{entry.status.detail}</span>}
      {!!entry?.status?.tools?.length && <span className="settings-hint">可用工具 {entry.status.tools.join("、")}</span>}
      {children}
    </section>
  );
}
