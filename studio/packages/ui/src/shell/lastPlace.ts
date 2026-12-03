import type { Scope } from "../board/Board.js";
import { PROJECT_SECTIONS, type HomeView, type ProjectView, type ThreadView, type View } from "./views.js";
import { readStoredJson, writeStoredJson } from "../lib/stored.js";

// Where the workbench was left (2026-10-15): the page (board, canvas, new task, or a task) and the left column's scope,
// and per task the session last looked at. A restart or reload comes back there. Kept in this window profile's storage.

const PLACE_KEY = "amo.lastPlace";
const PLACE_VERSION = 2;
const SESSIONS_KEY = "amo.lastSessions";
const MAX_SESSIONS = 100;

type Back = { kind: "board" } | { kind: "canvas" } | { kind: "panorama" } | ProjectView | HomeView | Omit<ThreadView, "scroll" | "passage">;
type SavedView = Back | { kind: "new" } | { kind: "task"; taskId: string; back?: Back };

function savedOrigin(v: unknown): Back | undefined {
  if (!v || typeof v !== "object" || !("kind" in v)) return undefined;
  if (v.kind === "board" || v.kind === "canvas" || v.kind === "panorama") return { kind: v.kind };
  const workspaceId = "workspaceId" in v && typeof v.workspaceId === "string" && v.workspaceId ? v.workspaceId : undefined;
  if (v.kind === "home") return { kind: "home", ...(workspaceId ? { workspaceId } : {}) };
  if (v.kind === "thread" && workspaceId && "sessionId" in v && typeof v.sessionId === "string" && v.sessionId) return { kind: "thread", workspaceId, sessionId: v.sessionId };
  if (v.kind !== "project" || !workspaceId) return undefined;
  const section = "section" in v ? PROJECT_SECTIONS.find((key) => key === v.section) : undefined;
  return { kind: "project", workspaceId, ...(section ? { section } : {}) };
}

const readJson = readStoredJson;
const writeJson = writeStoredJson;

function scopeOf(v: unknown): Scope {
  const s = v as { kind?: unknown; id?: unknown } | null;
  if (s && (s.kind === "topic" || s.kind === "workspace") && typeof s.id === "string") return { kind: s.kind, id: s.id };
  return { kind: "all" };
}

function lastSessions(): Record<string, string> {
  const v = readJson(SESSIONS_KEY);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
}

/** The place to open at: the page last left (a task with the session last looked at in it) and the scope. */
export function readPlace(): { view: View; scope: Scope } {
  const p = readJson(PLACE_KEY) as { version?: number; view?: SavedView; scope?: unknown } | null | undefined;
  const scope = scopeOf(p?.scope);
  const v = p?.view;
  if (v?.kind === "task" && typeof v.taskId === "string") {
    const sessionId = lastSessions()[v.taskId];
    const back = savedOrigin(v.back);
    return { view: { kind: "task", taskId: v.taskId, ...(typeof sessionId === "string" ? { sessionId } : {}), ...(back ? { back } : {}) }, scope };
  }
  const saved = savedOrigin(v);
  if (saved && "workspaceId" in saved && saved.workspaceId) return { view: saved, scope: { kind: "workspace", id: saved.workspaceId } };
  // Upgrade the former task entry points to a conversation draft. Places explicitly chosen in this version are kept.
  if ((v?.kind === "board" || v?.kind === "new") && p?.version !== PLACE_VERSION) return { view: { kind: "home", ...(scope.kind === "workspace" ? { workspaceId: scope.id } : {}) }, scope };
  return { view: saved ?? { kind: v?.kind === "new" ? "new" : "home" }, scope };
}

/** Keeps the page and scope in front (transient tools return to the draft). */
export function savePlace(view: View, scope: Scope): void {
  const back = view.kind === "task" ? savedOrigin(view.back) : undefined;
  const saved: SavedView = view.kind === "task" ? { kind: "task", taskId: view.taskId, ...(back ? { back } : {}) }
    : savedOrigin(view) ?? { kind: view.kind === "new" ? "new" : "home" };
  writeJson(PLACE_KEY, { version: PLACE_VERSION, view: saved, scope });
}

/** The session looked at in a task; the most recent tasks only. */
export function rememberSession(taskId: string, sessionId: string): void {
  const all = lastSessions();
  if (all[taskId] === sessionId) return;
  delete all[taskId];
  const kept = Object.entries(all).slice(-(MAX_SESSIONS - 1));
  writeJson(SESSIONS_KEY, Object.fromEntries([...kept, [taskId, sessionId]]));
}
