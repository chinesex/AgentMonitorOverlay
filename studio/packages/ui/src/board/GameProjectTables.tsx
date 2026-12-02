import { useEffect, useState } from "react";
import type { GameMarket, GameTableExport, GameTableReport, GameTableRequest, GameTableRule, GameTableVersion, Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";

const format = (value: unknown) => value === undefined ? "—" : String(value);

export function GameProjectTables({ link, workspace, markets }: { link: HostLink; workspace: Workspace; markets: GameMarket[] }) {
  const [kind, setKind] = useState<GameTableRequest["kind"]>("localization");
  const [source, setSource] = useState("");
  const [candidate, setCandidate] = useState("");
  const [market, setMarket] = useState("");
  const [sourceLocale, setSourceLocale] = useState("");
  const [targetLocale, setTargetLocale] = useState("");
  const [fallbackLocale, setFallbackLocale] = useState("");
  const [maxLength, setMaxLength] = useState("");
  const [primaryKey, setPrimaryKey] = useState("id");
  const [rules, setRules] = useState("[]");
  const [preview, setPreview] = useState<{ request: GameTableRequest; report: GameTableReport }>();
  const [exported, setExported] = useState<GameTableExport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [versions, setVersions] = useState<GameTableVersion[]>([]);
  useEffect(() => {
    let active = true;
    void call(link, "GET /api/workspaces/:id/game/tables/versions", { id: workspace.id })
      .then((value) => { if (active) setVersions(value); })
      .catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : String(err)); });
    return () => { active = false; };
  }, [link, workspace.id]);
  const selected = markets.find((entry) => entry.id === market);

  function inputChanged(set: (value: string) => void, value: string) {
    set(value);
    setPreview(undefined);
    setExported(undefined);
  }

  function request(): GameTableRequest {
    if (kind === "localization") {
      const target = selected?.locale || targetLocale.trim();
      const fallback = selected?.fallbackLocale || fallbackLocale.trim();
      return { kind, source, candidate, ...(sourceLocale.trim() && { sourceLocale: sourceLocale.trim() }), ...(target && { targetLocale: target }), ...(fallback && { fallbackLocale: fallback }), ...(maxLength.trim() && { maxLength: Number(maxLength) }) };
    }
    let parsed: GameTableRule[];
    try { parsed = JSON.parse(rules) as GameTableRule[]; }
    catch { throw new Error("数值规则需要使用有效的 JSON"); }
    return { kind, source, candidate, ...(primaryKey.trim() && { primaryKey: primaryKey.trim() }), rules: parsed };
  }

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setExported(undefined);
    try { await fn(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  const report = preview?.report;
  const visibleChanges = report?.changes.slice(0, 100) ?? [];
  const visibleIssues = report?.issues.slice(0, 100) ?? [];
  return (
    <div className="stack-field">
      <fieldset className="game-project-card" disabled={busy}>
        <legend>校验工程内的 CSV 或 JSON 表</legend>
        <label className="stack-field">表格用途<select className="field" value={kind} onChange={(e) => inputChanged((value) => setKind(value as GameTableRequest["kind"]), e.target.value)}><option value="localization">本地化</option><option value="balance">数值配置</option></select></label>
        <div className="game-project-grid">
          <label className="stack-field">原表路径<input className="field" value={source} onChange={(e) => inputChanged(setSource, e.target.value)} placeholder="Config/strings.csv" /></label>
          <label className="stack-field">候选表路径<input className="field" value={candidate} onChange={(e) => inputChanged(setCandidate, e.target.value)} placeholder="Config/strings-next.csv" /></label>
        </div>
        {kind === "localization" ? (
          <div className="game-project-grid">
            <label className="stack-field">市场<select className="field" value={market} onChange={(e) => inputChanged(setMarket, e.target.value)}><option value="">手动选语言</option>{markets.map((entry) => <option key={entry.id} value={entry.id}>{entry.id} · {entry.locale}</option>)}</select></label>
            <label className="stack-field">原语言列<input className="field" value={sourceLocale} onChange={(e) => inputChanged(setSourceLocale, e.target.value)} placeholder="en" /></label>
            <label className="stack-field">目标语言列<input className="field" value={selected?.locale ?? targetLocale} disabled={!!selected} onChange={(e) => inputChanged(setTargetLocale, e.target.value)} placeholder="pt-BR" /></label>
            <label className="stack-field">回退语言列<input className="field" value={selected?.fallbackLocale ?? fallbackLocale} disabled={!!selected?.fallbackLocale} onChange={(e) => inputChanged(setFallbackLocale, e.target.value)} placeholder="en" /></label>
            <label className="stack-field">最大字符数<input className="field" type="number" min={1} value={maxLength} onChange={(e) => inputChanged(setMaxLength, e.target.value)} /></label>
          </div>
        ) : (
          <>
            <label className="stack-field">主键列<input className="field" value={primaryKey} onChange={(e) => inputChanged(setPrimaryKey, e.target.value)} /></label>
            <label className="stack-field">数值规则（JSON 数组）<textarea className="field" rows={4} value={rules} onChange={(e) => inputChanged(setRules, e.target.value)} /></label>
            <span className="settings-hint">规则示例 <code>{'[{"field":"dropRate","min":0,"max":1,"probability":true}]'}</code></span>
          </>
        )}
        <button type="button" className="btn-primary small" disabled={!source.trim() || !candidate.trim()} onClick={() => void act(async () => {
          setPreview(undefined);
          const checked = request();
          const report = await call(link, "POST /api/workspaces/:id/game/tables/preview", { id: workspace.id }, checked);
          setPreview({ request: checked, report });
        })}>检查并预览差异</button>
      </fieldset>
      {preview && (
        <div className="game-project-card">
          <strong>{preview.report.rowCount} 行 · {preview.report.changes.length} 行改动 · {preview.report.issues.length} 条校验提示</strong>
          {preview.report.issues.length > 0 && <ul className="game-project-results">{visibleIssues.map((issue, index) => <li key={index} className={issue.severity === "error" ? "form-error" : undefined}>{issue.row && `${issue.row} · `}{issue.field && `${issue.field} · `}{issue.message}</li>)}</ul>}
          {preview.report.changes.length > 0 && (
            <div className="game-project-results">
              <table className="game-project-diff">
                <thead><tr><th>行</th><th>字段</th><th>原值</th><th>候选值</th></tr></thead>
                <tbody>{visibleChanges.flatMap((entry) => entry.fields.length ? entry.fields.map((field) => <tr key={JSON.stringify([entry.row, entry.kind, field.field])}><td>{entry.row}</td><td>{field.field}</td><td>{format(field.before)}</td><td>{format(field.after)}</td></tr>) : [<tr key={entry.row}><td>{entry.row}</td><td colSpan={3}>{entry.kind === "added" ? "新增行" : "删除行"}</td></tr>])}</tbody>
              </table>
            </div>
          )}
          {(preview.report.issues.length > 100 || preview.report.changes.length > 100) && <span className="settings-hint">每类预览最多显示前 100 项。校验和导出覆盖整张表。</span>}
          <button type="button" className="btn-primary small" disabled={busy || !!exported || preview.report.issues.some((issue) => issue.severity === "error")} onClick={() => void act(async () => {
            const result = await call(link, "POST /api/workspaces/:id/game/tables/export", { id: workspace.id }, { request: preview.request, revision: preview.report.revision });
            setExported(result);
            const { report, ...version } = result;
            const { kind, source, candidate, revision } = report;
            setVersions((previous) => [{ ...version, kind, source, candidate, revision }, ...previous]);
          })}>确认并导出候选与原表备份</button>
        </div>
      )}
      {exported && <div className="game-project-card" role="status"><strong>已导出版本 {exported.id}</strong><code>{exported.path}</code><span className="settings-hint">原表备份</span><code>{exported.backupPath}</code></div>}
      {versions.length > 0 && (
        <details className="game-project-card">
          <summary>版本历史 · {versions.length}</summary>
          <span className="settings-hint">回滚时先核对当前原表，再从对应版本的原表备份还原。</span>
          <div className="game-project-results">
            {versions.map((version) => (
              <div className="game-project-card" key={version.id}>
                <strong>{new Date(version.createdAt).toLocaleString()} · {version.source}</strong>
                <span className="settings-hint">候选文件</span><code>{version.path}</code>
                <span className="settings-hint">原表备份</span><code>{version.backupPath}</code>
              </div>
            ))}
          </div>
        </details>
      )}
      {error && <span className="form-error" role="alert">{error}</span>}
    </div>
  );
}
