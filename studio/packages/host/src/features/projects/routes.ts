import type { NewSessionInput } from "@amo-studio/protocol";
import type { HostService } from "../../service.js";
import { route, type Route, str, obj } from "../../http/route.js";
import { HostError } from "../../core/shared.js";
import { parseGameTableRequest } from "./game-project.js";
import { inspectGameTable, listGameTableExports, stageGameTable } from "./game-tables.js";

/** The HTTP routes of this feature (see protocol/src/api.ts for each route's request and response). */
export function projectsRoutes(service: HostService): Route[] {
  return [
    route("POST /api/workspaces", ({ body }) => {
      const b = obj(body);
      return service.projects.addWorkspace({ path: str(b.path, "path"), ...(typeof b.name === "string" ? { name: b.name } : {}) });
    }),
    route("DELETE /api/workspaces/:id", ({ params }) => (service.projects.removeWorkspace(params.id!), { ok: true })),
    route("PATCH /api/workspaces/:id", ({ params, body }) => service.projects.updateWorkspace(params.id!, obj(body))),
    route("POST /api/workspaces/:id/archive", ({ params }) => service.projects.archiveWorkspace(params.id!)),
    route("POST /api/workspaces/:id/unarchive", ({ params }) => service.projects.unarchiveWorkspace(params.id!)),
    route("POST /api/workspaces/:id/threads", ({ params, body }) => {
      const input = obj(body);
      str(input.profileId, "profileId");
      if (input.title !== undefined) str(input.title, "title");
      if (input.text !== undefined) str(input.text, "text");
      return service.tasks.createProjectThread(params.id!, input as unknown as NewSessionInput);
    }),
    route("GET /api/workspaces/:id/game", ({ params }) => service.projects.gameSettings(params.id)),
    route("PUT /api/workspaces/:id/game", ({ params, body }) => service.projects.saveGameSettings(params.id, body)),
    route("GET /api/workspaces/:id/game/builds", ({ params }) => service.projects.gameBuilds.list(service.projects.gameWorkspace(params.id))),
    route("POST /api/workspaces/:id/game/builds", ({ params }) => {
      const workspace = service.projects.gameWorkspace(params.id);
      const build = service.projects.gameSettings(params.id).build;
      if (!build) throw new HostError("bad_request", "请先保存构建命令");
      return service.projects.gameBuilds.start(workspace, build);
    }),
    route("POST /api/workspaces/:id/game/artifacts", ({ params, body }) => {
      const workspace = service.projects.gameWorkspace(params.id);
      const b = obj(body);
      const market = str(b.market, "market");
      if (market && !service.projects.gameSettings(params.id).markets.some((entry) => entry.id === market)) {
        throw new HostError("bad_request", "产物的目标市场需要先在这个项目添加");
      }
      return service.projects.gameBuilds.importArtifact(workspace, {
        path: str(b.path, "path"), target: str(b.target, "target"), outputDir: str(b.outputDir, "outputDir"), market,
      });
    }),
    route("GET /api/workspaces/:id/game/builds/:run/log", ({ params }) => ({
      text: service.projects.gameBuilds.tail(service.projects.gameWorkspace(params.id), params.run),
    })),
    route("GET /api/workspaces/:id/game/tables/versions", ({ params }) => {
      const workspace = service.projects.gameWorkspace(params.id);
      return listGameTableExports(service.projects.gameDataDir, workspace.id);
    }),
    route("POST /api/workspaces/:id/game/tables/preview", ({ params, body }) => {
      const workspace = service.projects.gameWorkspace(params.id);
      return tableAction(() => inspectGameTable(workspace.path, parseGameTableRequest(body)));
    }),
    route("POST /api/workspaces/:id/game/tables/export", ({ params, body }) => {
      const workspace = service.projects.gameWorkspace(params.id);
      const b = obj(body);
      const revision = str(b.revision, "revision");
      if (!/^[a-f0-9]{64}$/.test(revision)) throw new HostError("bad_request", "请先预览表格差异");
      return tableAction(() => stageGameTable(workspace.path, service.projects.gameDataDir, workspace.id, parseGameTableRequest(b.request), revision));
    }),
  ];
}

async function tableAction<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError("bad_request", error instanceof Error ? error.message : String(error));
  }
}
