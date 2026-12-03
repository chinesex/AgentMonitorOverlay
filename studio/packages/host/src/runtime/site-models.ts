// A DSH channel's 从网址读取 (2026-10-19): the model names a relay lists. Relays answer the OpenAI-style listing at
// {baseUrl}/v1/models (New API, Sub2API) or, for an address already ending in /v1, at {baseUrl}/models; the key goes
// both ways relays accept it. Only the names come back; nothing of the key is ever in an error.

const trimSlash = (s: string) => s.replace(/\/+$/, "");

export const GLM_MODELS_URL = "https://open.bigmodel.cn/api/coding/paas/v4/models";

export class SiteModelError extends Error {
  constructor(message: string, readonly unsupported = false) {
    super(message);
  }
}

export type ModelListAuth = "bearer" | "x-api-key" | "compatible";

export function listSiteModels(baseUrl: string, key: string, timeoutMs = 10_000, auth: ModelListAuth = "compatible"): Promise<string[]> {
  const base = new URL(baseUrl);
  const path = trimSlash(base.pathname);
  const paths = /\/v\d+$/.test(path) ? [`${path}/models`] : [`${path}/v1/models`, `${path}/models`];
  return listModelsAt(paths.map((p) => Object.assign(new URL(base), { pathname: p }).href), key, auth, timeoutMs);
}

export async function listModelsAt(urls: readonly string[], key: string, auth: ModelListAuth, timeoutMs = 10_000): Promise<string[]> {
  const headers = {
    ...(auth !== "x-api-key" ? { authorization: `Bearer ${key}` } : {}),
    ...(auth !== "bearer" ? { "x-api-key": key } : {}),
    "anthropic-version": "2023-06-01",
  };
  let failure: SiteModelError | undefined;
  for (const url of urls) {
    try {
      return await readPages(url, headers, key, AbortSignal.timeout(timeoutMs));
    } catch (err) {
      const next = err instanceof SiteModelError ? err : new SiteModelError("连接型号接口失败，请检查网址和网络");
      if (!failure || failure.unsupported) failure = next;
    }
  }
  throw failure ?? new SiteModelError("没有读到型号列表");
}

async function readPages(endpoint: string, headers: Record<string, string>, key: string, signal: AbortSignal): Promise<string[]> {
  const url = new URL(endpoint);
  const names = new Set<string>();
  const cursors = new Set<string>();
  while (true) {
    // Provider credentials only go to the configured address, including on pagination and HTTP redirects.
    const res = await fetch(url, { headers, signal, redirect: "error" });
    if (res.status === 401 || res.status === 403) throw new SiteModelError(`渠道未授权读取型号（HTTP ${res.status}），请确认 API Key 和权限`);
    if (!res.ok) throw new SiteModelError(`型号接口返回 HTTP ${res.status}`, [404, 405, 501].includes(res.status));
    const body = await res.json().catch(() => null) as { data?: unknown; models?: unknown; has_more?: boolean; last_id?: string } | null;
    const list = body?.data ?? body?.models;
    if (!Array.isArray(list)) throw new SiteModelError("接口没有返回型号列表", true);
    for (const entry of list) {
      const item = entry as { id?: unknown; name?: unknown } | null;
      const name = typeof entry === "string" ? entry : (item?.id ?? item?.name);
      if (typeof name === "string" && name.length > 0 && name.length <= 199 && !/[\s\x00-\x1f\x7f]/.test(name) && name !== key && (key.length < 8 || !name.includes(key))) names.add(name);
    }
    if (!body?.has_more) return [...names];
    const cursor = body.last_id;
    if (!cursor || cursors.has(cursor) || cursors.size === 20) throw new SiteModelError("型号接口返回了无效的分页信息");
    cursors.add(cursor);
    url.searchParams.set("after_id", cursor);
  }
}
