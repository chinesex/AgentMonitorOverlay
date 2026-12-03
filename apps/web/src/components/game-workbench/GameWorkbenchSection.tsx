import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemWriteScope, AuthTerminalOperateScope } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon } from "lucide-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { gameWorkbenchEnvironment } from "../../state/gameWorkbench";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { scrollToSettingsTarget, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { MarketsPanel } from "./MarketsPanel";
import { McpPanel } from "./McpPanel";
import { TablePanel } from "./TablePanel";
import { WorkbenchError } from "./WorkbenchFields";
import type { ReadCommand, WriteCommand } from "./workbenchTypes";

type Tab = "localization" | "balance" | "mcp";
const GAME_WORKBENCH_SECTION_ID = "game-workbench";

function CheckoutWorkbench({ checkout }: { checkout: SidebarProjectGroupMember }) {
  const gt = useGT();
  const resolve = useMessages();
  const { environmentId, id: projectId } = checkout;
  const [tab, setTab] = useState<Tab>("localization");
  const configAllowed = useAtomValue(gameWorkbenchEnvironment.write.permissionAtom(environmentId));
  const canExport = useEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  const canUseStdio = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const overview = useEnvironmentQuery(
    gameWorkbenchEnvironment.overview({
      environmentId,
      input: { projectId, action: { type: "overview" } },
    }),
  );
  const runRead = useAtomCommand(gameWorkbenchEnvironment.read, { reportFailure: false });
  const runWrite = useAtomCommand(gameWorkbenchEnvironment.write, { reportFailure: false });
  const read: ReadCommand = async (action) => {
    const response = await runRead({ environmentId, input: { projectId, action } });
    return response._tag === "Success"
      ? { ok: true, value: response.value }
      : {
          ok: false,
          error:
            thrownErrorMessage(squashAtomCommandFailure(response), resolve) ??
            gt("Unable to read the project workbench."),
        };
  };
  const write: WriteCommand = {
    async run(action) {
      const response = await runWrite({ environmentId, input: { projectId, action } });
      return response._tag === "Success"
        ? { ok: true, value: response.value }
        : {
            ok: false,
            error:
              thrownErrorMessage(squashAtomCommandFailure(response), resolve) ??
              gt("Unable to update the project workbench."),
          };
    },
    allowed: configAllowed,
    canExport,
    canUseStdio,
  };
  const data = overview.data?.type === "overview" ? overview.data : null;
  const labels = { localization: gt("Localization"), balance: gt("Balance tables"), mcp: "MCP" };

  return (
    <div className="space-y-3">
      <p className="font-mono text-xs text-muted-foreground wrap-anywhere">
        {checkout.workspaceRoot}
      </p>
      {overview.error && (
        <div className="space-y-2">
          <WorkbenchError>{overview.error}</WorkbenchError>
          <Button size="sm" variant="outline" onClick={overview.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      )}
      {!data && overview.isPending && (
        <p className="text-sm text-muted-foreground" role="status">
          <T>Loading workbench…</T>
        </p>
      )}
      {data && (
        <>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt("Workbench areas")}>
            {(["localization", "balance", "mcp"] as const).map((key) => (
              <Button
                key={key}
                size="sm"
                variant={tab === key ? "secondary" : "ghost"}
                aria-pressed={tab === key}
                onClick={() => setTab(key)}
              >
                {labels[key]}
              </Button>
            ))}
          </div>
          {tab === "localization" && (
            <div className="space-y-5">
              <MarketsPanel settings={data.settings} write={write} />
              <TablePanel
                key="localization"
                kind="localization"
                markets={data.settings.markets}
                versions={data.exports}
                read={read}
                write={write}
              />
            </div>
          )}
          {tab === "balance" && (
            <TablePanel
              key="balance"
              kind="balance"
              markets={data.settings.markets}
              versions={data.exports}
              read={read}
              write={write}
            />
          )}
          {tab === "mcp" && <McpPanel connections={data.connections} write={write} />}
        </>
      )}
    </div>
  );
}

export function GameWorkbenchSection({
  members,
}: {
  members: readonly SidebarProjectGroupMember[];
}) {
  const gt = useGT();
  const checkout = members.length === 1 ? members[0] : undefined;
  return (
    <SettingsSection id={GAME_WORKBENCH_SECTION_ID} title={gt("Game workbench")}>
      <div className="space-y-4 p-3 sm:p-4">
        {checkout ? (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => scrollToSettingsTarget("project-actions")}
              >
                <ArrowDownIcon aria-hidden />
                <T>Project scripts</T>
              </Button>
              <p className="max-w-prose text-sm text-muted-foreground">
                <T>
                  Configure build scripts in Actions and run them from a thread in this project.
                </T>
              </p>
            </div>
            <CheckoutWorkbench key={checkout.physicalProjectKey} checkout={checkout} />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>
              Select a single checkout above to manage its locales, balance tables and MCP
              connections.
            </T>
          </p>
        )}
      </div>
    </SettingsSection>
  );
}
