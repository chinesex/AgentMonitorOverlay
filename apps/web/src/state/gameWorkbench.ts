import { WS_METHODS } from "@t3tools/contracts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { connectionAtomRuntime } from "../connection/runtime";

const overview = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "game-workbench:overview",
  tag: WS_METHODS.gameWorkbenchRead,
});

export const gameWorkbenchEnvironment = {
  overview,
  read: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "game-workbench:inspect",
    tag: WS_METHODS.gameWorkbenchRead,
  }),
  write: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "game-workbench:action",
    tag: WS_METHODS.gameWorkbenchWrite,
    scheduler: createAtomCommandScheduler(),
    concurrency: {
      mode: "serial",
      key: ({ environmentId, input }) => `${environmentId}:${input.projectId}`,
    },
    onSettled: ({ environmentId, input }, registry) => {
      if (input.action.type === "discoverMcp" || input.action.type === "readMcp")
        return Effect.void;
      return Effect.sync(() =>
        registry.refresh(
          overview({
            environmentId,
            input: { projectId: input.projectId, action: { type: "overview" } },
          }),
        ),
      );
    },
  }),
};
