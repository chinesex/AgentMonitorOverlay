import { useMemo, useState, type ReactNode } from "react";
import { projectWorkspaces, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { KindIcon } from "../board/KindIcon.js";
import { UsageFooter } from "../board/UsageFooter.js";
import { call, type HostLink } from "../host/client.js";
import { pickFolder } from "../lib/profiles.js";
import { SESSION_LOOK } from "../lib/status.js";
import { useStoredIds } from "../lib/storedIds.js";
import type { ProjectSection, View } from "../shell/views.js";
import { projectThreads } from "./threads.js";
import "./workspace-shell.css";

interface Props {
  link: HostLink;
  live: boolean;
  tasks: readonly Task[];
  sessions: readonly Session[];
  workspaces: readonly Workspace[];
  view: View;
  workspaceId?: string;
  search: ReactNode;
  onView(view: View): void;
  onSettings(): void;
}

const tools: readonly [ProjectSection, string][] = [["build", "构建"], ["settings", "市场"], ["tables", "表格"], ["mcp", "MCP"]];

function byWorkspace<T extends { workspaceId: string }>(records: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const record of records) {
    const group = groups.get(record.workspaceId);
    if (group) group.push(record);
    else groups.set(record.workspaceId, [record]);
  }
  return groups;
}

export function ProjectSidebar({ link, live, tasks, sessions, workspaces, view, workspaceId, search, onView, onSettings }: Props) {
  const projects = useMemo(() => projectWorkspaces(workspaces), [workspaces]);
  const groups = useMemo(() => {
    const scopedTasks = byWorkspace(tasks);
    const scopedSessions = byWorkspace(sessions);
    return projects.map((workspace) => ({ workspace, threads: projectThreads(workspace.id, scopedTasks.get(workspace.id) ?? [], scopedSessions.get(workspace.id) ?? []) }));
  }, [projects, tasks, sessions]);
  const folded = useStoredIds("amo.workspaceProjectsFolded");
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const activeProject = projects.find((project) => project.id === workspaceId);
  const draftProject = activeProject ?? projects[0];

  async function register(directory: string) {
    const value = directory.trim();
    if (!value || busy) return;
    setBusy(true);
    setError("");
    try {
      const workspace = await call(link, "POST /api/workspaces", {}, { path: value });
      setPath("");
      setAdding(false);
      onView({ kind: "home", workspaceId: workspace.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <nav className="workspace-nav" aria-label="项目与会话" data-testid="workspace-sidebar">
      <div className="workspace-nav-start">
        <button type="button" className="btn-primary workspace-nav-create" data-testid="workspace-new-thread" onClick={() => onView({ kind: "home", ...(draftProject ? { workspaceId: draftProject.id } : {}) })}>
          <span aria-hidden="true">+</span> 新会话
        </button>
        {search}
      </div>
      <div className="workspace-nav-scroll">
        <div className="workspace-project-heading"><span>项目</span><button type="button" className="workspace-nav-icon" aria-label="添加项目" title="添加项目" onClick={() => { setAdding(!adding); setError(""); }} disabled={busy}>+</button></div>
        {adding && (
          <form className="workspace-nav-register" onSubmit={(event) => { event.preventDefault(); void register(path); }}>
            {window.amo?.pickDirectory && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void pickFolder().then((folder) => { if (folder) void register(folder); })}>选择文件夹…</button>}
            <input autoFocus className="field" value={path} onChange={(event) => setPath(event.target.value)} aria-label="项目路径" placeholder="项目文件夹路径" />
            {error && <span className="form-error" role="alert">{error}</span>}
            <div className="settings-row"><button type="submit" className="btn-primary small" disabled={busy || !path.trim()}>登记</button><button type="button" className="btn-ghost small" onClick={() => setAdding(false)} disabled={busy}>取消</button></div>
          </form>
        )}
        {groups.map(({ workspace, threads }) => {
          const open = !folded.has(workspace.id);
          const active = workspace.id === activeProject?.id;
          const projectContent = `workspace-threads-${workspace.id}`;
          return (
            <div className="workspace-nav-project" key={workspace.id}>
              <div className="workspace-project-row" data-active={active || undefined}>
                <button type="button" className="workspace-project-toggle" aria-expanded={open} aria-controls={open ? projectContent : undefined} aria-label={`${open ? "折叠" : "展开"} ${workspace.name}`} onClick={() => folded.toggle(workspace.id)}>
                  <span aria-hidden="true">›</span>
                </button>
                <button type="button" className="workspace-project-link" aria-current={view.kind === "project" && active ? "page" : undefined} title={workspace.path} data-testid={`scope-ws-${workspace.name}`} onClick={() => { if (!open) folded.toggle(workspace.id); onView({ kind: "project", workspaceId: workspace.id }); }}>
                  <KindIcon kind="workspace" /><span>{workspace.name}</span>
                </button>
                <button type="button" className="workspace-nav-icon workspace-project-add" aria-label={`在 ${workspace.name} 新建会话`} title="在此项目新建会话" onClick={() => onView({ kind: "home", workspaceId: workspace.id })}>+</button>
              </div>
              {open && (
                <ul className="workspace-thread-list" aria-label={`${workspace.name} 的会话`} id={projectContent}>
                  {threads.map(({ task, session }) => {
                    const title = session.title || task?.title || "未命名会话";
                    const activeThread = view.kind === "thread" && view.sessionId === session.id && view.workspaceId === workspace.id;
                    const status = SESSION_LOOK[session.status];
                    return (
                      <li key={session.id}>
                        <button type="button" className="workspace-thread-link" aria-current={activeThread ? "page" : undefined} title={`${title} · ${status.label}`} data-testid="workspace-thread" data-session-id={session.id} onClick={() => onView({ kind: "thread", workspaceId: workspace.id, sessionId: session.id })}>
                          <span className="workspace-thread-name">{title}</span>
                          {(session.forkOf || session.kind === "fork") && <span className="workspace-thread-kind">分支</span>}
                          <span className="workspace-thread-dot" style={{ background: status.dot }} aria-label={status.label} />
                        </button>
                      </li>
                    );
                  })}
                  {!threads.length && <li className="workspace-thread-empty">暂无会话</li>}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      <div className="workspace-nav-tools">
        {activeProject && <div className="workspace-project-tools" aria-label={`${activeProject.name} 的项目工具`}>
          {tools.map(([section, label]) => <button type="button" key={section} aria-label={`项目${label}`} aria-current={view.kind === "project" && view.section === section ? "page" : undefined} onClick={() => onView({ kind: "project", workspaceId: activeProject.id, section })}>{label}</button>)}
        </div>}
        <div className="workspace-tools-links"><button type="button" onClick={() => onView({ kind: "board" })}><KindIcon kind="workspace" />看板</button><button type="button" onClick={() => onView({ kind: "canvas" })}><KindIcon kind="topic" />画布</button></div>
      </div>
      <UsageFooter link={link} live={live} sessions={sessions} />
      <div className="workspace-nav-footer"><button type="button" className="btn-ghost small" onClick={onSettings}>设置</button></div>
    </nav>
  );
}
