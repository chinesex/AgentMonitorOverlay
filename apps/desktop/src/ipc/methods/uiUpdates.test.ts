import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopUiUpdates from "../../updates/DesktopUiUpdates.ts";
import { applyUiUpdate } from "./uiUpdates.ts";

it.effect("rejects an invalid renderer revision at the IPC boundary", () =>
  Effect.gen(function* () {
    const result = yield* applyUiUpdate.handler("../renderer").pipe(Effect.result);
    assert(result._tag === "Failure" && result.failure._tag === "SchemaError");
  }).pipe(
    Effect.provide(
      Layer.mock(DesktopUiUpdates.DesktopUiUpdates, {
        apply: () => Effect.die("An invalid renderer revision reached the update service."),
      }),
    ),
  ),
);
