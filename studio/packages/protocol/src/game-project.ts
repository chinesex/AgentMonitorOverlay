/** Build recipes run on the machine that owns the workspace. Arguments are literal values. */
export interface ProjectBuildConfig {
  command: string;
  args: string[];
  cwd: string;
  outputDir: string;
  target: string;
  market: string;
  /** Non-secret values for this build process only. */
  env: Record<string, string>;
}

export interface BuildRun {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  target: string;
  market: string;
  outputDir: string;
  createdAt: string;
  finishedAt?: string;
  commit?: string;
  artifacts?: string[];
  error?: string;
}

export interface GameMarket {
  id: string;
  locale: string;
  fallbackLocale?: string;
  currency: string;
  timezone: string;
  activityStart?: string;
  activityEnd?: string;
}

export interface GameProjectSettings {
  build: ProjectBuildConfig | null;
  artifactOutputDir: string;
  markets: GameMarket[];
  appsFlyerAppId: string;
  figmaUrl: string;
}

export interface ProjectArtifactImport {
  path: string;
  target: string;
  market: string;
  outputDir: string;
}

export interface GameTableRule {
  field: string;
  min?: number;
  max?: number;
  probability?: boolean;
  reference?: { path: string; key: string };
}

export type GameTableRequest =
  | { kind: "localization"; source: string; candidate: string; sourceLocale?: string; targetLocale?: string; fallbackLocale?: string; maxLength?: number }
  | { kind: "balance"; source: string; candidate: string; primaryKey?: string; rules?: GameTableRule[] };

type GameTableValue = string | number | boolean | null;

export interface GameTableReport {
  kind: GameTableRequest["kind"];
  source: string;
  candidate: string;
  rowCount: number;
  revision: string;
  issues: { severity: "error" | "warning"; code: string; message: string; row?: string; field?: string; locale?: string }[];
  changes: { row: string; kind: "added" | "removed" | "changed"; fields: { field: string; before?: GameTableValue; after?: GameTableValue }[] }[];
}

export interface GameTableExport {
  id: string;
  createdAt: string;
  path: string;
  backupPath: string;
  report: GameTableReport;
}

export type GameTableVersion = Omit<GameTableExport, "report"> & Pick<GameTableReport, "kind" | "source" | "candidate" | "revision">;
