import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import * as Settings from "./settings.ts";

const testLayer = Settings.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-game-workbench-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const alpha = ProjectId.make("alpha");
const beta = ProjectId.make("beta");
const brazil = {
  id: "br",
  name: "Brazil",
  locale: "pt-br",
  fallbackLocale: "en",
  currency: "brl",
  timeZone: "America/Sao_Paulo",
};

it.layer(testLayer)("project market settings", (it) => {
  it.effect(
    "stores canonical market settings per project and protects unsaved concurrent edits",
    () =>
      Effect.gen(function* () {
        const settings = yield* Settings.GameWorkbenchSettings;
        const first = yield* settings.save(alpha, [brazil], null);
        expect(first.markets).toEqual([{ ...brazil, id: "BR", locale: "pt-BR", currency: "BRL" }]);
        expect(yield* settings.get(alpha)).toEqual(first);
        expect(yield* settings.get(beta)).toEqual({ markets: [], revision: null });

        const updates = yield* Effect.all(
          [
            Effect.exit(settings.save(alpha, [{ ...brazil, name: "Brazil A" }], first.revision)),
            Effect.exit(settings.save(alpha, [{ ...brazil, name: "Brazil B" }], first.revision)),
          ],
          { concurrency: "unbounded" },
        );
        expect(updates.filter(Exit.isSuccess)).toHaveLength(1);
        expect(updates.filter(Exit.isFailure)).toHaveLength(1);
        expect((yield* settings.get(alpha)).revision).not.toBe(first.revision);
      }),
  );

  it.effect(
    "rejects duplicate normalized market identifiers and invalid locale without saving",
    () =>
      Effect.gen(function* () {
        const settings = yield* Settings.GameWorkbenchSettings;
        expect(
          Exit.isFailure(
            yield* Effect.exit(settings.save(beta, [brazil, { ...brazil, id: "BR" }], null)),
          ),
        ).toBe(true);
        expect(
          Exit.isFailure(
            yield* Effect.exit(settings.save(beta, [{ ...brazil, locale: "pt_BR" }], null)),
          ),
        ).toBe(true);
        expect(yield* settings.get(beta)).toEqual({ markets: [], revision: null });
      }),
  );
});
