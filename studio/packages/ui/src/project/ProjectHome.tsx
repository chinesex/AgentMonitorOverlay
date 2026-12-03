import { useEffect, useRef, useState } from "react";
import { projectWorkspaces, type NewSessionInput, type Workspace } from "@amo-studio/protocol";
import { call } from "../host/client.js";
import { pickFolder } from "../lib/profiles.js";
import type { ViewContext, ViewDef } from "../shell/views.js";
import { NewSessionForm } from "../task/NewSessionDialog.js";
import { writeSessionDraft } from "../task/sessionDraft.js";
import "./project.css";

function AddFirstProject({ link, setView }: Pick<ViewContext, "link" | "setView">) {
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function add(path: string) {
    if (!path.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const project = await call(link, "POST /api/workspaces", {}, { path: path.trim() });
      setView({ kind: "home", workspaceId: project.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="workspace-first-project" onSubmit={(event) => { event.preventDefault(); void add(path); }}>
      <h1>打开项目</h1>
      <label className="stack-field">工程目录<input className="field" value={path} onChange={(event) => setPath(event.target.value)} placeholder="选择文件夹或输入路径" /></label>
      <div className="fork-actions">
        <button type="button" className="btn-ghost" disabled={busy} onClick={() => void pickFolder().then((folder) => { if (folder) setPath(folder); })}>选择文件夹</button>
        <button type="submit" className="btn-primary" disabled={!path.trim() || busy}>添加项目</button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  );
}

function ProjectDraft({ link, workspace, state, setView }: Pick<ViewContext, "link" | "state" | "setView"> & { workspace: Workspace }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const submitting = useRef(false);
  const draftKey = `project:${workspace.id}`;
  // The response and the shell event can arrive in either order. Route once the authoritative project state can render it.
  useEffect(() => {
    if (created && state.sessions.some((session) => session.id === created && session.workspaceId === workspace.id)) {
      setView({ kind: "thread", workspaceId: workspace.id, sessionId: created });
    }
  }, [created, workspace.id, state.sessions, setView]);

  async function create(input: NewSessionInput) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const { session } = await call(link, "POST /api/workspaces/:id/threads", { id: workspace.id }, input);
      writeSessionDraft(draftKey, "");
      setCreated(session.id);
    } catch (err) {
      submitting.current = false;
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="workspace-draft" data-testid="project-draft">
      <NewSessionForm link={link} workspace={workspace} profiles={state.profiles} busy={busy} error={error} inline draftKey={draftKey} onClose={() => setView({ kind: "project", workspaceId: workspace.id })} onStart={(input) => void create(input)} />
      {created && <span role="status">正在打开会话…</span>}
    </div>
  );
}

export const homeView: ViewDef<"home"> = {
  kind: "home",
  render(view, { link, state, setView }) {
    const projects = projectWorkspaces(state.workspaces);
    const workspace = projects.find((item) => item.id === view.workspaceId) ?? projects[0];
    return (
      <section className="workspace-home" data-testid="workspace-home">
        {workspace ? (
          <div className="workspace-home-frame">
            <header className="workspace-home-head">
              <h1>新会话</h1>
              <label className="workspace-project-picker">项目<select className="field" aria-label="会话项目" value={workspace.id} onChange={(event) => setView({ kind: "home", workspaceId: event.target.value })}>
                {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select></label>
            </header>
            <ProjectDraft key={workspace.id} link={link} workspace={workspace} state={state} setView={setView} />
          </div>
        ) : <AddFirstProject link={link} setView={setView} />}
      </section>
    );
  },
};
