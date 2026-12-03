import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import type { ModelChannel } from "@amo-studio/protocol";
import { listenInStudioRange } from "@amo-studio/testkit";
import { launchStudio, type Studio } from "../support/studio.js";

let studio: Studio | undefined;
let server: Server | undefined;

test.afterEach(async () => {
  await studio?.close();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  studio = undefined;
  server = undefined;
});

test("prefills provider URLs and preserves a gateway model ID when saving or editing", async () => {
  const model = "provider/model,alias";
  server = createServer((req, res) => {
    const ok = req.url === "/v1/models" && req.headers.authorization === "Bearer test-gateway-key";
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { data: [{ id: model }] } : { error: "unauthorized" }));
  });
  await listenInStudioRange(server);
  const endpoint = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/v1";
  studio = await launchStudio({ dsh: true });
  const { page } = studio;
  await page.getByRole("button", { name: "设置" }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("tab", { name: "模型" }).click();
  await settings.getByTestId("channel-add-dsh").click();
  const form = page.getByTestId("channel-dialog");
  const preset = form.getByLabel("渠道预设");
  const protocol = form.getByLabel("接口协议");
  const url = form.getByTestId("channel-url");
  const key = form.getByTestId("channel-key");
  for (const [name, kind, base] of [
    ["OpenAI", "codex", "https://api.openai.com/v1"],
    ["Anthropic", "claude", "https://api.anthropic.com"],
    ["OpenRouter", "dsh", "https://openrouter.ai/api/v1"],
    ["SiliconFlow", "dsh", "https://api.siliconflow.cn/v1"],
  ] as const) {
    await preset.selectOption({ label: name });
    await expect(form.getByTestId("channel-kind-" + kind)).toHaveAttribute("aria-checked", "true");
    await expect(url).toHaveValue(base);
    if (name === "Anthropic") await expect(form.getByRole("button", { name: /^x-api-key/ })).toHaveAttribute("aria-pressed", "true");
  }

  await key.fill("previous-provider-key");
  await preset.selectOption({ label: "XD Pool" });
  await expect(key).toHaveValue("");
  await expect(url).toHaveValue("http://127.0.0.1:8326/v1");
  await expect(protocol).toHaveValue("openai-completions");
  await expect(form.getByRole("link", { name: "接入说明" })).toHaveAttribute("href", "https://github.com/XDTrees/dsh-xdpool");
  await url.fill(endpoint);
  await key.fill("test-gateway-key");
  await form.getByTestId("channel-models-read").click();
  await form.getByTestId("channel-site-models").getByRole("button", { name: model }).click();
  await form.getByTestId("channel-save").click();
  await expect(form).toHaveCount(0);

  const created = (await studio.api<ModelChannel[]>("GET", "/api/channels")).find((c) => c.label === "XD Pool");
  expect(created).toMatchObject({ kind: "dsh", transport: "openai-completions", baseUrl: endpoint, models: [model], keySaved: true });

  await settings.getByTestId("channel-edit").click();
  await expect(protocol).toHaveValue("openai-completions");
  await expect(form.getByTestId("channel-models")).toHaveValue(model);
  await protocol.selectOption({ label: "Anthropic Messages" });
  await form.getByTestId("channel-models").fill("deepseek/deepseek-v4-pro");
  await form.getByTestId("channel-save").click();
  await expect(form).toHaveCount(0);
  const edited = (await studio.api<ModelChannel[]>("GET", "/api/channels")).find((c) => c.id === created?.id);
  expect(edited).toMatchObject({ models: ["deepseek/deepseek-v4-pro"], keySaved: true });
  expect(edited?.transport).toBeUndefined();
});
