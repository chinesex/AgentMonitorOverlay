import { z } from "zod";
import { MCP_SOURCE_LABELS, type McpEntry } from "@amo-studio/protocol";
import { answer, fail, json, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { HostError } from "../../core/shared.js";
import { FIGMA_READ_TOOLS } from "./figma-desktop.js";

/** An entry as an agent reads it. */
const shown = (e: McpEntry) => ({
  name: e.name,
  from: MCP_SOURCE_LABELS[e.source],
  ...(e.summary ? { runs: e.summary } : {}),
  on: e.on,
  ...(e.note ? { note: e.note } : {}),
  ...(e.provider === "appsflyer" ? { tools: ["appsflyer_schema", "appsflyer_query"] } : {}),
  ...(e.provider === "figma-desktop" ? { tools: ["figma_read"] } : {}),
  ...(e.status ? { lastStatus: e.status.status, ...(e.status.error ? { error: e.status.error } : {}) } : {}),
});

/** The AMO MCP tools of this feature (gathered in mcp/tools.ts). */
export function mcpTools({ service, caller }: ToolContext): AmoTool[] {
  const read = async (run: (sessionId: string) => Promise<unknown>) => {
    if (!caller) return fail("项目连接查询需要 AMO 会话身份");
    try {
      return json(await run(caller.sessionId));
    } catch (err) {
      if (err instanceof HostError) return fail(err.message);
      throw err;
    }
  };
  return [
    {
      name: "appsflyer_schema",
      title: "AppsFlyer 聚合查询参数",
      description: "Read the current AppsFlyer aggregate report schema. Studio supplies the App ID bound to your project. Use the schema to discover available date, metric, grouping and filtering parameters.",
      inputSchema: {},
      readOnly: true,
      autoApprove: true,
      run: () => read((sessionId) => service.mcp.appsFlyer(sessionId)),
    },
    {
      name: "appsflyer_query",
      title: "AppsFlyer 只读聚合查询",
      description: "Read AppsFlyer aggregate analytics for the App ID bound to your project. Use appsflyer_schema first. Report date coverage, timezone and currency as supplied by AppsFlyer, and mark unavailable information as unknown. RetrievedAt is the retrieval time.",
      inputSchema: { arguments: z.record(z.string(), z.unknown()) },
      readOnly: true,
      autoApprove: true,
      run: (args) => read((sessionId) => service.mcp.appsFlyer(sessionId, args.arguments as Record<string, unknown>)),
    },
    {
      name: "figma_read",
      title: "Figma 项目只读",
      description: "Read metadata, design context, variables or component mappings through Figma desktop. Studio supplies the file and node from the project's Figma link. The tool requires a desktop MCP that accepts the bound file and node.",
      inputSchema: { tool: z.enum(FIGMA_READ_TOOLS) },
      readOnly: true,
      autoApprove: true,
      run: (args) => read((sessionId) => service.mcp.figmaRead(sessionId, String(args.tool))),
    },
    {
      name: "mcp_server_list",
      title: "MCP 列表",
      description:
        "The MCP servers Studio gives sessions besides amo (设置 → MCP): Studio's own, the person's Claude Code ones (~/.claude.json, a project's .mcp.json) and ones seen in Claude sessions, with whether each is on in your session and its last known status. No secrets. To connect a new one, use mcp_server_save.",
      inputSchema: {},
      readOnly: true,
      autoApprove: true,
      run: async () => {
        if (!caller) return answer(() => service.mcp.state().entries.map(shown));
        try {
          const s = await service.mcp.session(caller.sessionId);
          return json({ yourSession: { runtime: s.runtime, perSession: s.perSession }, servers: s.entries.map(shown) });
        } catch (err) {
          if (err instanceof HostError) return fail(err.message);
          throw err;
        }
      },
    },
    {
      name: "mcp_server_save",
      title: "接入 MCP",
      description: [
        "When the person asks to connect an MCP server: add it to Studio (no id) or change one of Studio's (id from 设置 → MCP / mcp_server_list's Studio entries). The person approves each save, seeing what it runs.",
        'config: the server\'s entry as in Claude Code\'s mcpServers — {"command":"npx","args":["-y","pkg"],"env":{…}} for a program on this computer, {"type":"http","url":"https://…","headers":{…}} (or "sse") for a remote one. Look its setup up in the server\'s own docs.',
        "Never put a key or token in the config yourself. Leave its env or header value empty for the person to fill in. For a new connection, projectOnly limits it to your current project; use 编辑项目 → MCP for its settings.",
        "on defaults to true within the saved scope. enableHere also turns it on in your Claude or DeepSeek session. Codex uses only global custom servers and applies changes at app-server startup. The built-in AppsFlyer and Figma project integrations are configured by the person.",
      ].join(" "),
      inputSchema: {
        id: z.string().optional(),
        name: z.string().optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        on: z.boolean().optional(),
        note: z.string().optional(),
        enableHere: z.boolean().optional(),
        projectOnly: z.boolean().optional(),
      },
      readOnly: false,
      autoApprove: false,
      run: async (args) => {
        if (!caller && (args.enableHere || args.projectOnly)) return fail("这次调用没有 AMO 会话身份，不能指定当前项目或会话。");
        try {
          const workspaceId = args.projectOnly && caller ? service.store.getSession(caller.sessionId)?.workspaceId : undefined;
          if (args.projectOnly && !workspaceId) return fail("找不到调用方的项目。");
          if (args.id !== undefined && args.projectOnly) return fail("项目范围在新建时指定，保存后的连接不能改范围。");
          const body = { ...(args.name !== undefined ? { name: args.name } : {}), ...(args.config !== undefined ? { spec: args.config } : {}), ...(args.on !== undefined ? { on: args.on } : {}), ...(args.note !== undefined ? { note: args.note } : {}), ...(workspaceId ? { workspaceId } : {}) };
          const server = args.id === undefined ? service.mcp.create(body, "agent") : service.mcp.update(String(args.id), body, "agent", caller?.sessionId);
          const missing = [...Object.entries(server.spec.env ?? {}), ...Object.entries(server.spec.headers ?? {})].filter(([, v]) => !v).map(([k]) => k);
          const scopedCodex = !!server.workspaceId && caller && service.store.getSession(caller.sessionId)?.runtime === "codex";
          const here = args.enableHere && caller && !scopedCodex ? await service.mcp.enableFor(caller.sessionId, server.name) : null;
          return json({
            saved: { id: server.id, name: server.name, on: server.on },
            ...(missing.length ? { toFill: `这些值是空的，请人到 ${server.workspaceId ? "编辑项目 → MCP" : "设置 → MCP"} 里填：${missing.join("、")}` } : {}),
            ...(args.enableHere && scopedCodex ? { yourSession: "Codex 的共享进程无法启用自定义项目 MCP" } : {}),
            ...(here ? { yourSession: here === "now" ? "已在你的会话里启用：下一次调用工具时就能用" : here === "next-message" || here === "after-turn" ? "已在你的会话里启用：从人的下一条消息起可用" : "Codex 会话要等它的 app-server 下次启动" } : {}),
          });
        } catch (err) {
          if (err instanceof HostError) return fail(err.message);
          throw err;
        }
      },
    },
  ];
}

