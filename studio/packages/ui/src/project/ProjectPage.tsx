import { useMemo } from "react";
import { isCommon, type Workspace } from "@amo-studio/protocol";
import { GameProjectContent } from "../board/GameProjectContent.js";
import { KindIcon } from "../board/KindIcon.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import { ProjectMcp } from "../mcp/ProjectMcp.js";
import { PROJECT_SECTIONS, type ProjectSection, type ViewContext, type ViewDef } from "../shell/views.js";
import { projectThreads } from "./threads.js";
import "./project.css";

const labels: Record<ProjectSection, string> = {
  sessions: "会话",
  build: "Android 构建",
  settings: "市场与配置",
  tables: "本地化与数值表",
  mcp: "MCP",
};

function ProjectPage({ workspace, section, link, state, setView }: Pick<ViewContext, "link" | "state" | "setView"> & { workspace: Workspace; section: ProjectSection }) {
  const threads = useMemo(() => projectThreads(workspace.id, state.tasks, state.sessions), [workspace.id, state.tasks, state.sessions]);
  const profileLabels = useMemo(() => new Map(state.profiles.map((profile) => [profile.id, profile.label])), [state.profiles]);

  return (
    <section className="project-page" aria-labelledby="project-page-title" data-testid="project-page">
      <div className="project-frame">
        <header className="project-heading">
          <div className="project-identity">
            <span className="project-symbol"><KindIcon kind="workspace" /></span>
            <div className="project-title-block">
              <h1 id="project-page-title">{workspace.name}</h1>
              <code title={workspace.path}>{workspace.path}</code>
            </div>
          </div>
          <button type="button" className="btn-primary project-create" onClick={() => setView({ kind: "home", workspaceId: workspace.id })} data-testid="project-new-thread">+ 新会话</button>
        </header>
        {workspace.description && <p className="project-description">{workspace.description}</p>}
        <nav className="project-sections" aria-label="项目工作台">
          {PROJECT_SECTIONS.map((item) => (
            <button key={item} type="button" className="project-section" aria-current={item === section ? "page" : undefined}
              onClick={() => setView({ kind: "project", workspaceId: workspace.id, section: item })}>{labels[item]}</button>
          ))}
        </nav>

        {section === "sessions" && (
          threads.length ? (
            <ul className="project-thread-list" aria-label="项目会话" data-testid="project-thread-list">
              {threads.map(({ task, session }) => {
                const look = SESSION_LOOK[session.status];
                const title = session.title || task?.title || "未命名会话";
                const kind = session.forkOf || session.kind === "fork" ? "分支" : session.kind === "sub" ? "子会话" : "";
                const detail = [task?.title !== title ? task?.title : "", kind, profileLabels.get(session.profileId)].filter(Boolean).join(" · ");
                return (
                  <li key={session.id}>
                    <button type="button" className="project-thread" data-testid="project-thread" data-session-id={session.id} onClick={() => setView({ kind: "thread", workspaceId: workspace.id, sessionId: session.id })}>
                      <span className="project-thread-main">
                        <strong>{title}</strong>
                        {detail && <span className="project-thread-detail">{detail}</span>}
                      </span>
                      <span className="project-thread-state"><i aria-hidden="true" style={{ background: look.dot }} /><span>{look.label}</span></span>
                      <time dateTime={session.updatedAt} title={new Date(session.updatedAt).toLocaleString()}>{relativeTime(session.updatedAt)}</time>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : <p className="project-empty" data-testid="project-threads-empty">这个项目还没有会话。</p>
        )}
        {section === "mcp" && <ProjectMcp link={link} workspace={workspace} onOpenBindings={() => setView({ kind: "project", workspaceId: workspace.id, section: "settings" })} />}
        {section !== "sessions" && section !== "mcp" && <GameProjectContent link={link} workspace={workspace} section={section} />}
      </div>

    </section>
  );
}

export const projectView: ViewDef<"project"> = {
  kind: "project",
  tab: { label: "项目", open: (scope) => scope.kind === "workspace" ? { kind: "project", workspaceId: scope.id } : null },
  render: (view, { link, state, setView }) => {
    const workspace = state.workspaces.find((w) => w.id === view.workspaceId && !w.archivedAt && !isCommon(w));
    if (!workspace) return <div className="placeholder">项目已归档或不可用。</div>;
    return <ProjectPage key={workspace.id} link={link} workspace={workspace} section={view.section ?? "sessions"} state={state} setView={setView} />;
  },
};
