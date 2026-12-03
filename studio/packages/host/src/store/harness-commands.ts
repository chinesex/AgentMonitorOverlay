import type { HarnessCommand, HarnessReceipt, Id } from "@amo-studio/protocol";
import type { DatabaseSync } from "node:sqlite";

type Status = HarnessReceipt["status"];
type Outcome = Pick<HarnessReceipt, "status" | "mode" | "error">;

export interface HarnessCommandRecord {
  commandId: Id;
  type: HarnessCommand["type"];
  workspaceId: Id;
  sessionId: Id;
  provider: HarnessReceipt["provider"];
  profileId: Id;
  fingerprint: string;
  status: "queued" | "dispatching" | Status;
  payload: string | null;
  mode: HarnessReceipt["mode"] | null;
  error: string | null;
}

const FIELDS = `command_id AS commandId, command_type AS type, workspace_id AS workspaceId, session_id AS sessionId, provider,
  profile_id AS profileId, fingerprint, status, payload, mode, error`;

export class HarnessCommandStore {
  constructor(private readonly db: DatabaseSync) {}

  get(id: Id): HarnessCommandRecord | undefined {
    return this.db.prepare(`SELECT ${FIELDS} FROM harness_commands WHERE command_id = ?`).get(id) as HarnessCommandRecord | undefined;
  }

  enqueue(command: Omit<HarnessCommandRecord, "status" | "mode" | "error">): HarnessCommandRecord {
    const { commandId, type, workspaceId, sessionId, provider, profileId, fingerprint, payload } = command;
    return this.db.prepare(`INSERT INTO harness_commands (command_id, command_type, workspace_id, session_id, provider, profile_id, fingerprint, status, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?) RETURNING ${FIELDS}`).get(commandId, type, workspaceId, sessionId, provider, profileId, fingerprint, payload) as unknown as HarnessCommandRecord;
  }

  claim(id: Id): HarnessCommandRecord | undefined {
    return this.db.prepare(`UPDATE harness_commands SET status = 'dispatching', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE command_id = ? AND status = 'queued' RETURNING ${FIELDS}`).get(id) as HarnessCommandRecord | undefined;
  }

  settle(id: Id, outcome: Outcome): void {
    this.db.prepare(`UPDATE harness_commands SET status = ?, mode = ?, error = ?, payload = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE command_id = ? AND status = 'dispatching'`).run(outcome.status, outcome.mode ?? null, outcome.error ?? null, id);
  }

  recover(uncertain: string): HarnessCommandRecord[] {
    this.db.prepare(`UPDATE harness_commands SET status = 'uncertain', error = ?, payload = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'dispatching'`).run(uncertain);
    return this.db.prepare(`SELECT ${FIELDS} FROM harness_commands WHERE status = 'queued' ORDER BY rowid`).all() as unknown as HarnessCommandRecord[];
  }
}
