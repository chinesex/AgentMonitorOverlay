import type { HarnessCommand, HarnessCommandState, HarnessReceipt, Id } from "@amo-studio/protocol";
import type { DatabaseSync } from "node:sqlite";

type Outcome = Pick<HarnessReceipt, "status" | "mode" | "error">;

export interface HarnessCommandRecord {
  commandId: Id;
  type: HarnessCommand["type"];
  workspaceId: Id;
  sessionId: Id;
  provider: HarnessReceipt["provider"];
  profileId: Id;
  fingerprint: string;
  status: HarnessCommandState["status"];
  payload: string | null;
  mode: HarnessReceipt["mode"] | null;
  error: string | null;
  failedDraftText: string | null;
}

export type HarnessCommandSummary = Omit<HarnessCommandRecord, "fingerprint" | "payload" | "failedDraftText">;

const SUMMARY_FIELDS = `command_id AS commandId, command_type AS type, workspace_id AS workspaceId, session_id AS sessionId, provider,
  profile_id AS profileId, status, mode, error`;
const FIELDS = `${SUMMARY_FIELDS}, fingerprint, payload, failed_draft_text AS failedDraftText`;

export class HarnessCommandStore {
  constructor(private readonly db: DatabaseSync) {}

  get(id: Id): HarnessCommandRecord | undefined {
    return this.db.prepare(`SELECT ${FIELDS} FROM harness_commands WHERE command_id = ?`).get(id) as HarnessCommandRecord | undefined;
  }

  recent(workspaceId: Id, sessionId: Id): HarnessCommandSummary[] {
    return this.db.prepare(`SELECT ${SUMMARY_FIELDS} FROM harness_commands WHERE workspace_id = ? AND session_id = ?
      ORDER BY CASE WHEN status IN ('queued', 'dispatching') THEN 0 ELSE 1 END, rowid DESC LIMIT 25`).all(workspaceId, sessionId) as unknown as HarnessCommandSummary[];
  }

  enqueue(command: Omit<HarnessCommandRecord, "status" | "mode" | "error" | "failedDraftText">): HarnessCommandRecord {
    const { commandId, type, workspaceId, sessionId, provider, profileId, fingerprint, payload } = command;
    return this.db.prepare(`INSERT INTO harness_commands (command_id, command_type, workspace_id, session_id, provider, profile_id, fingerprint, status, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?) RETURNING ${FIELDS}`).get(commandId, type, workspaceId, sessionId, provider, profileId, fingerprint, payload) as unknown as HarnessCommandRecord;
  }

  /** Claim the oldest queued effect whose thread has no other dispatch underway. */
  claimNext(): HarnessCommandRecord | undefined {
    return this.db.prepare(`UPDATE harness_commands SET status = 'dispatching', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE rowid = (SELECT queued.rowid FROM harness_commands AS queued WHERE queued.status = 'queued' AND NOT EXISTS (
        SELECT 1 FROM harness_commands AS active WHERE active.session_id = queued.session_id AND active.status = 'dispatching'
      ) ORDER BY queued.rowid LIMIT 1) RETURNING ${FIELDS}`).get() as HarnessCommandRecord | undefined;
  }

  settle(id: Id, outcome: Outcome): HarnessCommandRecord | undefined {
    return this.db.prepare(`UPDATE harness_commands SET status = ?, mode = ?, error = ?,
      failed_draft_text = CASE WHEN ? = 'failed' AND command_type = 'thread.turn.start' THEN NULLIF(json_extract(payload, '$.text'), '') END,
      payload = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE command_id = ? AND status = 'dispatching' RETURNING ${FIELDS}`).get(outcome.status, outcome.mode ?? null, outcome.error ?? null, outcome.status, id) as HarnessCommandRecord | undefined;
  }

  recover(uncertain: string): void {
    this.db.prepare(`UPDATE harness_commands SET status = 'uncertain', error = ?, payload = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE status = 'dispatching'`).run(uncertain);
  }
}
