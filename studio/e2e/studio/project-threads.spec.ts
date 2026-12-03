import { expect, test } from "@playwright/test";
import type { HarnessReceipt, Session, SessionItem, StateSnapshot, Workspace } from "@amo-studio/protocol";
import { forkLatest, launchStudio } from "../support/studio.js";
import { routeOnce } from "../support/routes.js";

test("opens a project's live conversations, creates a thread there, and returns to its workbench", async ({}, testInfo) => {
  const studio = await launchStudio();
  try {
    const { page } = studio;
    await expect(page.getByTestId("host-status")).toBeVisible();
    await expect(page.getByTestId("project-page")).toHaveCount(0);
    const alpha = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("alpha") });
    const beta = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("beta") });
    await page.getByTestId("scope-ws-alpha").click();
    const project = page.getByTestId("project-page");
    await expect(project.getByTestId("project-threads-empty")).toBeVisible();

    const { session: legacy } = await studio.api<{ session: Session }>("POST", "/api/tasks", {
      workspaceId: alpha.id, title: "任务旧入口", firstSession: { profileId: "codex-mock", title: "战斗设计", text: "现有会话" },
    });
    await studio.api("POST", "/api/tasks", { workspaceId: beta.id, title: "另一项目", firstSession: { profileId: "codex-mock", title: "其他项目会话" } });
    await expect(project.getByTestId("project-thread")).toHaveCount(1);
    await project.getByTestId("project-thread").getByText("战斗设计").click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: 现有会话", { timeout: 45_000 });
    await forkLatest(page);
    const state = await studio.api<StateSnapshot>("GET", "/api/state");
    const branch = state.sessions.find((session) => session.forkOf?.sessionId === legacy.id);
    expect(branch).toBeTruthy();
    await page.getByRole("button", { name: "返回项目" }).click();
    await expect(project.getByTestId("project-thread")).toHaveCount(2);
    await project.locator(`[data-session-id="${branch!.id}"]`).click();
    await expect(page.getByTestId("thread-head")).toContainText(branch!.title);
    await page.getByRole("button", { name: "返回项目" }).click();
    await page.screenshot({ path: testInfo.outputPath("project-conversations.png") });

    await project.getByRole("button", { name: "Android 构建" }).click();
    await expect(project.getByLabel("APK／AAB 路径")).toBeVisible();
    await project.getByRole("button", { name: "市场与配置" }).click();
    await expect(project.getByLabel("Figma 文件或节点链接")).toBeVisible();
    await project.getByRole("button", { name: "本地化与数值表" }).click();
    await expect(project.getByRole("button", { name: "检查并预览差异" })).toBeVisible();
    await project.getByRole("button", { name: "MCP", exact: true }).click();
    await expect(project.getByRole("button", { name: "连接 Figma 桌面" })).toBeVisible();

    const offered = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === "/api/mcp/offer" && url.searchParams.get("workspace") === alpha.id && !url.searchParams.has("task");
    });
    await project.getByTestId("project-new-thread").click();
    await offered;
    const dialog = page.getByTestId("new-session-dialog");
    await dialog.getByTestId("new-session-title").fill("新项目会话");
    await dialog.getByTestId("new-session-text").fill("从项目发送首轮");
    await dialog.getByTestId("new-session-start").click();
    await expect(page.getByTestId("thread-head")).toContainText("新项目会话");
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: 从项目发送首轮", { timeout: 45_000 });
    const created = (await studio.api<StateSnapshot>("GET", "/api/state")).sessions.find((session) => session.title === "新项目会话");
    expect(created).toMatchObject({ workspaceId: alpha.id, parentId: null });

    const command = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/workspaces/${alpha.id}/threads/${created!.id}/commands`);
    const composer = page.getByLabel("输入消息");
    await composer.fill("继续调整分支设计");
    await composer.press("Enter");
    const response = await command;
    const receipt = await response.json() as HarnessReceipt;
    expect(receipt).toMatchObject({ status: "accepted", workspaceId: alpha.id, sessionId: created!.id, commandId: response.request().postDataJSON().commandId });
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK: 继续调整分支设计", { timeout: 45_000 });
    const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${created!.id}/items`);
    expect(items).toContainEqual(expect.objectContaining({ type: "user", text: "继续调整分支设计", harnessCommandId: receipt.commandId }));

    await page.getByRole("button", { name: "返回项目" }).click();
    await expect(project.getByRole("button", { name: "MCP", exact: true })).toHaveAttribute("aria-current", "page");

    // Keep the actual Host's created session and exercise an uncertain receipt at the renderer boundary.
    await routeOnce(page, (url) => url.pathname === `/api/workspaces/${alpha.id}/threads`, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, firstTurn: { ...data.firstTurn, status: "uncertain" } } });
    });
    await project.getByTestId("project-new-thread").click();
    await dialog.getByTestId("new-session-title").fill("首轮待确认");
    await dialog.getByTestId("new-session-text").fill("确认首轮送达状态");
    await dialog.getByTestId("new-session-start").click();
    await expect(page.getByTestId("thread-head")).toContainText("首轮待确认");
    await expect(page.getByRole("alert").filter({ hasText: "第一条消息的发送状态待确认" })).toBeVisible();
    await page.getByRole("button", { name: "返回项目" }).click();

    await page.getByRole("button", { name: "看板", exact: true }).click();
    await expect(page.getByTestId("task-card").filter({ hasText: "任务旧入口" })).toBeVisible();
  } finally {
    await studio.close();
  }
});
