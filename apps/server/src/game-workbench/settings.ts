import {
  GameWorkbenchError,
  GameWorkbenchProjectSettings,
  GameMarket,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerConfig from "../config.ts";

const SettingsJson = Schema.fromJsonString(GameWorkbenchProjectSettings);
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);
const encodeMarkets = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(GameMarket)));
const isWorkbenchError = Schema.is(GameWorkbenchError);

export class GameWorkbenchSettings extends Context.Service<
  GameWorkbenchSettings,
  {
    readonly get: (
      projectId: ProjectId,
    ) => Effect.Effect<GameWorkbenchProjectSettings, GameWorkbenchError>;
    readonly save: (
      projectId: ProjectId,
      markets: readonly GameMarket[],
      expectedRevision: string | null,
    ) => Effect.Effect<GameWorkbenchProjectSettings, GameWorkbenchError>;
  }
>()("t3/game-workbench/settings/GameWorkbenchSettings") {}

const emptySettings: GameWorkbenchProjectSettings = { revision: null, markets: [] };

function canonicalLocale(value: string) {
  try {
    return Intl.getCanonicalLocales(value)[0]!;
  } catch {
    throw new GameWorkbenchError({ message: `无效的语言标签 ${value}` });
  }
}

function normalizeMarkets(input: readonly GameMarket[]): readonly GameMarket[] {
  const seen = new Set<string>();
  return input.map((market) => {
    const id = market.id.toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(id) || seen.has(id)) {
      throw new GameWorkbenchError({ message: `市场编号重复或格式无效 ${id}` });
    }
    seen.add(id);
    const locale = canonicalLocale(market.locale);
    const fallbackLocale = market.fallbackLocale && canonicalLocale(market.fallbackLocale);
    if (fallbackLocale === locale) {
      throw new GameWorkbenchError({ message: `市场 ${id} 的回退语言应不同于 ${locale}` });
    }
    const currency = market.currency?.toUpperCase();
    if (currency && !/^[A-Z]{3}$/.test(currency)) {
      throw new GameWorkbenchError({ message: `市场 ${id} 的币种需为三位货币代码` });
    }
    const timeZone = market.timeZone;
    if (timeZone) {
      try {
        new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions();
      } catch {
        throw new GameWorkbenchError({ message: `市场 ${id} 的时区无效 ${timeZone}` });
      }
    }
    return {
      id,
      name: market.name,
      locale,
      ...(fallbackLocale ? { fallbackLocale } : {}),
      ...(currency ? { currency } : {}),
      ...(timeZone ? { timeZone } : {}),
    };
  });
}

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const directory = path.join(stateDir, "game-workbench", "markets");
  const hash = (value: string) => digest.digestHex(Digest.sha256, new TextEncoder().encode(value));
  const file = (projectId: ProjectId) =>
    hash(projectId).pipe(Effect.map((id) => path.join(directory, `${id}.json`)));
  const readError = () => new GameWorkbenchError({ message: "无法读取项目的市场配置" });
  const saveError = () => new GameWorkbenchError({ message: "无法保存项目的市场配置" });
  const lock = yield* Semaphore.make(1);

  const get = Effect.fn("GameWorkbenchSettings.get")(function* (projectId: ProjectId) {
    const target = yield* file(projectId).pipe(Effect.mapError(readError));
    const exists = yield* fs.exists(target).pipe(Effect.mapError(readError));
    if (!exists) return emptySettings;
    return yield* fs.readFileString(target).pipe(
      Effect.flatMap(decodeSettings),
      Effect.mapError(
        () => new GameWorkbenchError({ message: "项目市场配置无法读取，请检查保存文件" }),
      ),
    );
  });

  const save = Effect.fn("GameWorkbenchSettings.save")(function* (
    projectId: ProjectId,
    markets: readonly GameMarket[],
    expectedRevision: string | null,
  ) {
    const normalized = yield* Effect.try({
      try: () => normalizeMarkets(markets),
      catch: (error) =>
        isWorkbenchError(error) ? error : new GameWorkbenchError({ message: "市场配置无效" }),
    });
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* get(projectId);
        if (current.revision !== expectedRevision) {
          return yield* new GameWorkbenchError({
            message: "市场配置已在另一处修改，请刷新后重新保存",
          });
        }
        const [target, revision, nonce] = yield* Effect.all([
          file(projectId),
          encodeMarkets(normalized).pipe(Effect.flatMap(hash)),
          random.uuidV4(),
        ]).pipe(Effect.mapError(saveError));
        const next = { revision, markets: normalized };
        const temporary = `${target}.${nonce}.tmp`;
        const contents = yield* encodeSettings(next).pipe(Effect.mapError(saveError));
        yield* fs
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(fs.writeFileString(temporary, contents, { mode: 0o600, flag: "wx" })),
            Effect.andThen(fs.rename(temporary, target)),
            Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
            Effect.mapError(saveError),
          );
        return next;
      }),
    );
  });

  return GameWorkbenchSettings.of({ get, save });
});

export const layer = Layer.effect(GameWorkbenchSettings, make);
