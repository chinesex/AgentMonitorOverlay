import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { isCommon } from "@amo-studio/protocol";
import { OPEN_SETTINGS_EVENT } from "./mcp/shared.js";
import type { Scope } from "./board/Board.js";
import { ScopeNav } from "./board/ScopeNav.js";
import { ProjectSidebar } from "./project/ProjectSidebar.js";
import { useHostState } from "./host/useHostState.js";
import type { Passage } from "./host/client.js";
import { QuickStart } from "./newtask/QuickStart.js";
import { CoworkHandoffs } from "./teamrelay/Cowork.js";
import { indexTaskSessions, needsPerson } from "./lib/status.js";
import { useUnreadMail } from "./collab/useInbox.js";
import { useOpenDecisions } from "./collab/DecisionPanel.js";
import { useChecklist } from "./collab/ChecklistPanel.js";
import { usePendingProposals } from "./planning/ProposalsPanel.js";
import { useTodos } from "./planning/TodoTab.js";
import { SettingsDialog, type SettingsPage } from "./settings/SettingsDialog.js";
import { useSettings } from "./settings/useSettings.js";
import { DevUiBar } from "./settings/DevUi.js";
import { setQuickModels } from "./lib/recents.js";
import { TopBar, useFocusToggle, ViewBar } from "./shell/TopBar.js";
import { withOrigin, type View, type ViewContext, type ViewDef } from "./shell/views.js";
import { readPlace, savePlace } from "./shell/lastPlace.js";
import { SearchBox } from "./shell/SearchBox.js";
import type { SearchHit } from "./shell/search.js";
import { VIEWS } from "./features.js";
import { experimentalOn, featureOn, FeaturesProvider } from "./lib/features.js";
import { openMarks, useMarksShortcut } from "./marks/open.js";
import { navHistory, useNavHistory } from "./shell/navHistory.js";
import { projectThreadRoute, viewIsOpen } from "./shell/threadNavigation.js";
import type { MarksTarget } from "./marks/logic.js";
import { openReview } from "./gitreview/open.js";
import { openViewer } from "./viewer/open.js";
import { readIds } from "./lib/storedIds.js";
import { remoteProjectPath } from "./remote/reviewer.js";
import { ALSO_MINE_KEY } from "./focus/pins.js";
import { onHostEvent } from "./host/events.js";
import { setDutyOpener, useDuty, useDutyWatch } from "./duty/duty.js";
import { DutyDialog } from "./duty/DutyDialog.js";
import { HostErrorToast, PaneBoundary } from "./lib/ErrorBoundary.js";
import { useMascotIcon } from "./focus/mascot.js";
import { useSessionSeen, withGrants } from "./lib/sessionSeen.js";
import { remoteButton, useRemote } from "./remote/remote.js";
import { RemoteDialog } from "./remote/RemoteDialog.js";

// The shell: the Host connection, the scope and the view in front, the top bar and the left column. Pages come from
// the features (features.ts); the data several of them share is loaded here once.

/** Placeholder until the Host is connected (hooks run before the early return). */
const NO_LINK = { url: "", token: "" };
type NavigationTarget = { taskId: string; sessionId?: string; passage?: Passage; topicId?: string; calloutId?: string; settings?: "remote" };
const isWorkspaceView = (view: View) => view.kind === "home" || view.kind === "project" || view.kind === "thread";

export function App() {
  const host = useHostState();
  const ready = host.kind === "ready" ? host.state : null;
  // Where the workbench was left, again after a restart or reload (2026-10-15; shell/lastPlace).
  const [scope, setScope] = useState<Scope>(() => readPlace().scope);
  const [view, setShownView] = useState<View>(() => readPlace().view);
  useEffect(() => savePlace(view, scope), [view, scope]);
  // 后退 / 前进 (2026-10-19): every place shown is a step, except the one a step back or forward just restored.
  const restoring = useRef(false);
  useEffect(() => {
    if (restoring.current) {
      restoring.current = false;
      return;
    }
    navHistory.visit({ view, scope });
  }, [view, scope]);
  const nav = useNavHistory();
  const go = (dir: -1 | 1) => {
    const place = navHistory.step(dir, ({ view }) => !!ready && viewIsOpen(ready, view));
    if (!place) return;
    restoring.current = true;
    setScope(place.scope);
    // A task page opens again (nav), on that session, read to where it was.
    const next = place.view;
    const reading = place.scroll !== undefined ? { scroll: place.scroll } : {};
    setShownView(next.kind === "task" ? { ...next, nav: Date.now(), ...reading } : next.kind === "thread" ? { ...next, ...reading } : { ...next });
  };
  const goRef = useRef(go);
  goRef.current = go;
  // Alt+← / Alt+→, and the mouse's back and forward buttons, as in VS Code and a browser.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      goRef.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      goRef.current(e.button === 3 ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
    };
  }, []);
  // A task or new-task page remembers where it was opened from (stage 14), whoever opens it: its "←" goes back there.
  const setView = useCallback((next: View) => {
    if ("workspaceId" in next && next.workspaceId) {
      const id = next.workspaceId;
      setScope((current) => current.kind === "workspace" && current.id === id ? current : { kind: "workspace", id });
    }
    setShownView((current) => withOrigin(next, current));
  }, []);
  const focus = useFocusToggle();
  const unreadMail = useUnreadMail(host.kind === "ready" ? host.link : NO_LINK);
  const openDecisions = useOpenDecisions(host.kind === "ready" ? host.link : NO_LINK);
  const checklist = useChecklist(host.kind === "ready" ? host.link : NO_LINK);
  const proposals = usePendingProposals(host.kind === "ready" ? host.link : NO_LINK);
  const { todos } = useTodos(host.kind === "ready" ? host.link : NO_LINK);
  const settings = useSettings(host.kind === "ready" ? host.link : NO_LINK);
  // 远程 (2026-10-29): the top bar's button — 「远程 · N 在线」, a dot while something waits.
  const remoteState = useRemote(host.kind === "ready" ? host.link : null);
  // 值守 (2026-10-31): kept live for the top bar, its dialog and the marks on tasks and sessions.
  useDutyWatch(host.kind === "ready" ? host.link : null);
  const duty = useDuty();
  const [dutyOpen, setDutyOpen] = useState(false);
  useEffect(() => {
    setDutyOpener(() => setDutyOpen(true));
    return () => setDutyOpener(null);
  }, []);
  // Open, and on which page when something asked for one; `at` remounts it there.
  const [settingsOpen, setSettingsOpen] = useState<false | { page?: SettingsPage; at: number }>(false);
  // 设置 on a page asked for from deep inside (the composer's MCP tray: 管理 MCP…).
  useEffect(() => {
    const open = (e: Event) => setSettingsOpen({ page: (e as CustomEvent<SettingsPage>).detail, at: Date.now() });
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, open);
  }, []);
  // 远程 (2026-10-29 evening, the user): a dialog over whatever is in front, opened from the top bar or by Focus.
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);

  // Use the conversation shortcut in the primary workspace and keep quick start in the task tools.
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "n") return;
      e.preventDefault();
      if (!isWorkspaceView(viewNow.current)) {
        if (e.shiftKey) { setQuickOpen(false); setView({ kind: "new" }); }
        else setQuickOpen(true);
      } else if (e.shiftKey) {
        setQuickOpen(true);
      } else {
        setQuickOpen(false);
        const current = scopeNow.current;
        setView({ kind: "home", ...(current.kind === "workspace" ? { workspaceId: current.id } : {}) });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setView]);

  // 书签 (2026-10-19; 文件标记 before): the topic in front — the task's, or the one the board is scoped to — and its project.
  const marksTarget = (): MarksTarget => {
    if ((view.kind === "task" || view.kind === "thread") && ready) {
      const taskId = view.kind === "task" ? view.taskId : ready.sessions.find((session) => session.id === view.sessionId)?.taskId;
      const task = taskId ? ready.tasks.find((t) => t.id === taskId) : undefined;
      if (!task && view.kind === "thread") return { workspaceId: view.workspaceId };
      return task ? { topicId: task.topicId ?? "none", workspaceId: task.workspaceId, taskId: task.id } : {};
    }
    if (scope.kind === "topic") return { topicId: scope.id };
    return scope.kind === "workspace" ? { workspaceId: scope.id } : {};
  };
  useMarksShortcut(marksTarget);
  // 外部打开 Review (2026-10-18): another tool asked the Host (POST /api/review/open); this window opens the review window.
  // An event replayed after a reconnect is not a new request.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "review.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        // 远程 Reviewer (2026-11-02): a turn the device a task is granted to started shows here only with 「我也关心」 ticked.
        if (e.onlyIfAlsoMine && !readIds(ALSO_MINE_KEY).includes(e.onlyIfAlsoMine)) return;
        const remote = e.target.remote;
        if (remote && e.target.mode === "file" && e.target.file) {
          openViewer({ path: remoteProjectPath(e.target.file), remote, ...(e.target.line ? { line: e.target.line, ...(e.target.endLine ? { endLine: e.target.endLine } : {}) } : {}) });
          return;
        }
        if (e.target.mode === "file" && e.target.file) {
          openViewer({ path: e.target.file, workspaceId: e.target.workspaceId, sessionId: e.target.sessionId, line: e.target.line, endLine: e.target.endLine });
          return;
        }
        openReview({ ...e.target, nonce: `ext-${e.seq}` });
      }),
    [],
  );
  // 在 Studio 里打开 (2026-11-05, plans/done/relay-round-2026-11-05.md J1): AMO 中转 asked the Host to show the session that sent
  // one of its threads; the workbench goes there and comes forward, as Focus's 在工作台打开 does.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "ui.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        void window.amo?.openInWorkbench?.({ taskId: e.taskId, sessionId: e.sessionId });
      }),
    [],
  );
  // 查看包 (2026-10-23): an agent handed the person something to look at (view_open); the viewer window shows it.
  useEffect(
    () =>
      onHostEvent((e) => {
        if (e.type !== "viewpack.open" || Date.now() - Date.parse(e.at) > 60_000) return;
        if (e.onlyIfAlsoMine && !readIds(ALSO_MINE_KEY).includes(e.onlyIfAlsoMine)) return;
        openViewer({ path: "", pack: e.packId, ...(e.itemId ? { item: e.itemId } : {}), ...(e.remote ? { remote: e.remote } : {}) });
      }),
    [],
  );

  // Where the window was when Focus asked it to go somewhere (2026-10-26: 「在工作台打开」 that seemed to do nothing).
  const viewNow = useRef(view);
  viewNow.current = view;
  const pendingNavigation = useRef<NavigationTarget | null>(null);
  const navigateFromShell = useRef<(target: NavigationTarget) => void>(() => undefined);
  navigateFromShell.current = (target) => {
    pendingNavigation.current = null;
    const { taskId, sessionId, passage, topicId, calloutId, settings: settingsPage } = target;
    // Focus still opens pairing requests with the old `settings: "remote"` target.
    if (settingsPage === "remote") {
      setSettingsOpen(false);
      setRemoteOpen(true);
      return;
    }
    const was = viewNow.current;
    const modal = document.querySelector<HTMLElement>("[aria-modal='true'], .modal-backdrop");
    window.amo?.trace?.({
      where: "#main navigate",
      to: { taskId, sessionId: sessionId ?? null },
      from: was.kind === "task" ? { task: was.taskId, session: was.sessionId ?? null } : was.kind === "thread" ? { session: was.sessionId } : was.kind,
      modal: modal ? (modal.getAttribute("aria-label") ?? modal.querySelector("[aria-label]")?.getAttribute("aria-label") ?? modal.className) : null,
      visible: document.visibilityState,
    });
    if (sessionId) {
      if (!ready) {
        pendingNavigation.current = target;
        return;
      }
      const thread = projectThreadRoute(ready, sessionId, taskId);
      if (thread && (!taskId || isWorkspaceView(was))) {
        setView({ ...thread, ...(passage ? { passage } : {}) });
        return;
      }
    }
    if (!taskId && topicId) {
      setScope({ kind: "topic", id: topicId });
      setView({ kind: "canvas", ...(calloutId ? { callout: calloutId } : {}), nav: Date.now() });
      return;
    }
    setView(taskId ? { kind: "task", taskId, ...(sessionId ? { sessionId } : {}), ...(sessionId && passage ? { passage } : {}), nav: Date.now() } : { kind: "board" });
  };
  useEffect(() => window.amo?.onNavigate?.((target) => navigateFromShell.current(target)), []);
  useEffect(() => {
    if (!ready || !pendingNavigation.current) return;
    const target = pendingNavigation.current;
    pendingNavigation.current = null;
    navigateFromShell.current(target);
  }, [ready]);

  const snapshotSessions = ready?.sessions;
  const { byTask: sessionsByTask, waitingTaskIds } = useMemo(() => indexTaskSessions(snapshotSessions ?? []), [snapshotSessions]);
  const waitingProjectSessions = useMemo(() => {
    const projects = new Set(ready?.workspaces.filter((workspace) => !workspace.archivedAt && !isCommon(workspace)).map((workspace) => workspace.id));
    return (snapshotSessions ?? []).filter((session) => !session.archivedAt && !session.taskId && !session.topicId && session.runtime !== "remote" && projects.has(session.workspaceId) && needsPerson(session.status)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [ready?.workspaces, snapshotSessions]);
  // 「AMO 娘」 (2026-10-26): while she is the 桌宠, the top-left icon and the window's are hers (focus/mascot.ts).
  const seenHere = useSessionSeen();
  const seen = ready ? withGrants(seenHere, ready.tasks, ready.sessions) : seenHere;
  const mascot = useMascotIcon(ready?.sessions ?? null, seen);
  useEffect(() => window.amo?.setAppIcon?.(mascot?.file ?? null), [mascot?.file]);
  useEffect(() => {
    if (!ready) return;
    if (view.kind === "task" && !viewIsOpen(ready, view)) setShownView({ kind: "home" });
    const project = "workspaceId" in view ? ready.workspaces.find((workspace) => workspace.id === view.workspaceId) : undefined;
    if (project?.archivedAt || isCommon(project)) setShownView({ kind: "home" });
    const gone =
      (scope.kind === "topic" && !ready.topics.some((t) => t.id === scope.id && !t.archivedAt)) ||
      (scope.kind === "workspace" && !ready.workspaces.some((w) => w.id === scope.id && !w.archivedAt));
    if (gone) setScope({ kind: "all" });
  }, [ready, view, scope]);

  if (host.kind !== "ready") {
    return (
      <div className="app">
        <TopBar onView={() => undefined} needs={0} scopeName="" focus={focus} />
        <div className="placeholder" data-testid="host-status">
          {host.kind === "connecting" ? "正在连接 Host…" : `未连接：${host.reason}`}
        </div>
      </div>
    );
  }

  const { state, link, live } = host;
  const disabled = settings?.disabledFeatures ?? [];
  // 设置 → 模型 → 快速选择, for every model row of this window.
  setQuickModels(settings?.quickModels);
  // 测试功能 (2026-11-01): their tabs and pages are there only while turned on; until the settings arrive, none are.
  const experimental = settings?.experimentalFeatures ?? [];
  const views = VIEWS.filter((d) => featureOn(disabled, d.feature) && experimentalOn(experimental, d.experimental));
  const planning = featureOn(disabled, "planning");
  const decisionsByTask = new Map<string, number>();
  for (const d of openDecisions) if (d.taskId) decisionsByTask.set(d.taskId, (decisionsByTask.get(d.taskId) ?? 0) + 1);
  // A task needs the person when a session waits for approval or review, or an agent asked for a decision.
  // Pending scheduler proposals wait for the person too (one each: they are not tasks yet).
  let needs = waitingProjectSessions.length + (planning ? proposals.length : 0);
  for (const task of state.tasks) {
    if (!task.archivedAt && (waitingTaskIds.has(task.id) || decisionsByTask.has(task.id))) needs++;
  }
  const scopeName =
    scope.kind === "topic" ? (state.topics.find((t) => t.id === scope.id)?.title ?? "") : scope.kind === "workspace" ? (state.workspaces.find((w) => w.id === scope.id)?.name ?? "") : "";
  const ctx: ViewContext = {
    link,
    state,
    scope,
    sessionsByTask,
    data: { unreadMail, openDecisions, decisionsByTask, checklist, proposals, todos },
    disabled,
    experimental,
    setView,
  };
  // A page of a feature that was just turned off falls back to the conversation workspace.
  const shown: View = views.some((d) => d.kind === view.kind) ? view : { kind: "home" };
  const def = views.find((d) => d.kind === shown.kind) as ViewDef<typeof shown.kind> | undefined;
  const workspaceShell = isWorkspaceView(shown);
  const workspaceId = ("workspaceId" in shown ? shown.workspaceId : undefined)
    ?? (scope.kind === "workspace" ? scope.id : undefined)
    ?? (shown.kind === "home" ? state.workspaces.find((workspace) => !workspace.archivedAt && !isCommon(workspace))?.id : undefined);
  const workspaceHome = () => setView({ kind: "home", ...(workspaceId ? { workspaceId } : {}) });
  // "+ 新任务" over a canvas works as the canvas's own: the task goes into that topic and "←" returns to the canvas.
  const liveTopics = state.topics.filter((t) => !t.archivedAt);
  const canvasTopic = shown.kind === "canvas" ? ((scope.kind === "topic" ? liveTopics.find((t) => t.id === scope.id) : undefined) ?? liveTopics[0]) : undefined;
  // 搜索: a task, a task's session, or a topic's own session (on that topic's canvas).
  const openHit = (hit: SearchHit) => {
    if (hit.kind === "task") setView({ kind: "task", taskId: hit.id, nav: Date.now() });
    else {
      const thread = projectThreadRoute(state, hit.id, hit.taskId ?? undefined);
      if (thread && (!hit.taskId || workspaceShell)) { setView(thread); return; }
      if (hit.taskId) { setView({ kind: "task", taskId: hit.taskId, sessionId: hit.id, nav: Date.now() }); return; }
      if (!hit.topicId) return;
      setScope({ kind: "topic", id: hit.topicId });
      setView({ kind: "canvas" });
    }
  };

  return (
    <FeaturesProvider disabled={disabled}>
    <div className={workspaceShell ? "app workspace-shell" : "app"}>
      <TopBar
        mark={mascot?.src}
        onView={setView}
        needs={needs}
        onAttention={() => {
          const pending = waitingProjectSessions[0];
          setView(pending ? { kind: "thread", workspaceId: pending.workspaceId, sessionId: pending.id } : { kind: "board" });
        }}
        scopeName={scopeName}
        focus={focus}
        onMarks={() => openMarks(marksTarget())}
        nav={{ ...nav, go }}
        remote={{ ...remoteButton(remoteState), current: remoteOpen, open: () => setRemoteOpen(true) }}
        duty={{ on: duty?.items.filter((i) => i.enabled).length ?? 0, total: duty?.items.length ?? 0, running: (duty?.running.length ?? 0) > 0, open: () => setDutyOpen(true) }}
      />
      <DevUiBar link={link} dir={settings?.devUiDir ?? null} />
      <div className="body">
        {workspaceShell ? <ProjectSidebar link={link} live={live} view={shown} {...(workspaceId ? { workspaceId } : {})} workspaces={state.workspaces} tasks={state.tasks} sessions={state.sessions} search={<SearchBox state={state} onOpen={openHit} />} onView={setView} onSettings={() => setSettingsOpen({ at: Date.now() })} /> : <ScopeNav
          link={link}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          waitingTaskIds={waitingTaskIds}
          scope={scope}
          live={live}
          onScope={(s) => {
            setScope(s);
            setView({ kind: "board" });
          }}
          onSettings={() => setSettingsOpen({ at: Date.now() })}
          // 全景 (11-04): from the left column, not a tab; a task opened from it counts as in it.
          panorama={views.some((d) => d.kind === "panorama") ? { current: shown.kind === "panorama" || ("back" in shown && shown.back?.kind === "panorama"), open: () => setView({ kind: "panorama" }) } : undefined}
        />}
        <div className="main-col">
          {!workspaceShell && <ViewBar
            views={views}
            view={shown}
            scope={scope}
            onView={setView}
            onWorkspace={workspaceHome}
            onNew={() => setView(canvasTopic ? { kind: "new", topicId: canvasTopic.id, back: { kind: "canvas" } } : { kind: "new" })}
            search={<SearchBox state={state} onOpen={openHit} />}
          />}
          {/* A page that fails to render says so; the title bar, the left column and the sessions carry on. */}
          <main className="main">
            <PaneBoundary resetKey={JSON.stringify(shown)}>{def?.render(shown as never, ctx)}</PaneBoundary>
          </main>
        </div>
      </div>
      <HostErrorToast />
      {settingsOpen && (
        <SettingsDialog
          key={settingsOpen.at}
          link={link}
          state={state}
          settings={settings}
          {...(settingsOpen.page ? { page: settingsOpen.page } : {})}
          onClose={() => setSettingsOpen(false)}
          onOpenRemote={() => {
            setSettingsOpen(false);
            setRemoteOpen(true);
          }}
        />
      )}
      {dutyOpen && (
        <DutyDialog
          link={link}
          state={state}
          onClose={() => setDutyOpen(false)}
          onOpenTask={(taskId, sessionId) => {
            setDutyOpen(false);
            setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), nav: Date.now() });
          }}
          onSettings={() => {
            setDutyOpen(false);
            setSettingsOpen({ page: "duty", at: Date.now() });
          }}
        />
      )}
      {remoteOpen && (
        <RemoteDialog
          link={link}
          tasks={state.tasks}
          profiles={state.profiles}
          workspaces={state.workspaces}
          topics={state.topics}
          onClose={() => setRemoteOpen(false)}
          onOpenTask={(taskId) => {
            setRemoteOpen(false);
            setView({ kind: "task", taskId, nav: Date.now() });
          }}
          // 远程创建 (2026-10-29): the new-task page in 「在别的设备上」.
          onNewTaskOn={(peer) => {
            setRemoteOpen(false);
            setView({ kind: "new", remote: peer });
          }}
        />
      )}
      {/* 转到我的会话 (2026-11-23): a 子会话 the 中转 client handed to Studio here asks which session takes it. */}
      <CoworkHandoffs link={link} tasks={state.tasks} sessions={state.sessions} workspaces={state.workspaces} profiles={state.profiles} />
      {quickOpen && (
        <QuickStart
          link={link}
          workspaces={state.workspaces}
          topics={state.topics}
          tasks={state.tasks}
          sessions={state.sessions}
          profiles={state.profiles}
          onClose={() => setQuickOpen(false)}
          onExpand={() => {
            setQuickOpen(false);
            setView({ kind: "new" });
          }}
          onCreated={(task, session) => {
            setQuickOpen(false);
            // A task only filed leaves the person where they were.
            if (session) setView({ kind: "task", taskId: task.id, sessionId: session.id, created: true });
          }}
        />
      )}
    </div>
    </FeaturesProvider>
  );
}
