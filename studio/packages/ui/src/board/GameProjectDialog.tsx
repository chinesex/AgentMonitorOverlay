import { useEffect, useState } from "react";
import type { BuildRun, GameMarket, GameProjectSettings, ProjectBuildConfig, Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { GameProjectTables } from "./GameProjectTables.js";
import "./game-project.css";

const statuses: Record<BuildRun["status"], string> = { queued: "排队中", running: "进行中", succeeded: "已完成", failed: "失败", interrupted: "已中断" };
const emptyBuild: ProjectBuildConfig = { command: "", args: [], cwd: ".", outputDir: "Builds/Android", target: "Android", market: "", env: {} };
const newMarket = (): GameMarket => ({ id: "", locale: "", currency: "", timezone: "" });

export function GameProjectDialog({ link, workspace, onClose }: { link: HostLink; workspace: Workspace; onClose(): void }) {
  const [settings, setSettings] = useState<GameProjectSettings>();
  const [runs, setRuns] = useState<BuildRun[]>([]);
  const [buildReady, setBuildReady] = useState(false);
  const [section, setSection] = useState<"build" | "settings" | "tables">("build");
  const [log, setLog] = useState<{ id: string; text: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [artifact, setArtifact] = useState("");
  const [artifactMarket, setArtifactMarket] = useState("");
  const [archiveRoot, setArchiveRoot] = useState("Builds/Android");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const refreshRuns = () => call(link, "GET /api/workspaces/:id/game/builds", { id: workspace.id });
  const formatError = (err: unknown) => err instanceof Error ? err.message : String(err);

  useEffect(() => {
    let current = true;
    const params = { id: workspace.id };
    void Promise.all([call(link, "GET /api/workspaces/:id/game", params), call(link, "GET /api/workspaces/:id/game/builds", params)]).then(([configured, history]) => {
      if (!current) return;
      setSettings(configured);
      setRuns(history);
      setBuildReady(!!configured.build);
      setArchiveRoot(configured.artifactOutputDir);
      setArgs(configured.build ? JSON.stringify(configured.build.args, null, 2) : "[]");
      setEnv(configured.build ? JSON.stringify(configured.build.env, null, 2) : "{}");
    }).catch((err: unknown) => { if (current) setError(formatError(err)); });
    return () => { current = false; };
  }, [link, workspace.id]);

  const active = runs.some((run) => run.status === "queued" || run.status === "running");
  useEffect(() => {
    if (!active) return;
    let current = true;
    let refreshing = false;
    const timer = setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      void call(link, "GET /api/workspaces/:id/game/builds", { id: workspace.id })
        .then((history) => { if (current) setRuns(history); })
        .catch((err: unknown) => { if (current) setError(formatError(err)); })
        .finally(() => { refreshing = false; });
    }, 1500);
    return () => { current = false; clearInterval(timer); };
  }, [active, link, workspace.id]);

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await run(); }
    catch (err) { setError(formatError(err)); }
    finally { setBusy(false); }
  }

  function updateBuild<K extends keyof ProjectBuildConfig>(key: K, value: ProjectBuildConfig[K]) {
    setSettings((previous) => previous?.build ? { ...previous, build: { ...previous.build, [key]: value } } : previous);
  }

  function updateMarket(index: number, key: keyof GameMarket, value: string) {
    setSettings((previous) => previous && { ...previous, markets: previous.markets.map((market, i) => i === index ? { ...market, [key]: value } : market) });
  }

  function save() {
    if (!settings) return;
    void act(async () => {
      let build: ProjectBuildConfig | null = null;
      if (settings.build) {
        let parsedArgs: string[];
        let parsedEnv: Record<string, string>;
        try {
          parsedArgs = JSON.parse(args) as string[];
          parsedEnv = JSON.parse(env) as Record<string, string>;
        } catch {
          throw new Error("构建参数和环境变量需要使用有效的 JSON");
        }
        build = { ...settings.build, args: parsedArgs, env: parsedEnv };
      }
      const markets = settings.markets.map(({ fallbackLocale, ...market }) => fallbackLocale?.trim() ? { ...market, fallbackLocale } : market);
      const saved = await call(link, "PUT /api/workspaces/:id/game", { id: workspace.id }, { ...settings, build, markets });
      setSettings(saved);
      setBuildReady(!!saved.build);
      setArchiveRoot(saved.artifactOutputDir);
      setNotice("项目配置已保存");
    });
  }

  const marketOptions = settings?.markets.filter((market) => market.id) ?? [];
  return (
    <Modal portal backdropClassName="confirm-backdrop game-project-backdrop" className="confirm-modal game-project" labelledBy="game-project-title" testId="game-project" onClose={onClose} busy={busy}>
      <span className="modal-title" id="game-project-title">游戏工作台 · {workspace.name}</span>
      <div className="game-project-tabs" aria-label="游戏工作台">
        <button type="button" className={section === "build" ? "btn-primary small" : "btn-ghost small"} aria-pressed={section === "build"} onClick={() => setSection("build")}>Android 构建</button>
        <button type="button" className={section === "settings" ? "btn-primary small" : "btn-ghost small"} aria-pressed={section === "settings"} onClick={() => setSection("settings")}>项目配置</button>
        <button type="button" className={section === "tables" ? "btn-primary small" : "btn-ghost small"} aria-pressed={section === "tables"} onClick={() => setSection("tables")}>本地化与数值表</button>
      </div>

      <div className="game-project-body">
        {!settings && !error && <span className="settings-hint">正在读取项目配置…</span>}
        {section === "settings" && settings && (
          <div className="stack-field">
            <label className="stack-field">AppsFlyer App ID<input className="field" value={settings.appsFlyerAppId} onChange={(e) => setSettings({ ...settings, appsFlyerAppId: e.target.value })} /></label>
            <label className="stack-field">Figma 文件或节点链接<input className="field" value={settings.figmaUrl} onChange={(e) => setSettings({ ...settings, figmaUrl: e.target.value })} placeholder="https://www.figma.com/design/…" /></label>
            <span className="settings-hint">连接和凭据在「编辑项目 → MCP」管理。</span>
            <div className="game-project-row">
              <strong>目标市场</strong>
              <button type="button" className="btn-ghost small" onClick={() => setSettings({ ...settings, markets: [...settings.markets, newMarket()] })}>添加市场</button>
            </div>
            {settings.markets.map((market, index) => (
              <fieldset className="game-project-card" key={index}>
                <legend>市场 {index + 1}</legend>
                <div className="game-project-grid">
                  {([["id", "编号", "BR"], ["locale", "语言", "pt-BR"], ["fallbackLocale", "回退语言", "en"], ["currency", "币种", "BRL"], ["timezone", "时区", "America/Sao_Paulo"], ["activityStart", "活动开始", "2026-12-02T09:00:00-03:00"], ["activityEnd", "活动结束", "2026-12-09T09:00:00-03:00"]] as const).map(([key, label, example]) => (
                    <label className="stack-field" key={key}>{label}<input className="field" value={market[key] ?? ""} onChange={(e) => updateMarket(index, key, e.target.value)} placeholder={example} /></label>
                  ))}
                </div>
                <button type="button" className="btn-ghost small" onClick={() => setSettings({ ...settings, markets: settings.markets.filter((_, i) => i !== index) })}>移除此市场</button>
              </fieldset>
            ))}
            <label className="stack-field">Android 归档根目录<input className="field" value={settings.artifactOutputDir} onChange={(e) => setSettings({ ...settings, artifactOutputDir: e.target.value })} /></label>
            <label><input type="checkbox" checked={!!settings.build} onChange={(e) => setSettings({ ...settings, build: e.target.checked ? { ...emptyBuild } : null })} /> 配置命令行构建</label>
            {settings.build && (
              <div className="game-project-card">
                <div className="game-project-grid">
                  <label className="stack-field">可执行文件<input className="field" value={settings.build.command} onChange={(e) => updateBuild("command", e.target.value)} placeholder="Unity 可执行文件或构建工具" /></label>
                  <label className="stack-field">项目内工作目录<input className="field" value={settings.build.cwd} onChange={(e) => updateBuild("cwd", e.target.value)} /></label>
                  <label className="stack-field">产物根目录<input className="field" value={settings.build.outputDir} onChange={(e) => updateBuild("outputDir", e.target.value)} /></label>
                  <label className="stack-field">目标平台<input className="field" value={settings.build.target} onChange={(e) => updateBuild("target", e.target.value)} /></label>
                  <label className="stack-field">构建市场<select className="field" value={settings.build.market} onChange={(e) => updateBuild("market", e.target.value)}><option value="">通用</option>{marketOptions.map((market, i) => <option key={i} value={market.id}>{market.id}</option>)}</select></label>
                </div>
                <label className="stack-field">命令参数（JSON 数组）<textarea className="field" rows={3} value={args} onChange={(e) => setArgs(e.target.value)} /></label>
                <label className="stack-field">非密钥环境变量（JSON 对象）<textarea className="field" rows={3} value={env} onChange={(e) => setEnv(e.target.value)} /></label>
                <span className="settings-hint">构建脚本可从 AMO_BUILD_OUTPUT_DIR 读取此次的产物目录。Unity 工程已在编辑器打开时，请用手动构建并归档。</span>
              </div>
            )}
            <button type="button" className="btn-primary small" disabled={busy} onClick={save}>保存项目配置</button>
          </div>
        )}

        {section === "build" && settings && (
          <div className="stack-field">
            <div className="game-project-card">
              <strong>归档 Unity 编辑器产物</strong>
              <span className="settings-hint">在 Unity 完成构建后，输入项目目录内的 APK 或 AAB 路径。记录的是归档时的 Git 提交。</span>
              <label className="stack-field">APK／AAB 路径<input className="field" value={artifact} onChange={(e) => setArtifact(e.target.value)} placeholder="Builds/game.apk" /></label>
              <div className="game-project-grid">
                <label className="stack-field">归档根目录<input className="field" value={archiveRoot} onChange={(e) => setArchiveRoot(e.target.value)} /></label>
                <label className="stack-field">市场<select className="field" value={artifactMarket} onChange={(e) => setArtifactMarket(e.target.value)}><option value="">通用</option>{marketOptions.map((market, i) => <option key={i} value={market.id}>{market.id}</option>)}</select></label>
              </div>
              <button type="button" className="btn-primary small" disabled={busy || !artifact.trim() || !archiveRoot.trim()} onClick={() => void act(async () => {
                await call(link, "POST /api/workspaces/:id/game/artifacts", { id: workspace.id }, { path: artifact, target: "Android", market: artifactMarket, outputDir: archiveRoot });
                setArtifact("");
                setRuns(await refreshRuns());
              })}>归档产物</button>
            </div>
            <div className="game-project-row">
              <strong>构建历史</strong>
              <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void act(async () => setRuns(await refreshRuns()))}>刷新</button>
              <button type="button" className="btn-primary small" disabled={busy || !buildReady} onClick={() => void act(async () => {
                await call(link, "POST /api/workspaces/:id/game/builds", { id: workspace.id });
                setRuns(await refreshRuns());
              })}>运行已保存的构建</button>
            </div>
            {runs.length === 0 && <span className="settings-hint">还没有构建记录。</span>}
            {runs.map((run) => (
              <div className="game-project-card" key={run.id}>
                <div className="game-project-row">
                  <strong>{statuses[run.status]} · {run.target} · {run.market || "通用"}</strong>
                  <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void act(async () => {
                    const result = await call(link, "GET /api/workspaces/:id/game/builds/:run/log", { id: workspace.id, run: run.id });
                    setLog({ id: run.id, text: result.text });
                  })}>查看日志</button>
                </div>
                <span className="settings-hint">{new Date(run.createdAt).toLocaleString()}{run.commit && ` · Git ${run.commit.slice(0, 10)}`}</span>
                <code>{run.outputDir}</code>
                {run.artifacts?.map((artifactPath) => <code key={artifactPath}>{artifactPath}</code>)}
                {run.error && <span className="form-error">{run.error}</span>}
                {log?.id === run.id && <pre className="game-project-log">{log.text || "暂无日志"}</pre>}
              </div>
            ))}
          </div>
        )}

        {section === "tables" && <GameProjectTables link={link} workspace={workspace} markets={marketOptions} />}
      </div>
      {notice && <span role="status">{notice}</span>}
      {error && <span className="form-error" role="alert">{error}</span>}
      <div className="settings-row end"><button type="button" className="btn-ghost small" disabled={busy} onClick={onClose}>返回项目设置</button></div>
    </Modal>
  );
}
