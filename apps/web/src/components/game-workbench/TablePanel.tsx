import type {
  GameTableExport,
  GameTableReport,
  GameTableRequest,
  GameTableRule,
  GameTableVersion,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";

import { formatAccessTimestamp } from "../settings/ConnectionsSettings.logic";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { fieldText, WorkbenchError, WorkbenchInput } from "./WorkbenchFields";
import type { Overview, ReadCommand, WriteCommand } from "./workbenchTypes";

type Preview = { readonly request: GameTableRequest; readonly report: GameTableReport };

function tableRule(fields: FormData, id: string): GameTableRule {
  const value = (name: string) => fieldText(fields, `${id}:${name}`);
  const path = value("path");
  const min = value("min");
  const max = value("max");
  return {
    field: value("field"),
    ...(min ? { min: Number(min) } : {}),
    ...(max ? { max: Number(max) } : {}),
    ...(fields.has(`${id}:probability`) ? { probability: true } : {}),
    ...(path ? { reference: { path, key: value("key") || "id" } } : {}),
  };
}

function BalanceRuleFields({ id, remove }: { id: string; remove: () => void }) {
  const gt = useGT();
  return (
    <div className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-2">
      <WorkbenchInput label={gt("Column")} name={`${id}:field`} maxLength={128} required />
      <label className="flex items-center gap-2 self-end text-sm">
        <input type="checkbox" name={`${id}:probability`} className="accent-primary" />
        <T>Column values must sum to 1</T>
      </label>
      <WorkbenchInput label={gt("Minimum")} name={`${id}:min`} type="number" step="any" />
      <WorkbenchInput label={gt("Maximum")} name={`${id}:max`} type="number" step="any" />
      <WorkbenchInput label={gt("Reference table path")} name={`${id}:path`} />
      <WorkbenchInput label={gt("Reference key column")} name={`${id}:key`} placeholder="id" />
      <Button size="xs" variant="ghost-destructive" className="justify-self-start" onClick={remove}>
        <Trash2Icon aria-hidden />
        <T>Remove rule</T>
      </Button>
    </div>
  );
}

function DiffPreview({ report }: { report: GameTableReport }) {
  const gt = useGT();
  const captions = { added: gt("Added"), removed: gt("Removed"), changed: gt("Changed") };
  const missingLabel = gt("Empty");
  const issues = new Map(report.issues.map((issue) => [JSON.stringify(issue), issue]));
  const cellValue = (value: unknown) => {
    if (value === undefined) return missingLabel;
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  return (
    <section className="space-y-3" aria-label={gt("Table preview")}>
      <p className="text-sm" role="status">
        {gt("{rows} candidate rows, {changes} changed rows, {issues} validation issues.", {
          rows: report.rowCount,
          changes: report.changes.length,
          issues: issues.size,
        })}
      </p>
      {issues.size > 0 && (
        <ul className="max-h-60 space-y-2 overflow-auto rounded-lg border border-border p-3 text-sm">
          {[...issues].map(([key, issue]) => (
            <li key={key} className="wrap-anywhere">
              <span
                className={
                  issue.severity === "error"
                    ? "font-medium text-destructive"
                    : "font-medium text-warning"
                }
              >
                {issue.severity === "error" ? gt("Error") : gt("Warning")}
              </span>
              {issue.row && <code className="ms-2 text-xs">{issue.row}</code>}
              {issue.field && <code className="ms-2 text-xs">{issue.field}</code>}
              {issue.locale && <code className="ms-2 text-xs">{issue.locale}</code>}
              <p className="text-muted-foreground">{issue.message}</p>
            </li>
          ))}
        </ul>
      )}
      {report.changes.length > 0 && (
        <div className="max-h-96 overflow-auto rounded-lg border border-border">
          <Table aria-label={gt("Row changes")} className="[&_td]:align-top">
            <TableHeader>
              <TableRow>
                <TableHead>
                  <T>Row key</T>
                </TableHead>
                <TableHead>
                  <T>Change</T>
                </TableHead>
                <TableHead>
                  <T>Column</T>
                </TableHead>
                <TableHead>
                  <T>Before</T>
                </TableHead>
                <TableHead>
                  <T>After</T>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {report.changes.flatMap((change) =>
                change.fields.map((field, index) => (
                  <TableRow key={`${change.row}:${field.field}`}>
                    <TableCell>
                      {index === 0 ? <code className="text-xs">{change.row}</code> : null}
                    </TableCell>
                    <TableCell>{index === 0 ? captions[change.kind] : null}</TableCell>
                    <TableCell>
                      <code className="text-xs">{field.field}</code>
                    </TableCell>
                    <TableCell className="max-w-56 whitespace-pre-wrap wrap-anywhere">
                      {cellValue(field.before)}
                    </TableCell>
                    <TableCell className="max-w-56 whitespace-pre-wrap wrap-anywhere">
                      {cellValue(field.after)}
                    </TableCell>
                  </TableRow>
                )),
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

export function TablePanel({
  kind,
  markets,
  versions,
  read,
  write,
}: {
  kind: GameTableRequest["kind"];
  markets: Overview["settings"]["markets"];
  versions: readonly GameTableVersion[];
  read: ReadCommand;
  write: WriteCommand;
}) {
  const gt = useGT();
  const localesId = useId();
  const nextRuleId = useRef(0);
  const [ruleIds, setRuleIds] = useState<readonly string[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [exported, setExported] = useState<GameTableExport | null>(null);
  const [busy, setBusy] = useState<"preview" | "export" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isLocalization = kind === "localization";
  const history = versions.filter((version) => version.kind === kind);

  function clearPreview() {
    setPreview(null);
    setExported(null);
    setError(null);
  }

  async function inspect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const optional = (field: string) => fieldText(form, field) || undefined;
    const files = { source: fieldText(form, "source"), candidate: fieldText(form, "candidate") };
    if (!files.source || !files.candidate) {
      setError(gt("Enter both the source and candidate file paths."));
      return;
    }
    const sourceLocale = optional("sourceLocale");
    const targetLocale = optional("targetLocale");
    const matchingFallbacks = new Set(
      markets
        .filter((market) => market.locale.toLowerCase() === targetLocale?.toLowerCase())
        .map((market) => market.fallbackLocale),
    );
    const fallbackLocale =
      optional("fallbackLocale") ??
      (matchingFallbacks.size === 1 ? matchingFallbacks.values().next().value : undefined);
    const maxLength = optional("maxLength");
    const primaryKey = optional("primaryKey");
    const request: GameTableRequest = isLocalization
      ? {
          kind: "localization",
          ...files,
          ...(sourceLocale ? { sourceLocale } : {}),
          ...(targetLocale ? { targetLocale } : {}),
          ...(fallbackLocale ? { fallbackLocale } : {}),
          ...(maxLength ? { maxLength: Number(maxLength) } : {}),
        }
      : {
          kind: "balance",
          ...files,
          ...(primaryKey ? { primaryKey } : {}),
          ...(ruleIds.length > 0 ? { rules: ruleIds.map((id) => tableRule(form, id)) } : {}),
        };
    clearPreview();
    setBusy("preview");
    const response = await read({ type: "tablePreview", request });
    setBusy(null);
    if (!response.ok) setError(response.error);
    else if (response.value.type === "tablePreview")
      setPreview({ request, report: response.value.report });
  }

  async function exportCandidate() {
    if (!preview || busy || !write.canExport) return;
    setBusy("export");
    setError(null);
    const response = await write.run({
      type: "exportTable",
      request: preview.request,
      expectedRevision: preview.report.revision,
    });
    setBusy(null);
    if (!response.ok) setError(response.error);
    else if (response.value.type === "exportTable") setExported(response.value.export);
  }

  return (
    <section aria-label={gt("Validate and export candidate")} className="space-y-3">
      <h3 className="text-sm font-medium">
        <T>Validate and export candidate</T>
      </h3>
      <p className="text-sm text-muted-foreground">
        {isLocalization
          ? gt(
              "Compare project CSV or JSON files and check missing translations, placeholders and text length.",
            )
          : gt(
              "Compare project CSV or JSON files and check keys, numeric ranges, probability totals and references.",
            )}
      </p>
      <form onSubmit={(event) => void inspect(event)} onChange={clearPreview}>
        <fieldset className="grid min-w-0 gap-3" disabled={busy !== null}>
          <div className="grid gap-3 sm:grid-cols-2">
            <WorkbenchInput
              label={gt("Source path in checkout")}
              name="source"
              required
              maxLength={2048}
            />
            <WorkbenchInput
              label={gt("Candidate path in checkout")}
              name="candidate"
              required
              maxLength={2048}
            />
            {isLocalization ? (
              <>
                <WorkbenchInput
                  label={gt("Source locale")}
                  name="sourceLocale"
                  placeholder="en-US"
                  list={localesId}
                />
                <WorkbenchInput
                  label={gt("Target locale")}
                  name="targetLocale"
                  placeholder="pt-BR"
                  list={localesId}
                />
                <WorkbenchInput
                  label={gt("Fallback locale")}
                  name="fallbackLocale"
                  list={localesId}
                />
                <WorkbenchInput
                  label={gt("Maximum text length")}
                  name="maxLength"
                  type="number"
                  min={1}
                  max={10000}
                />
                <datalist id={localesId}>
                  {[...new Set(markets.map((market) => market.locale))].map((locale) => (
                    <option key={locale} value={locale} />
                  ))}
                </datalist>
              </>
            ) : (
              <WorkbenchInput label={gt("Primary key column")} name="primaryKey" placeholder="id" />
            )}
          </div>
          {!isLocalization && (
            <div className="space-y-2">
              {ruleIds.map((id) => (
                <BalanceRuleFields
                  key={id}
                  id={id}
                  remove={() => {
                    setRuleIds((ids) => ids.filter((entry) => entry !== id));
                    clearPreview();
                  }}
                />
              ))}
              <Button
                size="sm"
                variant="outline"
                disabled={ruleIds.length >= 40}
                onClick={() => {
                  const id = String(nextRuleId.current++);
                  setRuleIds((ids) => [...ids, id]);
                  clearPreview();
                }}
              >
                <PlusIcon aria-hidden />
                <T>Add validation rule</T>
              </Button>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" type="submit">
              {busy === "preview" ? gt("Validating…") : gt("Preview changes")}
            </Button>
            {preview && (
              <Button
                size="sm"
                variant="outline"
                disabled={
                  !write.canExport ||
                  exported !== null ||
                  preview.report.issues.some((issue) => issue.severity === "error")
                }
                onClick={() => void exportCandidate()}
              >
                {busy === "export" ? gt("Exporting…") : gt("Export candidate")}
              </Button>
            )}
          </div>
        </fieldset>
      </form>
      <WorkbenchError>{error}</WorkbenchError>
      {exported && (
        <p className="text-sm wrap-anywhere" role="status">
          {gt("Candidate saved to {path}. Source snapshot saved to {backup}.", {
            path: exported.path,
            backup: exported.backupPath,
          })}
        </p>
      )}
      {preview && <DiffPreview report={preview.report} />}
      <details className="text-sm">
        <summary className="cursor-pointer font-medium">
          <T>Export history</T>
        </summary>
        {history.length === 0 ? (
          <p className="mt-2 text-muted-foreground">
            <T>No candidate exports yet.</T>
          </p>
        ) : (
          <ul className="mt-2 max-h-72 space-y-2 overflow-auto">
            {history.map((version) => (
              <li key={version.id} className="rounded-lg border border-border p-3 wrap-anywhere">
                <time dateTime={version.createdAt}>{formatAccessTimestamp(version.createdAt)}</time>
                <p className="mt-1 font-mono text-xs">{version.path}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {gt("Source snapshot: {path}", { path: version.backupPath })}
                </p>
              </li>
            ))}
          </ul>
        )}
      </details>
    </section>
  );
}
