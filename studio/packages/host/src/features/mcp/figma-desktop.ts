import type { McpServerSpec } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { MCP_REQUEST_OPTIONS, readHttpMcp } from "./http-client.js";

export const FIGMA_DESKTOP_URL = "http://127.0.0.1:3845/mcp";
export const FIGMA_READ_TOOLS = ["get_metadata", "get_design_context", "get_variable_defs", "get_code_connect_map"] as const;

export function figmaDesktopSpec(spec: McpServerSpec): McpServerSpec {
  if (spec.type !== "http" || spec.url !== FIGMA_DESKTOP_URL || spec.headers) throw new HostError("bad_request", "Figma 桌面连接使用官方本地地址，由桌面应用授权");
  return { type: "http", url: FIGMA_DESKTOP_URL };
}

export function figmaTarget(link: string) {
  const url = URL.parse(link);
  const fileKey = url?.pathname.match(/^\/(?:design|file)\/([A-Za-z0-9]+)(?:\/|$)/)?.[1];
  if (!url || url.protocol !== "https:" || !["figma.com", "www.figma.com"].includes(url.hostname) || !fileKey) throw new HostError("bad_request", "请在游戏工作台绑定 Figma Design 文件链接");
  const nodeId = url.searchParams.get("node-id")?.replaceAll("-", ":");
  if (nodeId && !/^\d+:\d+$/.test(nodeId)) throw new HostError("bad_request", "Figma 节点链接无效，请重新从 Figma 复制链接");
  return { fileKey, ...(nodeId ? { nodeId } : {}) };
}

export async function figmaDesktopRead(query?: { target: ReturnType<typeof figmaTarget>; tool: string }) {
  if (query && !FIGMA_READ_TOOLS.some((name) => name === query.tool)) throw new HostError("bad_request", "只允许读取 Figma 的图层、设计、变量和组件映射");
  return readHttpMcp(FIGMA_DESKTOP_URL, {}, async (client) => {
    const listed = (await client.listTools(undefined, MCP_REQUEST_OPTIONS)).tools;
    const tools = FIGMA_READ_TOOLS.filter((name) => listed.some((t) => t.name === name && Object.hasOwn(t.inputSchema.properties ?? {}, "fileKey")));
    const selectionOnly = !tools.length && listed.some((tool) => tool.name === "get_design_context");
    if (!query && selectionOnly) return { tools, selectionOnly };
    if (!tools.length) throw new HostError("runtime_error", "Figma 桌面 MCP 只能读取当前选区，无法限定到项目绑定的文件");
    if (!query) return { tools };
    const tool = listed.find((t) => t.name === query.tool);
    if (!tool || !tools.some((name) => name === query.tool)) throw new HostError("runtime_error", "当前 Figma 桌面 MCP 无法将此工具限定到项目绑定的文件");
    if (query.target.nodeId && !Object.hasOwn(tool.inputSchema.properties ?? {}, "nodeId")) throw new HostError("runtime_error", "当前 Figma 桌面 MCP 无法将此工具限定到项目绑定的节点");
    const result = await client.callTool({ name: query.tool, arguments: query.target }, undefined, MCP_REQUEST_OPTIONS);
    if (result.isError) throw new HostError("runtime_error", "Figma 拒绝了读取，请打开绑定文件并选中页面或图层后重试");
    return { tools, target: query.target, data: { content: result.content, structuredContent: result.structuredContent } };
  });
}

/** Person-only fallback. The desktop app owns the active file and selection for this request. */
export async function readDesktopSelection() {
  return readHttpMcp(FIGMA_DESKTOP_URL, {}, async (client) => {
    const result = await client.callTool({ name: "get_design_context", arguments: {} }, undefined, MCP_REQUEST_OPTIONS);
    if (result.isError) throw new HostError("runtime_error", "Figma 未返回选区，请在桌面应用里选中对应页面或图层");
    const parts = Array.isArray(result.content) ? result.content : [];
    const text = parts.flatMap((part: unknown) => part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string" ? [part.text] : []).join("\n");
    if (!text) throw new HostError("runtime_error", "Figma 未返回可显示的选区文本");
    const limit = 16_000;
    return { text: text.slice(0, limit), truncated: text.length > limit };
  });
}
