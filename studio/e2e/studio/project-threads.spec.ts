import { expect, test } from "@playwright/test";
import type { HarnessCommandState, Session, SessionItem, StateSnapshot, Workspace } from "@amo-studio/protocol";
import { forkLatest, launchStudio } from "../support/studio.js";

test("starts a project-owned conversation and restores its route without creating a task", async ({}, testInfo) => {
  const studio = await launchStudio({ initialView: "workspace" });
  try {
    const { page } = studio;
    const home = page.getByTestId("workspace-home");
    const sidebar = page.getByTestId("workspace-sidebar");
    await expect(home.getByRole("heading", { name: "打开项目" })).toBeVisible();
    await expect(page.getByRole("region", { name: "看板" })).toHaveCount(0);
    await home.getByLabel("工程目录").fill(studio.workspace("alpha"));
    await home.getByRole("button", { name: "添加项目" }).click();
    const draft = home.getByTestId("project-draft");
    await expect(draft.getByTestId("new-session-start")).toBeEnabled();
    const alpha = (await studio.api<StateSnapshot>("GET", "/api/state")).workspaces.find((workspace) => workspace.name === "alpha")!;
    const beta = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("beta") });
    const other = await studio.api<{ session: Session }>("POST", `/api/workspaces/${beta.id}/threads`, { profileId: "codex-mock", title: "另一项目会话" });

    await sidebar.getByRole("button", { name: "在 alpha 新建会话" }).click();
    const projectPicker = home.getByRole("combobox", { name: "会话项目" });
    await expect(projectPicker).toHaveValue(alpha.id);
    await draft.getByTestId("new-session-text").fill("从项目发送首轮");
    await projectPicker.selectOption(beta.id);
    await expect(draft.getByTestId("new-session-text")).toHaveValue("");
    await projectPicker.selectOption(alpha.id);
    await expect(draft.getByTestId("new-session-text")).toHaveValue("从项目发送首轮");
    await draft.getByTestId("new-session-title").fill("项目设计");
    await page.screenshot({ path: testInfo.outputPath("workspace-draft.png") });
    await draft.getByTestId("new-session-start").click();

    const thread = page.getByTestId("project-thread-page");
    await expect(thread.getByTestId("thread-head")).toContainText("项目设计");
    await expect(thread.getByTestId("msg-agent").last()).toContainText("MOCK: 从项目发送首轮", { timeout: 45_000 });
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    const created = state.sessions.find((session) => session.title === "项目设计")!;
    expect(created).toMatchObject({ workspaceId: alpha.id, taskId: null, topicId: null, parentId: null });
    expect(state.tasks).toHaveLength(0);
    await expect(sidebar.getByRole("list", { name: "alpha 的会话" })).not.toContainText("另一项目会话");
    await expect(sidebar.locator(`[data-session-id="${created.id}"]`)).toHaveAttribute("aria-current", "page");

    const receiptResponse = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/workspaces/${alpha.id}/threads/${created.id}/commands/admit`);
    await thread.getByLabel("输入消息").fill("继续修改数值");
    await thread.getByLabel("输入消息").press("Enter");
    const response = await receiptResponse;
    const receipt = await response.json() as HarnessCommandState;
    expect(receipt).toMatchObject({ status: "queued", workspaceId: alpha.id, sessionId: created.id, commandId: response.request().postDataJSON().commandId });
    await expect(thread.getByTestId("msg-agent").last()).toContainText("MOCK: 继续修改数值", { timeout: 45_000 });
    const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${created.id}/items`);
    expect(items).toContainEqual(expect.objectContaining({ type: "user", text: "继续修改数值", harnessCommandId: receipt.commandId }));

    await page.reload();
    await expect(thread.getByTestId("thread-head")).toContainText("项目设计");
    await expect(thread.getByTestId("msg-agent").last()).toContainText("MOCK: 继续修改数值");
    await page.screenshot({ path: testInfo.outputPath("workspace-thread.png") });

    await sidebar.locator(`[data-session-id="${other.session.id}"]`).click();
    await expect(thread.getByTestId("thread-head")).toContainText("另一项目会话");
    await expect(thread.getByTestId("msg-agent")).toHaveCount(0);

    await page.evaluate((sessionId) => (window as Window & { amo?: { openInWorkbench(target: { sessionId: string }): Promise<void> } }).amo?.openInWorkbench({ sessionId }), created.id);
    await expect(thread.getByTestId("thread-head")).toContainText("项目设计");

    await page.evaluate((id) => localStorage.setItem("amo.lastPlace", JSON.stringify({ view: { kind: "new" }, scope: { kind: "workspace", id } })), alpha.id);
    await page.reload();
    await expect(projectPicker).toHaveValue(alpha.id);
    await expect(draft.getByTestId("new-session-text")).toHaveValue("");
  } finally {
    await studio.close();
  }
});

test("opens existing task history in the project workspace and keeps project tools and the board reachable", async () => {
  const studio = await launchStudio({ initialView: "workspace" });
  try {
    const { page } = studio;
    const alpha = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const { session: legacy } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
      workspaceId: alpha.id, title: "任务旧入口", firstSession: { profileId: "codex-mock", title: "战斗设计", text: "现有会话" },
    });
    const sidebar = page.getByTestId("workspace-sidebar");
    await sidebar.getByTestId("scope-ws-alpha").click();
    const project = page.getByTestId("project-page");
    await project.getByTestId("project-thread").getByText("战斗设计").click();
    const thread = page.getByTestId("project-thread-page");
    await expect(thread.getByTestId("msg-agent").last()).toContainText("MOCK: 现有会话", { timeout: 45_000 });
    await forkLatest(page);
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    const branch = state.sessions.find((session) => session.forkOf?.sessionId === legacy.id);
    expect(branch).toMatchObject({ taskId: legacy.taskId, workspaceId: alpha.id });
    await expect(thread.getByTestId("thread-head")).toContainText(branch!.title);
    await thread.getByRole("button", { name: "alpha", exact: true }).click();
    await expect(project.getByTestId("project-thread")).toHaveCount(2);

    await project.getByRole("button", { name: "Android 构建" }).click();
    await expect(project.getByLabel("APK／AAB 路径")).toBeVisible();
    await project.getByRole("button", { name: "市场与配置" }).click();
    await expect(project.getByLabel("Figma 文件或节点链接")).toBeVisible();
    await project.getByRole("button", { name: "本地化与数值表" }).click();
    await expect(project.getByRole("button", { name: "检查并预览差异" })).toBeVisible();
    await project.getByRole("button", { name: "MCP", exact: true }).click();
    await expect(project.getByRole("button", { name: "连接 Figma 桌面" })).toBeVisible();
    await sidebar.getByRole("button", { name: "看板", exact: true }).click();
    await expect(page.getByTestId("task-card").filter({ hasText: "任务旧入口" })).toBeVisible();
  } finally {
    await studio.close();
  }
});
