import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeTempDir, startFakeAppServer, type FakeAppServerOptions } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { BUILTIN_PROFILES } from "../profiles.js";
import { CodexRuntime } from "./codex-runtime.js";
import { FakeServers } from "./fake-servers.test-support.js";

const profile = BUILTIN_PROFILES.find((entry) => entry.id === "codex-default")!;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});

function model(id: string, name: string, extra: { isDefault?: boolean; hidden?: boolean } = {}) {
  return {
    id, model: id, displayName: name, description: "", hidden: false, isDefault: false,
    supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high", serviceTiers: [],
    ...extra,
  };
}

const legacy = model("fixture-luna", "GPT Luna · Legacy");
const current = model("fixture-current", "GPT Current", { isDefault: true });
const other = model("fixture-other", "GPT Other");

async function fixture(options: FakeAppServerOptions, cache?: { file: string; started: number }) {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const app = await startFakeAppServer(options);
  const servers = new FakeServers([profile]);
  cleanups.push(() => servers.close());
  servers.fakes.set(profile.id, app);
  const ensure = servers.ensure.bind(servers);
  servers.ensure = async (id) => {
    const handle = await ensure(id);
    if (cache) handle.modelCatalog = { cacheFile: cache.file, spawnedAt: cache.started };
    return handle;
  };
  const runtime = new CodexRuntime({ store, servers, profiles: [profile] });
  const service = new HostService(store, runtime, [profile]);
  return { service, app };
}

it("uses the refreshed authenticated Codex catalog, through every page and without hidden or duplicate models", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-model-catalog-"));
  cleanups.push(() => removeTempDir(dir));
  const file = join(dir, "models_cache.json");
  const started = Date.now();
  writeFileSync(file, JSON.stringify({ fetched_at: new Date(started - 60_000).toISOString() }));
  let refreshed = false;
  const { service, app } = await fixture({
    account: "chatgpt",
    modelList: ({ cursor }) => {
      if (!refreshed) {
        setTimeout(() => {
          refreshed = true;
          // The runtime may use this file as a freshness marker only. The list must come from the active RPC.
          writeFileSync(file, JSON.stringify({ fetched_at: new Date().toISOString(), models: [model("unverified-id", "Unverified")] }));
        }, 25);
        return { data: [legacy] };
      }
      if (cursor === "second") return { data: [other, current, model("hidden", "Internal", { hidden: true })] };
      return { data: [current, legacy], nextCursor: "second" };
    },
  }, { file, started });
  expect((await service.config.choices(profile.id)).models).toMatchObject([
    { id: current.id, isDefault: true }, { id: legacy.id }, { id: other.id },
  ]);
  expect(app.calls.filter((call) => call.method === "model/list").map((call) => call.params)).toEqual([{}, {}, { cursor: "second" }]);
  expect(await service.channels.refreshModels()).toEqual([
    expect.objectContaining({ profileId: profile.id, status: "updated", count: 3 }),
  ]);
});

it("does not promote unverified models while signed out or when the account has one visible model", async () => {
  const signedOut = await fixture({ account: null, modelList: () => ({ data: [legacy, current] }) });
  await expect(signedOut.service.config.choices(profile.id)).rejects.toThrow("请先登录 Codex");
  expect(signedOut.app.calls.some((call) => call.method === "model/list")).toBe(false);
  const connected = await fixture({ account: "chatgpt", modelList: () => ({ data: [legacy] }) });
  expect((await connected.service.config.choices(profile.id)).models.map((entry) => entry.id)).toEqual([legacy.id]);
});
