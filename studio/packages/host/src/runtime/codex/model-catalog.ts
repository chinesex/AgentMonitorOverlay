import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelOption, ModelProfile, codex } from "@amo-studio/protocol";
import { toModelOption } from "./account.js";
import type { CodexRpcClient } from "./rpc-client.js";

/** T3 Code also waits for Codex's own startup refresh before trusting a warm catalog from disk. */
export async function waitForCodexCatalog(cacheFile: string, since: number): Promise<boolean> {
  const deadline = Date.now() + 3_000;
  do {
    try {
      const cache = JSON.parse(await readFile(cacheFile, "utf8")) as { fetched_at?: string } | null;
      if (cache?.fetched_at && Date.parse(cache.fetched_at) >= since) return true;
    } catch {
      // Older binaries or a signed-out process may not have a catalog file yet.
    }
    await delay(100);
  } while (Date.now() < deadline);
  return false;
}

/** The active app-server supplies the models for its own authenticated provider and filters the default picker. */
export async function listCodexModels(client: CodexRpcClient, profile: ModelProfile): Promise<ModelOption[]> {
  const models = new Map<string, ModelOption>();
  const cursors = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const page: codex.v2.ModelListResponse = await client.request("model/list", cursor ? { cursor } : {});
    for (const model of page.data) {
      if (model.model && !model.hidden && !models.has(model.model)) models.set(model.model, toModelOption(model, profile));
    }
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || cursors.size === 20)) throw new Error("Codex 返回了无效的型号分页信息");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return [...models.values()];
}
