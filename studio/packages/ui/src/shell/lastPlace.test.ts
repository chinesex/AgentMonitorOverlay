import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPlace, rememberSession, savePlace } from "./lastPlace.js";

const store = new Map<string, string>();
const fake = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};

describe("last place", () => {
  beforeEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = fake;
  });
  afterEach(() => {
    store.clear();
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it("starts in a conversation draft and migrates the former board and new-task entry points", () => {
    expect(readPlace()).toEqual({ view: { kind: "home" }, scope: { kind: "all" } });
    store.set("amo.lastPlace", JSON.stringify({ view: { kind: "board" }, scope: { kind: "workspace", id: "game" } }));
    expect(readPlace()).toEqual({ view: { kind: "home", workspaceId: "game" }, scope: { kind: "workspace", id: "game" } });
    store.set("amo.lastPlace", JSON.stringify({ view: { kind: "new" }, scope: { kind: "workspace", id: "game" } }));
    expect(readPlace()).toEqual({ view: { kind: "home", workspaceId: "game" }, scope: { kind: "workspace", id: "game" } });
    savePlace({ kind: "board" }, { kind: "all" });
    expect(readPlace()).toEqual({ view: { kind: "board" }, scope: { kind: "all" } });
  });

  it("comes back to a task on the session last looked at, and where its ← goes", () => {
    savePlace({ kind: "task", taskId: "t1", nav: 5, created: true, back: { kind: "canvas" } }, { kind: "topic", id: "p1" });
    rememberSession("t1", "s2");
    rememberSession("t9", "s9");
    expect(readPlace()).toEqual({ view: { kind: "task", taskId: "t1", sessionId: "s2", back: { kind: "canvas" } }, scope: { kind: "topic", id: "p1" } });
  });

  it("comes back to the canvas; transient pages come back to the draft", () => {
    savePlace({ kind: "canvas" }, { kind: "workspace", id: "w1" });
    expect(readPlace().view).toEqual({ kind: "canvas" });
    savePlace({ kind: "new" }, { kind: "all" });
    expect(readPlace().view).toEqual({ kind: "new" });
    savePlace({ kind: "review" } as never, { kind: "all" });
    expect(readPlace().view).toEqual({ kind: "home" });
  });

  it("keeps the most recent hundred tasks' sessions", () => {
    for (let i = 0; i < 105; i++) rememberSession(`t${i}`, `s${i}`);
    rememberSession("t3", "again");
    const kept = JSON.parse(store.get("amo.lastSessions")!) as Record<string, string>;
    expect(Object.keys(kept)).toHaveLength(100);
    expect(kept.t3).toBe("again");
    expect(kept.t4).toBeUndefined();
  });

  it("restores direct project workbench tabs and the exact origin of a project's thread", () => {
    const scope = { kind: "workspace", id: "game" } as const;
    const view = { kind: "project", workspaceId: "game", section: "tables" } as const;
    savePlace(view, scope);
    expect(readPlace()).toEqual({ view, scope });
    savePlace({ kind: "task", taskId: "t1", sessionId: "fork", back: view }, scope);
    rememberSession("t1", "fork");
    expect(readPlace()).toEqual({ view: { kind: "task", taskId: "t1", sessionId: "fork", back: view }, scope });
  });

  it("restores the selected project and thread independently of its former task", () => {
    const view = { kind: "thread", workspaceId: "game", sessionId: "branch" } as const;
    savePlace({ ...view, scroll: { block: 3, offset: 40, top: 120 } }, { kind: "all" });
    expect(readPlace()).toEqual({ view, scope: { kind: "workspace", id: "game" } });
  });
});
