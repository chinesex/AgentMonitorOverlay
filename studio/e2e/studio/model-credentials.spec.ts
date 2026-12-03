import { expect, test } from "@playwright/test";
import type { ClaudeAccountsState, ModelOption, ModelProfile, StateSnapshot } from "@amo-studio/protocol";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";

let studio: Studio | undefined;

test.afterEach(async () => {
  await studio?.close();
  studio = undefined;
});

async function openModels(page: Studio["page"]) {
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  await dialog.getByRole("tab", { name: "模型" }).click();
  return dialog;
}

async function showBuiltInChannel(page: Studio["page"], profile: ModelProfile, models: () => ModelOption[] = () => []) {
  // Keep the mock Host and CLI setup off the network while exercising the built-in channel's renderer.
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json() as StateSnapshot;
    await route.fulfill({ response, json: { ...state, profiles: [profile, ...state.profiles] } });
  });
  await page.route(`**/api/profiles/${profile.id}/choices`, (route) => route.fulfill({ json: { profileId: profile.id, models: models(), permissions: [] } }));
  await page.route(`**/api/profiles/${profile.id}/endpoint`, (route) => route.fulfill({ json: null }));
  await page.reload();
}

test("GPT refresh recovery opens browser login, cancels, and displays completed sign-in", async ({}, info) => {
  studio = await launchStudio({ env: { CLAUDE_CONFIG_DIR: info.outputPath("claude-home") } });
  const { app, page } = studio;
  const authorizationUrl = "https://auth.openai.com/oauth/authorize?state=e2e";
  let authorized = false;
  let status = "signed_out";

  await page.route("**/api/codex/account", (route) => route.fulfill({ json: authorized ? { status: "connected", method: "chatgpt" } : { status } }));
  await page.route("**/api/codex/account/login", (route) => {
    const start = route.request().method() === "POST";
    status = start ? "waiting" : "signed_out";
    return route.fulfill({ json: { status, ...(start ? { authorizationUrl } : {}) } });
  });
  await page.route("**/api/channels/refresh-models", (route) => route.fulfill({ json: [{ profileId: "codex-default", label: "GPT", status: "failed", message: "请先登录 Codex" }] }));
  const legacy = { id: "fixture-luna", label: "GPT Luna · Legacy", efforts: [] };
  const current = { id: "fixture-current", label: "GPT Current", efforts: ["high"], isDefault: true };
  const other = { id: "fixture-other", label: "GPT Other", efforts: ["high"] };
  await showBuiltInChannel(page, { id: "codex-default", label: "GPT", runtime: "codex", provider: null, model: null }, () => authorized ? [current, other, legacy] : [legacy]);

  const dialog = await openModels(page);
  await dialog.getByTestId("models-nav-quick").click();
  await dialog.getByTestId("models-refresh").click();
  await dialog.getByTestId("models-refresh-results").getByRole("button", { name: "管理登录" }).click({ timeout: 5_000 });
  const account = dialog.getByTestId("codex-account");
  await expect(account).toContainText("未登录");

  await account.getByRole("button", { name: "登录 ChatGPT" }).click();
  await expect(account).toContainText("等待浏览器授权");
  await expect.poll(() => app.evaluate(() => (globalThis as { __amoOpenedUrls?: string[] }).__amoOpenedUrls ?? [])).toEqual([authorizationUrl]);
  await expect(account.getByRole("link", { name: "打开登录页" })).toHaveAttribute("href", authorizationUrl);
  await account.getByRole("button", { name: "取消登录" }).click();
  await expect(account).toContainText("未登录");

  await account.getByRole("button", { name: "登录 ChatGPT" }).click();
  await expect(account).toContainText("等待浏览器授权");
  authorized = true;
  await expect(account).toContainText("ChatGPT 已连接");
  await expect(dialog.getByTestId("model-order-row")).toHaveCount(3);
  await expect(dialog.getByTestId("model-order")).toContainText(current.label);
  await expect(dialog.getByTestId("model-order")).toContainText(other.label);
  await screenshot(app, "settings", "codex-account-connected", page);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "+ 新任务" }).click();
  await page.getByTestId("all-models").click();
  const picker = page.getByTestId("model-drawer").getByRole("group", { name: "GPT", exact: true });
  await expect(picker.getByRole("button", { name: current.label })).toBeVisible();
  await expect(picker.getByRole("button", { name: other.label })).toBeVisible();
});

test("GLM refresh recovery links to the credential page and saves a masked API key", async ({}, info) => {
  studio = await launchStudio({ env: { CLAUDE_CONFIG_DIR: info.outputPath("claude-home") } });
  const { page, app } = studio;
  const id = "glm-5.2";
  let secret = "";
  const credentials = () => [{ id, saved: Boolean(secret), writable: true, usedBy: ["claude-glm"] }];
  await page.route("**/api/credentials*", (route) => route.fulfill({ json: credentials() }));
  await page.route(`**/api/credentials/${id}`, async (route) => {
    expect(route.request().method()).toBe("PUT");
    secret = (route.request().postDataJSON() as { secret: string }).secret;
    await route.fulfill({ json: credentials() });
  });
  await page.route("**/api/channels/refresh-models", (route) => route.fulfill({ json: [secret
    ? { profileId: "claude-glm", label: "GLM", status: "updated", source: "provider", count: 1 }
    : { profileId: "claude-glm", label: "GLM", status: "failed", message: "请先保存 API Key" }] }));
  await showBuiltInChannel(page, { id: "claude-glm", label: "GLM", runtime: "claude", provider: "glm", model: null, credentialId: id });

  const dialog = await openModels(page);
  await dialog.getByTestId("models-nav-quick").click();
  await dialog.getByTestId("models-refresh").click();
  await dialog.getByTestId("models-refresh-results").getByRole("button", { name: "设置 API Key" }).click({ timeout: 5_000 });
  const key = dialog.getByLabel("GLM 编程套餐 API Key", { exact: true });
  await expect(key).toHaveAttribute("type", "password");
  await expect(dialog.getByRole("link", { name: "获取个人套餐 Key" })).toHaveAttribute("href", "https://bigmodel.cn/apikey/coding-plan-per");
  await key.fill("local-e2e-glm-key");
  await dialog.getByRole("button", { name: "保存 API Key" }).click();
  await expect(key).toHaveValue("");
  expect(secret).toBe("local-e2e-glm-key");
  await expect(dialog.getByTestId("glm-credential")).toContainText("API Key 已保存");
  await dialog.getByTestId("models-refresh").click();
  await expect(dialog.getByTestId("models-refresh-results")).toContainText("渠道接口返回 1 个型号");
  await screenshot(app, "settings", "glm-credential-saved", page);
});

test("Claude account with an unknown status can be rechecked and logged in", async ({}, info) => {
  const dir = info.outputPath("claude-home");
  studio = await launchStudio({ env: { CLAUDE_CONFIG_DIR: dir } });
  const { page } = studio;
  const state: ClaudeAccountsState = {
    current: "default",
    switchBlocked: null,
    accounts: [{ id: "default", label: "本机账号", dir, isDefault: true, signedIn: null, email: null, plan: null, login: null }],
  };
  await page.route("**/api/claude-accounts", (route) => route.fulfill({ json: state }));
  await page.route("**/api/claude-accounts/default/login", (route) => route.fulfill({
    json: { ...state, accounts: [{ ...state.accounts[0], login: { state: "waiting", url: "https://claude.ai/oauth/authorize?state=e2e", error: null } }] },
  }));
  const dialog = await openModels(page);
  await dialog.locator('[data-testid="channel-nav"][data-id="claude-subscription"]').click();
  const accounts = dialog.getByTestId("claude-accounts");
  await expect(accounts).toContainText("登录状态未确认");
  const checked = page.waitForRequest((request) => request.method() === "GET" && request.url().endsWith("/api/claude-accounts"));
  await accounts.getByRole("button", { name: "重新检测登录", exact: true }).click();
  await checked;
  await accounts.getByRole("button", { name: "登录", exact: true }).click();
  await expect(accounts.getByTestId("claude-account-login")).toContainText("正在等你在浏览器里登录");
});
