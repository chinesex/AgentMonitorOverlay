import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpAppsFlyerApp, McpServerSpec, McpServerStatusSeen } from "@amo-studio/protocol";
import { MCP_SECRET_MASK } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { MCP_REQUEST_OPTIONS, readHttpMcp } from "./http-client.js";

export const APPSFLYER_URL = "https://mcp.appsflyer.com/auth/mcp";
export const APPSFLYER_REPORT_TOOL = "fetch_aggregated_data";
const appListTool = "get_apps";
const appListLimit = 500;
const unreadableAppList = "AppsFlyer 返回了无法识别的应用列表，可以手动填写 App ID。";

const queryKeys = new Set(["start_date", "end_date", "metrics", "groupings", "filters", "sort_by_metrics", "row_count", "granularity", "currency", "timezone", "time_zone", "revenue_alt"]);

export function appsFlyerSpec(spec: McpServerSpec): McpServerSpec {
  if (spec.type !== "http" || spec.url !== APPSFLYER_URL) throw new HostError("bad_request", "AppsFlyer 只读连接使用官方 HTTP 地址");
  const value = spec.headers?.Authorization?.trim() ?? "";
  if (value && value !== MCP_SECRET_MASK && !/^Bearer [\x21-\x7e]+$/.test(value)) throw new HostError("bad_request", "请填写有效的 AppsFlyer MCP Token");
  return { type: "http", url: APPSFLYER_URL, headers: { Authorization: value } };
}

export function appsFlyerFailure(error: unknown): { status: McpServerStatusSeen["status"]; message: string } {
  if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) return { status: "needs-auth", message: "AppsFlyer 拒绝了令牌，请检查令牌及应用权限" };
  if (error instanceof HostError) return { status: "failed", message: error.message };
  return { status: "failed", message: "连不上 AppsFlyer，请检查网络后再试" };
}

/** A person can choose from the apps available to the project's stored AppsFlyer MCP credential. */
export async function appsFlyerApps(authorization: string): Promise<McpAppsFlyerApp[]> {
  const token = /^Bearer ([\x21-\x7e]+)$/.exec(authorization)?.[1];
  if (!token) throw new HostError("bad_request", "请填写有效的 AppsFlyer MCP Token");

  try {
    return await readHttpMcp(APPSFLYER_URL, { Authorization: authorization }, async (client) => {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined, MCP_REQUEST_OPTIONS);
        const tool = page.tools.find((item) => item.name === appListTool);
        if (tool?.inputSchema.type === "object" && !tool.inputSchema.required?.length) {
          const result = await client.callTool({ name: appListTool, arguments: {} }, undefined, MCP_REQUEST_OPTIONS);
          if (result.isError) throw new HostError("runtime_error", "AppsFlyer 拒绝读取应用列表，请检查令牌及应用权限。");
          const part = Array.isArray(result.content) && result.content.length === 1 ? record(result.content[0]) : undefined;
          const text = part?.type === "text" && typeof part.text === "string" ? part.text : undefined;
          const payload = result.structuredContent ?? parseAppListText(text);
          return parseAppList(payload, token);
        }
        cursor = page.nextCursor;
        if (!cursor || seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      } while (seenCursors.size < 5);
      throw new HostError("runtime_error", "当前 AppsFlyer MCP 未提供可读取的应用列表，可以手动填写 App ID。");
    });
  } catch (error) {
    if (error instanceof HostError) throw error;
    if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403)) {
      throw new StreamableHTTPError(error.code, "AppsFlyer 拒绝读取应用列表，请检查令牌及应用权限。");
    }
    throw new HostError("runtime_error", "无法读取 AppsFlyer 应用列表，请检查连接后再试。");
  }
}

function parseAppListText(text: string | undefined): unknown {
  if (!text || text.length > 1_000_000) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseAppList(payload: unknown, token: string): McpAppsFlyerApp[] {
  // The provider documents pinned and unpinned apps alongside transfer requests. Only look at app collections.
  const body = record(payload);
  const value = body?.data ?? body?.result ?? payload;
  const groups = record(value);
  const collections = [value, groups?.apps, groups?.pinnedApps ?? groups?.pinned_apps ?? groups?.pinned, groups?.unpinnedApps ?? groups?.unpinned_apps ?? groups?.unpinned].filter(Array.isArray);
  if (!collections.length) throw new HostError("runtime_error", unreadableAppList);
  const apps = new Map<string, McpAppsFlyerApp>();
  for (const rows of collections) {
    for (const row of rows.slice(0, 2 * appListLimit)) {
      const app = record(row);
      const id = appLabel(app?.appId ?? app?.app_id ?? app?.id, token, 100);
      const name = appLabel(app?.appName ?? app?.app_name ?? app?.name, token, 200);
      if (!id || !/^[a-z\d][a-z\d._-]*$/i.test(id) || !name || apps.has(id)) continue;
      const platform = appLabel(app?.platform, token, 40);
      apps.set(id, { id, name, ...(platform ? { platform } : {}) });
      if (apps.size >= appListLimit) return [...apps.values()];
    }
  }
  return [...apps.values()];
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function appLabel(value: unknown, token: string, limit: number): string | undefined {
  if (typeof value !== "string" || value.length > limit || value.includes(token) || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
  return value.trim() || undefined;
}

/** The Host owns the connection and can invoke only the documented analytics tool. */
export async function appsFlyerRead(authorization: string, query?: { appId: string; args: Record<string, unknown> }) {
  const redact = <T>(value: T): T => {
    const token = JSON.stringify(authorization.slice("Bearer ".length)).slice(1, -1);
    return JSON.parse(JSON.stringify(value).replaceAll(token, MCP_SECRET_MASK)) as T;
  };
  return readHttpMcp(APPSFLYER_URL, { Authorization: authorization }, async (client) => {
    const { tools } = await client.listTools(undefined, MCP_REQUEST_OPTIONS);
    const tool = tools.find((item) => item.name === APPSFLYER_REPORT_TOOL);
    const properties = tool?.inputSchema.properties;
    if (!tool || !properties || !Object.hasOwn(properties, "app_ids")) throw new HostError("runtime_error", "AppsFlyer 未提供支持应用限定的聚合查询工具");
    if (!query) {
      const { app_ids: _bound, ...fields } = properties;
      return { name: APPSFLYER_REPORT_TOOL, querySchema: redact({ type: "object", properties: Object.fromEntries(Object.entries(fields).filter(([k]) => queryKeys.has(k))), required: tool.inputSchema.required?.filter((k) => queryKeys.has(k)) ?? [] }) };
    }
    const args = Object.fromEntries(Object.entries(query.args).filter(([key]) => queryKeys.has(key) && Object.hasOwn(properties, key)));
    const result = await client.callTool({ name: APPSFLYER_REPORT_TOOL, arguments: { ...args, app_ids: [query.appId] } }, undefined, MCP_REQUEST_OPTIONS);
    if (result.isError) throw new HostError("runtime_error", "AppsFlyer 拒绝了查询，请检查工具参数、数据范围及应用权限");
    return { name: APPSFLYER_REPORT_TOOL, appId: query.appId, retrievedAt: new Date().toISOString(), data: redact({ content: result.content, structuredContent: result.structuredContent }) };
  });
}
