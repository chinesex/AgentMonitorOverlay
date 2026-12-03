import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { McpEntry, McpProjectState, Session, StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

// MCP 设置 (2026-11-04, plans/done/mcp.md): 设置 → MCP (the person's own Claude Code servers and Studio's, pasted as JSON),
// 编辑项目's MCP (its .mcp.json), the composer's MCP button; a DSH session gets them, and a change from its next message.

let studio: Studio | undefined;
let root: string | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
  if (root) removeTempDir(root);
  root = undefined;
});

test("MCP: settings page, a project's .mcp.json, a session's own choice", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-e2e-mcp-"));
  const config = join(root, "claude.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { figma: { type: "http", url: "https://mcp.figma.com/mcp" }, "amo-relay": { command: "node", args: ["relay-mcp.mjs"] } } }));
  studio = await launchStudio({ dsh: true, env: { AMO_STUDIO_TEST_CLAUDE_CONFIG: config } });
  const { page, app } = studio;
  const folder = studio.workspace("alpha");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { "shared-new": { command: "npx", args: ["shared-mcp"] } } }));
  const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: folder });

  // 设置 → MCP: the person's own servers (amo-relay off by default), and one added by pasting a whole mcpServers block.
  await page.getByRole("button", { name: "设置" }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("tab", { name: "MCP" }).click();
  await expect(dialog.getByTestId("mcp-load-local")).toBeChecked();
  await expect(dialog.getByTestId("mcp-entry-figma")).toContainText("本机 · 用户级");
  await expect(dialog.getByTestId("mcp-entry-amo-relay")).toContainText("默认不启用");
  await expect(dialog.getByTestId("mcp-choice-amo-relay-follow")).toHaveText("默认（关）");
  await dialog.getByTestId("mcp-add").click();
  await dialog.getByTestId("mcp-form-json").fill(JSON.stringify({ mcpServers: { img: { command: "npx", args: ["-y", "img-mcp"], env: { IMG_KEY: "sk-test" } } } }, null, 2));
  await dialog.getByTestId("mcp-form-save").click();
  await expect(dialog.getByTestId("mcp-entry-img")).toContainText("npx -y img-mcp");
  await screenshot(app, "studio", "mcp-settings", page);
  // Editing shows the stored key masked, never the key.
  await dialog.getByTestId("mcp-edit-img").click();
  await expect(dialog.getByTestId("mcp-form-json")).not.toHaveValue(/sk-test/);
  await dialog.getByRole("button", { name: "取消" }).click();
  await dialog.getByRole("button", { name: "关闭设置" }).click();

  // A DSH session gets amo, Studio's and the person's servers; not the unapproved .mcp.json one.
  const { session } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "MCP 任务", workspaceId: ws.id, firstSession: { profileId: "dsh-mock", text: "[[mcp-list]]" } });
  await page.getByTestId("task-card").filter({ hasText: "MCP 任务" }).click();
  await expect(page.getByTestId("msg-agent").last()).toContainText("MCP-LIST amo:http,figma:http,img:stdio", { timeout: 30_000 });

  // 编辑项目: the project's .mcp.json, not approved in Claude Code, turned on for this project.
  await page.getByTestId("scope-ws-alpha").click({ button: "right" });
  await page.getByTestId("edit-project-item").click();
  const edit = page.getByTestId("edit-project");
  await expect(edit.getByTestId("mcp-entry-shared-new")).toContainText("还没批准");
  await edit.getByTestId("mcp-choice-shared-new-on").click();
  await expect(edit.getByTestId("mcp-choice-shared-new-on")).toHaveAttribute("aria-pressed", "true");
  await screenshot(app, "studio", "mcp-project", page);
  await edit.getByRole("button", { name: "取消" }).click();

  // The composer's MCP: figma off for this session alone; from its next message.
  await page.getByTestId("switch-mcp").click();
  const tray = page.getByTestId("mcp-tray");
  await expect(tray.getByTestId("mcp-tray-shared-new")).toBeVisible();
  await tray.getByTestId("mcp-tray-figma").locator("input").uncheck();
  await expect(page.getByTestId("mcp-tray-note")).toContainText("从下一条消息起生效");
  await expect(tray.getByTestId("mcp-tray-figma")).toContainText("本会话单独关掉的");
  await screenshot(app, "studio", "mcp-session-tray", page);
  await page.keyboard.press("Escape");
  const composer = page.getByLabel("输入消息");
  await composer.fill("[[mcp-list]]");
  await composer.press("Enter");
  await expect(page.getByTestId("msg-agent").last()).toContainText("MCP-LIST amo:http,img:stdio,shared-new:stdio", { timeout: 30_000 });
  expect((await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find((x) => x.id === session.id)?.options.mcp).toEqual({ figma: false });

  // 管理 MCP… opens 设置 on its MCP page.
  await page.getByTestId("switch-mcp").click();
  await page.getByTestId("mcp-manage").click();
  await expect(page.getByRole("dialog", { name: "设置" }).getByRole("tab", { name: "MCP" })).toHaveAttribute("aria-selected", "true");
});

test("project MCP connects Figma directly and binds an authorized AppsFlyer app", async ({}, info) => {
  studio = await launchStudio({ initialView: "workspace", env: { CLAUDE_CONFIG_DIR: info.outputPath("claude-home") } });
  const { app, page } = studio;
  const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("direct-mcp") });
  const base = `/api/mcp/projects/${workspace.id}`;
  const authorizationUrl = "https://mcp.appsflyer.com/test-authorize";
  const state: McpProjectState = { workspaceId: workspace.id, loadLocal: true, entries: [] };
  let approved = false;
  let pending = false;
  let requestedApp = "";
  const makeEntry = (provider: "figma-desktop" | "appsflyer", status: string): McpEntry => ({
    name: provider, provider, source: "studio", workspaceId: workspace.id, serverId: provider, summary: "", on: true, inherited: true,
    status: { status, at: new Date(0).toISOString(), ...(provider === "figma-desktop" ? { detail: "仅可读取桌面当前选区" } : {}) },
  });
  await page.route(`**${base}`, (route) => route.fulfill({ json: state }));
  await page.route(`**${base}/connect`, (route) => {
    const { provider } = route.request().postDataJSON() as { provider: "figma-desktop" | "appsflyer" };
    state.entries = [...state.entries.filter((entry) => entry.provider !== provider), makeEntry(provider, provider === "figma-desktop" || approved ? "connected" : "needs-auth")];
    return route.fulfill({ json: state });
  });
  await page.route(`**${base}/appsflyer/login`, (route) => {
    if (approved) {
      state.entries = [...state.entries.filter((entry) => entry.provider !== "appsflyer"), makeEntry("appsflyer", "connected")];
      return route.fulfill({ json: { status: "connected" } });
    }
    if (route.request().method() === "POST") pending = true;
    return route.fulfill({ json: pending ? { status: "waiting", authorizationUrl } : { status: "idle" } });
  });
  await page.route(`**${base}/appsflyer/apps`, (route) => route.fulfill({ json: [{ id: "com.example.game", name: "测试游戏", platform: "Android" }] }));
  await page.route(`**${base}/appsflyer/app`, (route) => {
    requestedApp = (route.request().postDataJSON() as { appId: string }).appId;
    return route.fulfill({ json: state });
  });

  await page.getByTestId("scope-ws-direct-mcp").click();
  await page.getByRole("button", { name: "MCP", exact: true }).click();
  const mcp = page.getByTestId("edit-project-mcp");
  await mcp.getByRole("button", { name: "连接 Figma 桌面" }).click({ timeout: 5_000 });
  await expect(mcp.getByTestId("mcp-provider-figma-desktop")).toContainText("已连接");
  await expect(mcp.getByTestId("mcp-provider-figma-desktop")).toContainText("仅可读取桌面当前选区");
  await expect(mcp.getByTestId("mcp-form-json")).toHaveCount(0);

  await mcp.getByRole("button", { name: "连接 AppsFlyer" }).click();
  await expect(mcp.getByRole("link", { name: "打开授权页" })).toHaveAttribute("href", authorizationUrl);
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoOpenedUrls?: string[] }).__amoOpenedUrls)).toEqual([authorizationUrl]);
  approved = true;
  await mcp.getByRole("combobox", { name: "AppsFlyer 应用" }).selectOption("com.example.game");
  await mcp.getByRole("button", { name: "绑定应用" }).click();
  await expect(mcp.getByTestId("mcp-provider-appsflyer")).toContainText("已绑定 com.example.game");
  expect(requestedApp).toBe("com.example.game");
  await screenshot(app, "studio", "mcp-project-direct", page);
});
