import {
  GameWorkbenchError,
  type GameWorkbenchRead,
  type GameWorkbenchReadResult,
  type GameWorkbenchWrite,
  type GameWorkbenchWriteResult,
  type ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Mcp from "./mcp.ts";
import * as Settings from "./settings.ts";
import * as Tables from "./tables.ts";

export class GameWorkbench extends Context.Service<
  GameWorkbench,
  {
    readonly read: (
      input: GameWorkbenchRead,
    ) => Effect.Effect<GameWorkbenchReadResult, GameWorkbenchError>;
    readonly write: (
      input: GameWorkbenchWrite,
      access: { readonly allowStdio: boolean },
    ) => Effect.Effect<GameWorkbenchWriteResult, GameWorkbenchError>;
  }
>()("t3/game-workbench/service/GameWorkbench") {}

const isWorkbenchError = Schema.is(GameWorkbenchError);
const toWorkbenchError = (error: { readonly message: string }) =>
  isWorkbenchError(error) ? error : new GameWorkbenchError({ message: error.message });

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const projects = yield* ProjectService.ProjectService;
  const settings = yield* Settings.GameWorkbenchSettings;
  const tables = yield* Tables.GameTables;
  const mcp = yield* Mcp.GameWorkbenchMcp;

  const requireProject = Effect.fn("GameWorkbench.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(
        Effect.mapError(
          () => new GameWorkbenchError({ message: "Could not read the selected project." }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new GameWorkbenchError({
        message: "The selected project is unavailable on this environment.",
      });
    }
    return project.value;
  });

  const read = Effect.fn("GameWorkbench.read")(function* ({
    projectId,
    action,
  }: GameWorkbenchRead) {
    const project = yield* requireProject(projectId);
    if (action.type === "tablePreview") {
      return {
        type: action.type,
        report: yield* tables.inspect(project.workspaceRoot, action.request),
      };
    }
    const overview = yield* Effect.all(
      {
        settings: settings.get(projectId),
        exports: tables.list(stateDir, projectId),
        connections: mcp.list(projectId),
      },
      { concurrency: "unbounded" },
    );
    return { type: action.type, ...overview };
  }, Effect.mapError(toWorkbenchError));

  const write = Effect.fn("GameWorkbench.write")(function* (
    { projectId, action }: GameWorkbenchWrite,
    access: { readonly allowStdio: boolean },
  ) {
    const project = yield* requireProject(projectId);
    switch (action.type) {
      case "saveMarkets":
        return {
          type: action.type,
          settings: yield* settings.save(projectId, action.markets, action.expectedRevision),
        };
      case "exportTable":
        return {
          type: action.type,
          export: yield* tables.stage(
            project.workspaceRoot,
            stateDir,
            projectId,
            action.request,
            action.expectedRevision,
          ),
        };
      case "saveMcp":
        return { type: action.type, connection: yield* mcp.save(projectId, action.input, access) };
      case "removeMcp":
        yield* mcp.remove(projectId, action.id);
        return { type: action.type };
      case "discoverMcp":
        return { type: action.type, discovery: yield* mcp.discover(projectId, action.id, access) };
      case "readMcp":
        return {
          type: action.type,
          result: yield* mcp.read(
            projectId,
            action.id,
            {
              tool: action.tool,
              ...(action.arguments === undefined ? {} : { arguments: action.arguments }),
            },
            access,
          ),
        };
    }
  }, Effect.mapError(toWorkbenchError));

  return GameWorkbench.of({ read, write });
});

export const layer = Layer.effect(GameWorkbench, make).pipe(
  Layer.provide(Layer.mergeAll(Settings.layer, Tables.layer, Mcp.layer)),
);
