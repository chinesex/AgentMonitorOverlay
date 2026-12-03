import type {
  GameWorkbenchRead,
  GameWorkbenchReadResult,
  GameWorkbenchWrite,
  GameWorkbenchWriteResult,
} from "@t3tools/contracts";

export type Overview = Extract<GameWorkbenchReadResult, { readonly type: "overview" }>;
export type WorkbenchResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: string };
export type ReadCommand = (
  action: GameWorkbenchRead["action"],
) => Promise<WorkbenchResult<GameWorkbenchReadResult>>;
export type RunWriteCommand = (
  action: GameWorkbenchWrite["action"],
) => Promise<WorkbenchResult<GameWorkbenchWriteResult>>;
export type WriteCommand = {
  readonly run: RunWriteCommand;
  readonly allowed: boolean;
  readonly canExport: boolean;
  readonly canUseStdio: boolean;
};
