import type { SubsessionSetup } from "./api.js";
import type { Id, SessionRuntime } from "./entities.js";

export type HarnessCommand =
  | { commandId: Id; type: "thread.turn.start"; text: string; attachments?: Id[]; annotations?: Id[]; now?: boolean; subsessions?: SubsessionSetup[] }
  | { commandId: Id; type: "thread.turn.interrupt" };

/** A receipt describes command delivery. Provider turn progress comes from the session's items. */
export interface HarnessReceipt {
  commandId: Id;
  workspaceId: Id;
  sessionId: Id;
  provider: SessionRuntime;
  profileId: Id;
  status: "accepted" | "failed" | "uncertain";
  mode?: "start" | "steer" | "queue";
  error?: string;
}

/** Admission is durable as soon as this state is returned. The worker settles provider delivery separately. */
export type HarnessCommandState = Omit<HarnessReceipt, "status"> & {
  status: "queued" | "dispatching" | HarnessReceipt["status"];
  /** Available on individual lookups for failed text submissions. */
  draftText?: string;
};
