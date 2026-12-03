import type {
  GameMcpConnection,
  GameMcpDiscovery,
  GameMcpResult,
  GameMcpSettingsInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useId, useState, type FormEvent } from "react";

import { formatAccessTimestamp } from "../settings/ConnectionsSettings.logic";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { fieldText, WorkbenchError, WorkbenchInput } from "./WorkbenchFields";
import type { WriteCommand } from "./workbenchTypes";

type Kind = GameMcpConnection["kind"];
type Preset = { readonly kind: Kind; readonly name: string };
const presets = [
  { kind: "figma-desktop", name: "Figma Desktop" },
  { kind: "figma", name: "Figma" },
  { kind: "appsflyer", name: "AppsFlyer" },
  { kind: "custom", name: "" },
] as const satisfies readonly Preset[];

const isArguments = Schema.is(Schema.Record(Schema.String, Schema.Json));
function parseArguments(raw: string) {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    return isArguments(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function McpEditor({
  preset,
  connection,
  write,
  close,
}: {
  preset: Preset;
  connection?: GameMcpConnection | undefined;
  write: WriteCommand;
  close: (id?: string) => void;
}) {
  const gt = useGT();
  const argsId = useId();
  const [transportType, setTransportType] = useState(connection?.transport.type ?? "http");
  const [clearCredential, setClearCredential] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isFigma = preset.kind === "figma" || preset.kind === "figma-desktop";
  const isCustom = preset.kind === "custom";
  const showBearer = preset.kind !== "figma-desktop" && transportType === "http";
  const connectionTransport = connection?.transport;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !write.allowed || (transportType === "stdio" && !write.canUseStdio)) return;
    const form = new FormData(event.currentTarget);
    const token = showBearer && !clearCredential ? fieldText(form, "token") : "";
    const figmaUrl = fieldText(form, "figmaUrl");
    const appId = fieldText(form, "appId");
    const transport: GameMcpSettingsInput["transport"] = !isCustom
      ? undefined
      : transportType === "http"
        ? { type: "http", url: fieldText(form, "url") }
        : {
            type: "stdio",
            command: fieldText(form, "command"),
            args: fieldText(form, "args")
              .split(/\r?\n/)
              .map((arg) => arg.trim())
              .filter(Boolean),
          };
    setBusy(true);
    setError(null);
    const result = await write.run({
      type: "saveMcp",
      input: {
        ...(connection ? { id: connection.id } : {}),
        kind: preset.kind,
        name: fieldText(form, "name"),
        ...(transport ? { transport } : {}),
        binding: { ...(figmaUrl ? { figmaUrl } : {}), ...(appId ? { appId } : {}) },
        ...(clearCredential ? { bearerToken: null } : token ? { bearerToken: token } : {}),
      },
    });
    setBusy(false);
    if (!result.ok) setError(result.error);
    else if (result.value.type === "saveMcp") close(result.value.connection.id);
  }

  return (
    <form
      className="space-y-3 rounded-lg border border-border p-3"
      onSubmit={(event) => void submit(event)}
    >
      <fieldset className="grid min-w-0 gap-3" disabled={busy || !write.allowed}>
        <WorkbenchInput
          label={gt("Connection name")}
          name="name"
          defaultValue={connection?.name ?? preset.name}
          required
          maxLength={100}
        />
        {preset.kind === "figma-desktop" && (
          <p className="text-sm text-muted-foreground">
            <T>Enable the MCP server in Figma Desktop on the machine hosting this checkout.</T>
          </p>
        )}
        {preset.kind === "figma" && (
          <p className="text-sm text-muted-foreground">
            <T>Use an authorized Figma MCP bearer token or connect through Figma Desktop.</T>
          </p>
        )}
        {preset.kind === "appsflyer" && (
          <p className="text-sm text-muted-foreground">
            <T>Use your AppsFlyer MCP credential and bind this connection to one app.</T>
          </p>
        )}
        {isFigma && (
          <WorkbenchInput
            label={gt("Figma file or node URL")}
            name="figmaUrl"
            defaultValue={connection?.binding.figmaUrl}
            type="url"
            maxLength={2048}
          />
        )}
        {preset.kind === "appsflyer" && (
          <WorkbenchInput
            label={gt("AppsFlyer App ID")}
            name="appId"
            defaultValue={connection?.binding.appId}
            maxLength={128}
          />
        )}
        {isCustom && (
          <div className="space-y-3">
            <Select
              value={transportType}
              onValueChange={(value) => {
                if (value === "http" || value === "stdio") setTransportType(value);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("MCP transport")}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="stdio" disabled={!write.canUseStdio}>
                  stdio
                </SelectItem>
              </SelectPopup>
            </Select>
            {transportType === "http" ? (
              <WorkbenchInput
                label={gt("MCP endpoint")}
                name="url"
                type="url"
                maxLength={2048}
                required
                placeholder="https://service.example/mcp"
                defaultValue={
                  connectionTransport?.type === "http" ? connectionTransport.url : undefined
                }
              />
            ) : (
              <>
                <WorkbenchInput
                  label={gt("Absolute executable path")}
                  name="command"
                  maxLength={2048}
                  required
                  defaultValue={
                    connectionTransport?.type === "stdio" ? connectionTransport.command : undefined
                  }
                />
                <div className="space-y-1.5">
                  <Label htmlFor={argsId}>
                    <T>Arguments, one per line</T>
                  </Label>
                  <Textarea
                    id={argsId}
                    name="args"
                    size="sm"
                    rows={2}
                    defaultValue={
                      connectionTransport?.type === "stdio"
                        ? connectionTransport.args?.join("\n")
                        : undefined
                    }
                  />
                </div>
              </>
            )}
          </div>
        )}
        {showBearer && (
          <>
            <WorkbenchInput
              label={connection?.hasCredential ? gt("Replace bearer token") : gt("Bearer token")}
              name="token"
              type="password"
              autoComplete="off"
              maxLength={8192}
              disabled={clearCredential}
            />
            {connection?.hasCredential && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="accent-primary"
                  checked={clearCredential}
                  onChange={(event) => setClearCredential(event.target.checked)}
                />
                <T>Remove saved credential</T>
              </label>
            )}
          </>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            type="submit"
            disabled={transportType === "stdio" && !write.canUseStdio}
          >
            {busy ? gt("Saving connection…") : gt("Save connection")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => close()}>
            <T>Cancel</T>
          </Button>
        </div>
      </fieldset>
      <WorkbenchError>{error}</WorkbenchError>
    </form>
  );
}

function ConnectionPanel({
  connection,
  write,
  edit,
  removed,
}: {
  connection: GameMcpConnection;
  write: WriteCommand;
  edit: () => void;
  removed: () => void;
}) {
  const gt = useGT();
  const argumentsId = useId();
  const [busy, setBusy] = useState<"discover" | "read" | "remove" | null>(null);
  const [discovery, setDiscovery] = useState<GameMcpDiscovery | null>(null);
  const [result, setResult] = useState<GameMcpResult | null>(null);
  const [toolName, setToolName] = useState<string | null>(null);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tools = discovery?.tools ?? [];
  const readTools = tools.filter((tool) => tool.readOnly);
  const activeTool = readTools.find((tool) => tool.name === toolName) ?? readTools[0];
  const status = discovery
    ? {
        connected: gt("Connected"),
        "needs-auth": gt("Authentication required"),
        unavailable: gt("Unavailable"),
      }[discovery.status]
    : gt("Connection unchecked");
  const binding = connection.binding.figmaUrl ?? connection.binding.appId;

  async function discover() {
    setBusy("discover");
    setError(null);
    setResult(null);
    const response = await write.run({ type: "discoverMcp", id: connection.id });
    setBusy(null);
    if (!response.ok) {
      setDiscovery(null);
      setError(response.error);
    } else if (response.value.type === "discoverMcp") {
      setDiscovery(response.value.discovery);
    }
  }

  async function query(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeTool || busy || !write.allowed) return;
    const args = parseArguments(fieldText(new FormData(event.currentTarget), "arguments"));
    if (args === null) {
      setError(gt("Enter the tool arguments as a JSON object."));
      return;
    }
    setBusy("read");
    setError(null);
    setResult(null);
    const response = await write.run({
      type: "readMcp",
      id: connection.id,
      tool: activeTool.name,
      arguments: args,
    });
    setBusy(null);
    if (!response.ok) setError(response.error);
    else if (response.value.type === "readMcp") setResult(response.value.result);
  }

  async function remove() {
    setBusy("remove");
    setError(null);
    const response = await write.run({ type: "removeMcp", id: connection.id });
    setBusy(null);
    if (!response.ok) setError(response.error);
    else if (response.value.type === "removeMcp") removed();
  }

  return (
    <section className="space-y-3 rounded-lg border border-border p-3" aria-label={connection.name}>
      <div className="space-y-1">
        <h4 className="text-sm font-medium">{connection.name}</h4>
        <p className="font-mono text-xs text-muted-foreground wrap-anywhere">
          {connection.transport.type === "http"
            ? connection.transport.url
            : connection.transport.command}
        </p>
        {binding && (
          <p className="text-sm wrap-anywhere">{gt("Binding: {value}", { value: binding })}</p>
        )}
        {connection.hasCredential && (
          <p className="text-xs text-muted-foreground">
            <T>Bearer credential saved</T>
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy !== null || !write.allowed}
          onClick={() => void discover()}
        >
          {busy === "discover" ? gt("Checking connection…") : gt("Test connection")}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null || !write.allowed} onClick={edit}>
          <T>Edit connection</T>
        </Button>
        <Button
          size="sm"
          variant="ghost-destructive"
          disabled={busy !== null || !write.allowed}
          onClick={() => setConfirmRemoval(true)}
        >
          <T>Remove connection</T>
        </Button>
      </div>
      {confirmRemoval && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm">
            {gt("Remove {name} from this project checkout?", { name: connection.name })}
          </p>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={busy !== null || !write.allowed}
            onClick={() => void remove()}
          >
            <T>Remove</T>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy === "remove"}
            onClick={() => setConfirmRemoval(false)}
          >
            <T>Cancel</T>
          </Button>
        </div>
      )}
      <div aria-live="polite" className="space-y-1 text-sm">
        <p className="font-medium">{status}</p>
        {discovery && (
          <p className="text-muted-foreground">
            {gt("Last checked {time}", { time: formatAccessTimestamp(discovery.checkedAt) })}
          </p>
        )}
        {discovery?.message && (
          <p className="text-muted-foreground wrap-anywhere">{discovery.message}</p>
        )}
      </div>
      {tools.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">
            <T>Discovered tools</T>
          </summary>
          <ul className="mt-1.5 max-h-52 space-y-1 overflow-auto">
            {tools.map((tool) => (
              <li key={tool.name} className="flex flex-wrap items-baseline gap-x-2 wrap-anywhere">
                <code className="text-xs">{tool.name}</code>
                <span className="text-xs text-muted-foreground">
                  {tool.readOnly ? gt("Read") : gt("Unavailable for reads")}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {discovery?.status === "connected" && !activeTool && (
        <p className="text-sm text-muted-foreground">
          <T>No readable tools for this connection and project binding.</T>
        </p>
      )}
      {activeTool && (
        <form className="space-y-2" onSubmit={(event) => void query(event)}>
          <fieldset className="space-y-2" disabled={busy !== null || !write.allowed}>
            <Select
              value={activeTool.name}
              onValueChange={(value) => {
                setToolName(value);
                setResult(null);
                setError(null);
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Read tool")}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {readTools.map((tool) => (
                  <SelectItem key={tool.name} value={tool.name}>
                    {tool.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <details className="text-sm">
              <summary className="cursor-pointer">
                <T>Tool input schema</T>
              </summary>
              <pre className="mt-2 max-h-60 overflow-auto rounded-lg bg-muted p-2 text-xs">
                {JSON.stringify(activeTool.inputSchema, null, 2)}
              </pre>
            </details>
            <div className="space-y-1.5">
              <Label htmlFor={argumentsId}>
                <T>Arguments as JSON</T>
              </Label>
              <Textarea
                key={activeTool.name}
                id={argumentsId}
                name="arguments"
                size="sm"
                rows={2}
                placeholder="{}"
              />
            </div>
            <Button size="sm" type="submit">
              {busy === "read" ? gt("Reading…") : gt("Run read query")}
            </Button>
          </fieldset>
        </form>
      )}
      <WorkbenchError>{error}</WorkbenchError>
      {result && (
        <section className="space-y-1.5" aria-label={gt("Read result")}>
          <p className="text-sm font-medium" role="status">
            {gt("Received at {time}", { time: formatAccessTimestamp(result.retrievedAt) })}
          </p>
          <pre className="max-h-80 overflow-auto rounded-lg bg-muted p-2 text-xs">
            {JSON.stringify(result.data, null, 2)}
          </pre>
        </section>
      )}
    </section>
  );
}

type Editor = { preset: Preset; connection?: GameMcpConnection };
export function McpPanel({
  connections,
  write,
}: {
  connections: readonly GameMcpConnection[];
  write: WriteCommand;
}) {
  const gt = useGT();
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const active = connections.find((connection) => connection.id === activeId) ?? connections[0];
  return (
    <section className="space-y-3" aria-label={gt("MCP connections")}>
      <p className="text-sm text-muted-foreground">
        <T>
          Connect this checkout to design files, attribution reports or a compatible MCP server.
        </T>
      </p>
      <div className="flex flex-wrap gap-2">
        {presets.map((preset) => (
          <Button
            key={preset.kind}
            size="sm"
            variant="outline"
            disabled={!write.allowed || editor !== null}
            onClick={() => {
              setEditor({ preset });
            }}
          >
            {preset.name || gt("Add custom MCP")}
          </Button>
        ))}
      </div>
      {editor ? (
        <McpEditor
          key={editor.connection?.id ?? editor.preset.kind}
          preset={editor.preset}
          connection={editor.connection}
          write={write}
          close={(id) => {
            if (id !== undefined) setActiveId(id);
            setEditor(null);
          }}
        />
      ) : active ? (
        <div className="space-y-3">
          <Select value={active.id} onValueChange={setActiveId}>
            <SelectTrigger size="sm" aria-label={gt("Saved connection")}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {connections.map((connection) => (
                <SelectItem key={connection.id} value={connection.id}>
                  {connection.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <ConnectionPanel
            key={active.id}
            connection={active}
            write={write}
            edit={() => {
              const preset = presets.find((candidate) => candidate.kind === active.kind);
              if (preset) setEditor({ preset, connection: active });
            }}
            removed={() => setActiveId(null)}
          />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>No MCP connections configured for this checkout.</T>
        </p>
      )}
    </section>
  );
}
