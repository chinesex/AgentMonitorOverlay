import { DesktopUiUpdateRevisionSchema, DesktopUiUpdateStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopUiUpdates from "../../updates/DesktopUiUpdates.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getUiUpdateState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UI_UPDATE_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopUiUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.uiUpdates.getState")(function* () {
    const updates = yield* DesktopUiUpdates.DesktopUiUpdates;
    return yield* updates.getState;
  }),
});

export const checkForUiUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UI_UPDATE_CHECK_CHANNEL,
  payload: Schema.Void,
  result: DesktopUiUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.uiUpdates.check")(function* () {
    const updates = yield* DesktopUiUpdates.DesktopUiUpdates;
    return yield* updates.check;
  }),
});

export const applyUiUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UI_UPDATE_APPLY_CHANNEL,
  payload: DesktopUiUpdateRevisionSchema,
  result: DesktopUiUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.uiUpdates.apply")(function* (expectedRevision) {
    const updates = yield* DesktopUiUpdates.DesktopUiUpdates;
    return yield* updates.apply(expectedRevision);
  }),
});

export const rollbackUiUpdate = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.UI_UPDATE_ROLLBACK_CHANNEL,
  payload: Schema.Void,
  result: DesktopUiUpdateStateSchema,
  handler: Effect.fn("desktop.ipc.uiUpdates.rollback")(function* () {
    const updates = yield* DesktopUiUpdates.DesktopUiUpdates;
    return yield* updates.rollback;
  }),
});
