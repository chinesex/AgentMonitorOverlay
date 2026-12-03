import { useEffect, useState } from "react";
import type { HarnessCommand, HarnessCommandState } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { onHostReconnect } from "../host/events.js";

export const commandInProgress = (command: HarnessCommandState) => command.status === "queued" || command.status === "dispatching";

/** Recover the thread's pending dispatches from the owning Host, including after reload. */
export function useThreadCommands(link: HostLink, workspaceId: string, sessionId: string) {
  const [commands, setCommands] = useState<readonly HarnessCommandState[]>([]);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((previous) => previous + 1);

  useEffect(() => onHostReconnect(() => setRevision((previous) => previous + 1)), []);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const next = await call(link, "GET /api/workspaces/:projectId/threads/:id/commands", { projectId: workspaceId, id: sessionId });
        if (!active) return;
        setCommands(next);
        setError("");
        if (next.some(commandInProgress)) timer = setTimeout(() => void load(), 750);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [link, workspaceId, sessionId, revision]);

  async function admit(command: HarnessCommand) {
    const receipt = await call(link, "POST /api/workspaces/:projectId/threads/:id/commands/admit", { projectId: workspaceId, id: sessionId }, command);
    setCommands((previous) => [receipt, ...previous.filter((item) => item.commandId !== receipt.commandId)]);
    refresh();
    return receipt;
  }

  const read = (commandId: string) => call(link, "GET /api/workspaces/:projectId/threads/:id/commands/:commandId", { projectId: workspaceId, id: sessionId, commandId });
  return { commands, error, admit, refresh, read };
}
