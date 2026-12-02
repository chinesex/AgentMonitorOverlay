import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const MCP_REQUEST_OPTIONS = { timeout: 20_000 };

/** A short-lived connection for Host-managed integrations. Credentials stay in this process. */
export async function readHttpMcp<T>(url: string, headers: Record<string, string>, read: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "AMO Studio", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers, redirect: "error" },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  try {
    await client.connect(transport, MCP_REQUEST_OPTIONS);
    return await read(client);
  } finally {
    await client.close();
  }
}
