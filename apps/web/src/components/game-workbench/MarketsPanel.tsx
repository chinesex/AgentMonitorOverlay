import { useRef, useState, type FormEvent } from "react";
import { T, useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";

import { Button } from "../ui/button";
import { WorkbenchError, WorkbenchInput } from "./WorkbenchFields";
import type { Overview, WriteCommand } from "./workbenchTypes";

type MarketSettings = Overview["settings"];
type Market = MarketSettings["markets"][number];
type MarketRow = Market & { readonly rowId: string };

type MarketDraft = {
  readonly revision: MarketSettings["revision"];
  readonly rows: readonly MarketRow[];
};

function toDraft(settings: MarketSettings): MarketDraft {
  return {
    revision: settings.revision,
    rows: settings.markets.map((market) => ({ ...market, rowId: `saved:${market.id}` })),
  };
}

function normalizeMarket(row: MarketRow): Market {
  return {
    id: row.id.trim(),
    name: row.name.trim(),
    locale: row.locale.trim(),
    ...(row.fallbackLocale?.trim() ? { fallbackLocale: row.fallbackLocale.trim() } : {}),
    ...(row.currency?.trim() ? { currency: row.currency.trim() } : {}),
    ...(row.timeZone?.trim() ? { timeZone: row.timeZone.trim() } : {}),
  };
}

export function MarketsPanel({
  settings,
  write,
}: {
  settings: MarketSettings;
  write: WriteCommand;
}) {
  const gt = useGT();
  const nextRowId = useRef(0);
  const [draft, setDraft] = useState<MarketDraft | null>(null);
  const [acknowledged, setAcknowledged] = useState<{
    readonly settings: MarketSettings;
    readonly staleRevisions: ReadonlySet<MarketSettings["revision"]>;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const isAwaitingRefresh = acknowledged?.staleRevisions.has(settings.revision) ?? false;
  const currentSettings = isAwaitingRefresh && acknowledged ? acknowledged.settings : settings;
  if (acknowledged && !isAwaitingRefresh) setAcknowledged(null);
  const visible = draft ?? toDraft(currentSettings);

  function updateRows(update: (rows: readonly MarketRow[]) => readonly MarketRow[]) {
    setDraft((active) => {
      const base = active ?? toDraft(currentSettings);
      return { ...base, rows: update(base.rows) };
    });
    setSaved(false);
  }

  function updateRow(rowId: string, field: keyof Market, value: string) {
    updateRows((rows) =>
      rows.map((entry) => (entry.rowId === rowId ? { ...entry, [field]: value } : entry)),
    );
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy) return;
    setBusy(true);
    setError(null);
    const result = await write.run({
      type: "saveMarkets",
      markets: draft.rows.map(normalizeMarket),
      expectedRevision: draft.revision,
    });
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
    } else if (result.value.type === "saveMarkets") {
      const committed = result.value.settings;
      setAcknowledged((previous) => {
        const pendingRevisions = previous?.staleRevisions.has(settings.revision)
          ? previous.staleRevisions
          : [];
        return {
          settings: committed,
          staleRevisions: new Set([...pendingRevisions, settings.revision, draft.revision]),
        };
      });
      setDraft(null);
      setSaved(true);
    }
  }

  return (
    <section aria-label={gt("Project locales")} className="space-y-3">
      <h3 className="text-sm font-medium">
        <T>Project locales</T>
      </h3>
      <p className="text-sm text-muted-foreground">
        <T>Set the language, fallback language, currency and time zone for each market.</T>
      </p>
      <form onSubmit={(event) => void save(event)}>
        <fieldset className="grid min-w-0 gap-3" disabled={!write.allowed || busy}>
          {visible.rows.map((row) => (
            <div key={row.rowId} className="rounded-lg border border-border p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <WorkbenchInput
                  label={gt("Market code")}
                  value={row.id}
                  required
                  placeholder="BR"
                  onChange={(event) => updateRow(row.rowId, "id", event.target.value)}
                />
                <WorkbenchInput
                  label={gt("Market name")}
                  value={row.name}
                  required
                  onChange={(event) => updateRow(row.rowId, "name", event.target.value)}
                />
                <WorkbenchInput
                  label={gt("Locale")}
                  value={row.locale}
                  required
                  placeholder="pt-BR"
                  onChange={(event) => updateRow(row.rowId, "locale", event.target.value)}
                />
                <WorkbenchInput
                  label={gt("Fallback locale")}
                  value={row.fallbackLocale ?? ""}
                  placeholder="en-US"
                  onChange={(event) => updateRow(row.rowId, "fallbackLocale", event.target.value)}
                />
                <WorkbenchInput
                  label={gt("Currency")}
                  value={row.currency ?? ""}
                  placeholder="BRL"
                  onChange={(event) => updateRow(row.rowId, "currency", event.target.value)}
                />
                <WorkbenchInput
                  label={gt("Time zone")}
                  value={row.timeZone ?? ""}
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- IANA time zone ID.
                  placeholder="America/Sao_Paulo"
                  onChange={(event) => updateRow(row.rowId, "timeZone", event.target.value)}
                />
              </div>
              <div className="mt-2 flex justify-end">
                <Button
                  size="xs"
                  variant="ghost-destructive"
                  onClick={() =>
                    updateRows((rows) => rows.filter((entry) => entry.rowId !== row.rowId))
                  }
                >
                  <Trash2Icon aria-hidden />
                  <T>Remove market</T>
                </Button>
              </div>
            </div>
          ))}
          {visible.rows.length === 0 && (
            <p className="text-sm text-muted-foreground">
              <T>No markets configured for this checkout.</T>
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={visible.rows.length >= 100}
              onClick={() => {
                const rowId = `new:${nextRowId.current++}`;
                updateRows((rows) => [...rows, { rowId, id: "", name: "", locale: "" }]);
              }}
            >
              <PlusIcon aria-hidden />
              <T>Add market</T>
            </Button>
            <Button size="sm" type="submit" disabled={draft === null}>
              {busy ? gt("Saving markets…") : gt("Save markets")}
            </Button>
            {draft && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setDraft(null);
                  setError(null);
                }}
              >
                <T>Discard market edits</T>
              </Button>
            )}
          </div>
        </fieldset>
      </form>
      <WorkbenchError>{error}</WorkbenchError>
      {saved && (
        <p className="text-sm text-muted-foreground" role="status">
          <T>Markets saved.</T>
        </p>
      )}
    </section>
  );
}
