import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { ClaudeRuntime } from "../../runtime/claude/claude-runtime.js";
import { BUILTIN_CLAUDE_PROVIDERS } from "../../runtime/claude/claude-env.js";
import { BUILTIN_PROFILES } from "../../runtime/profiles.js";
import { ChannelRegistry } from "../../runtime/channels.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { RuntimeRouter } from "../../runtime/runtime.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const planUrl = "https://open.bigmodel.cn/api/coding/paas/v4/models";
let store: Store;
let servers: FakeServers;
let service: HostService;
let channels: ChannelRegistry;
let credentials: StaticCredentialReader;

beforeEach(() => {
  store = new Store(":memory:");
  credentials = new StaticCredentialReader({ "glm-5.2": "test-glm-key" });
  channels = new ChannelRegistry({ kv: store, credentials, builtins: BUILTIN_PROFILES.filter((p) => p.id !== "claude-subscription"), codexProviders: {}, claudeProviders: { ...BUILTIN_CLAUDE_PROVIDERS } });
  servers = new FakeServers(channels.profiles);
  const runtime = new RuntimeRouter(store, channels.profiles, {
    codex: new CodexRuntime({ store, servers, profiles: channels.profiles }),
    claude: new ClaudeRuntime({ store, credentials, profiles: channels.profiles, providers: channels.claudeProviders, claudeHome: "." }),
  });
  service = new HostService(store, runtime, channels.profiles, { channels, credentials });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await servers.close();
  store.close();
});

it("uses current provider lists and preserves channel settings and preferences", async () => {
  const relay = channels.create({ kind: "codex", label: "中转", model: "existing", baseUrl: "https://relay.example/v1", key: "test-relay-key" });
  service.config.updateSettings({ modelPrefs: { [relay.id]: { model: "new-relay-model", order: ["new-relay-model", "existing"], permission: "full-auto" } } });
  const fetchModelList = vi.fn(async (url: URL | string, options?: RequestInit) => {
    expect(options?.redirect).toBe("error");
    if (String(url) === planUrl) {
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer test-glm-key");
      return Response.json({ data: [{ id: "glm-new" }] });
    }
    expect(String(url)).toBe("https://relay.example/v1/models");
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer test-relay-key");
    return Response.json({ data: [{ id: "new-relay-model" }, { id: "new-relay-model" }] });
  });
  vi.stubGlobal("fetch", fetchModelList);

  expect((await service.config.choices("claude-glm")).models.map((m) => m.id)).not.toContain("glm-new");
  const result = await service.channels.refreshModels();
  expect(result).toEqual(expect.arrayContaining([
    expect.objectContaining({ profileId: "codex-default", status: "updated" }),
    expect.objectContaining({ profileId: "claude-glm", status: "updated", count: 1 }),
    expect.objectContaining({ profileId: "dsh-deepseek", status: "unsupported" }),
    expect.objectContaining({ profileId: relay.id, status: "updated", count: 1 }),
  ]));
  expect(JSON.stringify(result)).not.toContain("test-glm-key");
  expect((await service.config.choices("claude-glm")).models).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "glm-new" }), expect.objectContaining({ id: "glm-5.3[1m]", isDefault: true }),
  ]));
  const choices = await service.config.choices(relay.id);
  expect(choices.models.map((m) => m.id)).toEqual(["new-relay-model", "existing"]);
  expect(choices.models[0]?.isDefault).toBe(true);
  expect(choices.defaultPermission).toBe("full-auto");
  expect(channels.get(relay.id)).toEqual(relay);
  expect(credentials.read(channels.profiles.find((p) => p.id === relay.id)!.credentialId!)).toBe("test-relay-key");

  fetchModelList.mockImplementation(async () => Response.json({ data: [] }));
  expect(await service.channels.refreshModels()).toContainEqual(expect.objectContaining({ profileId: relay.id, status: "failed" }));
  expect((await service.config.choices(relay.id)).models).toEqual(choices.models);
});

it("drops a catalog fetched for an endpoint edited while the request was in flight", async () => {
  const relay = channels.create({ kind: "codex", label: "中转", baseUrl: "https://old.example/v1", key: "test-relay-key" });
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { respond = resolve; });
  vi.stubGlobal("fetch", (url: URL | string) => String(url) === planUrl ? Response.json({ data: [{ id: "glm-new" }] }) : pending);
  const refresh = service.channels.refreshModels();
  channels.update(relay.id, { baseUrl: "https://new.example/v1" });
  respond(Response.json({ data: [{ id: "old-provider-model" }] }));
  expect(await refresh).toContainEqual(expect.objectContaining({ profileId: relay.id, status: "failed" }));
  expect((await service.config.choices(relay.id)).models.map((m) => m.id)).not.toContain("old-provider-model");
});
