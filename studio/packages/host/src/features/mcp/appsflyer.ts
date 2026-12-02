import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerSpec, McpServerStatusSeen } from "@amo-studio/protocol";
import { MCP_SECRET_MASK } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { MCP_REQUEST_OPTIONS, readHttpMcp } from "./http-client.js";

export const APPSFLYER_URL = "https://mcp.appsflyer.com/auth/mcp";
export const APPSFLYER_REPORT_TOOL = "fetch_aggregated_data";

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
