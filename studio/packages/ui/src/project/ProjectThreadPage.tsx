import { useEffect, useMemo, useState } from "react";
import { isCommon, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { FilePreview } from "../files/FilePreview.js";
import type { PreviewTarget } from "../files/FileLinks.js";
import { call } from "../host/client.js";
import { sessionModelName, useProfileChoices } from "../lib/choices.js";
import { shortModel } from "../lib/profiles.js";
import { showToast } from "../lib/toast.js";
import { useSettings } from "../settings/useSettings.js";
import type { View, ViewContext, ViewDef } from "../shell/views.js";
import { ForkDialog } from "../task/ForkDialog.js";
import { revealRow } from "../task/revealRow.js";
import { SessionBanners, SessionHead } from "../task/SessionHead.js";
import { SessionThread, useSessionData } from "../task/SessionThread.js";
import { commandInProgress, useThreadCommands } from "./useThreadCommands.js";

type ThreadView = Extract<View, { kind: "thread" }>;

function ProjectThreadPage({ link, state, data, setView, session, workspace, task, view }: Pick<ViewContext, "link" | "state" | "data" | "setView"> & { session: Session; workspace: Workspace; task: Task | null; view: ThreadView }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [fork, setFork] = useState<{ turnId?: string } | null>(null);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [failedDraft, setFailedDraft] = useState<{ commandId: string; text: string } | null>(null);
  const settings = useSettings(link);
  const thread = useSessionData(link, session.id);
  const commands = useThreadCommands(link, workspace.id, session.id);
  const activeCommand = commands.commands.find(commandInProgress);
  const lastCommand = commands.commands[0];
  const { choices } = useProfileChoices(link, session.profileId);
  const profile = state.profiles.find((candidate) => candidate.id === session.profileId);
  const peers = useMemo(() => state.sessions.filter((peer) => peer.workspaceId === workspace.id && peer.runtime !== "remote"), [state.sessions, workspace.id]);

  const passage = view.passage;
  const passageReady = !!passage && thread.items.some((item) => item.id === passage.itemId);
  useEffect(() => {
    if (passage && passageReady) {
      const frame = requestAnimationFrame(() => revealRow(passage.itemId, 8));
      return () => cancelAnimationFrame(frame);
    }
  }, [passage, passageReady]);

  async function run<T>(operation: () => Promise<T>) {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  function open(next: Session) {
    setView({ kind: "thread", workspaceId: workspace.id, sessionId: next.id });
  }

  return (
    <section className="workspace-thread" aria-label="项目会话" data-testid="project-thread-page">
      <nav className="workspace-thread-path" aria-label="会话归属">
        <button type="button" className="btn-ghost small" onClick={() => setView({ kind: "project", workspaceId: workspace.id })}>{workspace.name}</button>
        {task && <button type="button" className="btn-ghost small" onClick={() => setView({ kind: "task", taskId: task.id, sessionId: session.id })}>任务详情</button>}
      </nav>
      <SessionHead link={link} session={session} topicId={task?.topicId ?? null} model={sessionModelName(choices, session.options) ?? shortModel(profile)}
        project={workspace.name} workdir={workspace.path} busy={busy}
        onRename={(title) => void run(() => call(link, "PATCH /api/sessions/:id", { id: session.id }, { title }))}
        onTerminal={() => void run(async () => { await call(link, "POST /api/sessions/:id/terminal", { id: session.id }, { launch: true }); showToast({ text: "已请求在终端打开会话。" }); })}
        onFork={() => setFork({})} onArchive={() => void run(() => call(link, "POST /api/sessions/:id/archive", { id: session.id }))} onError={setError} />
      <SessionBanners session={session} taskArchived={!!task?.archivedAt} busy={busy}
        onRestore={() => void run(() => call(link, "POST /api/sessions/:id/unarchive", { id: session.id }))}
        onReclaim={() => void run(() => call(link, "POST /api/sessions/:id/reclaim", { id: session.id }))} />
      {(error || thread.error) && <div className="workspace-thread-notice form-error" role="alert">{error || thread.error}</div>}
      {activeCommand && <div className="workspace-thread-notice" role="status" data-testid="thread-command-state">{activeCommand.status === "queued" ? "指令已保存，等待执行" : "正在把指令交给模型"}</div>}
      {!activeCommand && (lastCommand?.status === "failed" || lastCommand?.status === "uncertain") && (
        <div className="workspace-thread-notice form-error" role="alert" data-testid="thread-command-state">
          {lastCommand.error ?? "指令发送状态待确认，请检查会话记录。"}
          {failedDraft?.commandId === lastCommand.commandId
            ? <pre>{failedDraft.text || "这条指令没有可恢复的消息。"}</pre>
            : lastCommand.status === "failed" && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(async () => {
              const result = await commands.read(lastCommand.commandId);
              setFailedDraft({ commandId: lastCommand.commandId, text: result.draftText ?? "" });
            })}>查看未发送的消息</button>}
        </div>
      )}
      {commands.error && <div className="workspace-thread-notice" role="alert">指令状态读取失败。<button type="button" className="btn-ghost small" onClick={commands.refresh}>重试读取</button></div>}
      <div className="workspace-thread-content">
        <div className="thread-wrap">
          <SessionThread link={link} task={task} session={session} sessions={peers} tasks={state.tasks} workspaces={state.workspaces} topics={state.topics}
            profiles={state.profiles} settings={settings} copy={null} data={thread} decisions={data.openDecisions} busy={busy} admitCommand={commands.admit}
            run={run} onError={setError} onJump={(id) => { const next = peers.find((peer) => peer.id === id && !peer.topicId); if (next) open(next); }}
            onForkTurn={(_, turnId) => setFork({ turnId })} onPreview={setPreview} atPassage={!!passage}
            {...(view.scroll !== undefined ? { initialScroll: view.scroll } : {})} />
        </div>
        {preview && <FilePreview link={link} file={preview.file} line={preview.line} endLine={preview.endLine} column={preview.column} diff={preview.diff} onClose={() => setPreview(null)} />}
      </div>
      {fork && <ForkDialog link={link} session={session} profile={profile} {...fork} onClose={() => setFork(null)} onForked={open} />}
    </section>
  );
}

export const projectThreadView: ViewDef<"thread"> = {
  kind: "thread",
  render(view, ctx) {
    const workspace = ctx.state.workspaces.find((item) => item.id === view.workspaceId && !item.archivedAt && !isCommon(item));
    const session = ctx.state.sessions.find((item) => item.id === view.sessionId && item.workspaceId === workspace?.id && !item.topicId && item.runtime !== "remote");
    const task = session?.taskId ? ctx.state.tasks.find((item) => item.id === session.taskId && item.workspaceId === workspace?.id && !item.remote) : null;
    if (!workspace || !session || task === undefined) return <div className="placeholder">项目会话不存在或当前不可用。</div>;
    return <ProjectThreadPage key={session.id} {...ctx} view={view} session={session} workspace={workspace} task={task} />;
  },
};
