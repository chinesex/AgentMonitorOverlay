import type { GameMarket, GameProjectSettings, GameTableRequest, GameTableRule, ProjectBuildConfig } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";

const key = (id: string) => `game-project:${id}`;
const bad = (message: string): never => { throw new HostError("bad_request", message); };

export function readGameProjectSettings(store: Store, workspaceId: string): GameProjectSettings {
  const raw = store.getKv(key(workspaceId));
  const defaults = { build: null, artifactOutputDir: "Builds/Android", markets: [], appsFlyerAppId: "", figmaUrl: "" } satisfies GameProjectSettings;
  return raw ? { ...defaults, ...JSON.parse(raw.value) as Partial<GameProjectSettings> } : defaults;
}

export function writeGameProjectSettings(store: Store, workspaceId: string, value: unknown): GameProjectSettings {
  const body = record(value);
  const markets = array(body.markets, "市场", 100).map(parseMarket);
  if (new Set(markets.map((market) => market.id)).size !== markets.length) bad("市场编号不能重复");
  const build = body.build === null ? null : parseBuild(body.build);
  if (build?.market && !markets.some((market) => market.id === build.market)) bad("构建目标市场需要先在这个项目添加");
  const figmaUrl = string(body.figmaUrl, "Figma 链接", true);
  if (figmaUrl) {
    let url: URL;
    try { url = new URL(figmaUrl); } catch { return bad("请输入有效的 Figma 文件链接"); }
    if (url.protocol !== "https:" || !["figma.com", "www.figma.com"].includes(url.hostname) || url.username || url.password) bad("请输入 Figma 官方 HTTPS 文件链接");
  }
  const appsFlyerAppId = string(body.appsFlyerAppId, "AppsFlyer App ID", true, 200);
  const artifactOutputDir = body.artifactOutputDir === undefined ? "Builds/Android" : string(body.artifactOutputDir, "Android 归档根目录");
  const settings = { build, artifactOutputDir, markets, appsFlyerAppId, figmaUrl };
  store.setKv(key(workspaceId), JSON.stringify(settings));
  return settings;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return bad("配置必须是对象");
  return value as Record<string, unknown>;
}

function array(value: unknown, name: string, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) return bad(`${name}需要是数组，最多 ${limit} 项`);
  return value;
}

function string(value: unknown, name: string, empty = false, limit = 4096): string {
  if (typeof value !== "string" || value.includes("\0") || value.length > limit || (!empty && !value.trim())) return bad(`${name}无效`);
  return value.trim();
}

function literal(value: unknown, name: string): string {
  if (typeof value !== "string" || value.includes("\0") || value.length > 4096) return bad(`${name}无效`);
  return value;
}

function parseBuild(value: unknown): ProjectBuildConfig {
  const body = record(value);
  const entries = Object.entries(record(body.env));
  if (entries.length > 100 || entries.some(([name]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) bad("构建环境变量名无效");
  if (new Set(entries.map(([name]) => name.toUpperCase())).size !== entries.length) bad("构建环境变量名不能重复");
  return {
    command: string(body.command, "可执行文件"),
    args: array(body.args, "命令参数", 200).map((arg) => literal(arg, "命令参数")),
    cwd: string(body.cwd, "工作目录"),
    outputDir: string(body.outputDir, "产物目录"),
    target: string(body.target, "目标平台", false, 100),
    market: string(body.market, "目标市场", true, 100),
    env: Object.fromEntries(entries.map(([name, v]) => [name, literal(v, "环境变量值")])),
  };
}

function parseMarket(value: unknown): GameMarket {
  const body = record(value);
  const id = string(body.id, "市场编号", false, 100);
  const locale = string(body.locale, "语言", false, 100);
  const fallbackLocale = body.fallbackLocale === undefined ? undefined : string(body.fallbackLocale, "回退语言", false, 100);
  const currency = string(body.currency, "币种", false, 3).toUpperCase();
  const timezone = string(body.timezone, "时区", false, 100);
  try {
    Intl.getCanonicalLocales(fallbackLocale ? [locale, fallbackLocale] : [locale]);
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    bad(`市场 ${id} 的语言或时区无效`);
  }
  if (!Intl.supportedValuesOf("currency").includes(currency)) bad(`市场 ${id} 的币种无效`);
  const activityStart = date(body.activityStart, "活动开始时间");
  const activityEnd = date(body.activityEnd, "活动结束时间");
  if (activityStart && activityEnd && Date.parse(activityStart) >= Date.parse(activityEnd)) bad(`市场 ${id} 的活动结束时间必须晚于开始时间`);
  return { id, locale, currency, timezone, ...(fallbackLocale && { fallbackLocale }), ...(activityStart && { activityStart }), ...(activityEnd && { activityEnd }) };
}

function date(value: unknown, name: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  const input = string(value, name, false, 40);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(input) || !Number.isFinite(Date.parse(input))) bad(`${name}需要 ISO 时间及 UTC 偏移量`);
  return input;
}

export function parseGameTableRequest(value: unknown): GameTableRequest {
  const body = record(value);
  const source = string(body.source, "原表路径");
  const candidate = string(body.candidate, "候选表路径");
  const optional = (input: unknown, name: string) => input === undefined ? undefined : string(input, name, false, 100);
  if (body.kind === "localization") {
    const sourceLocale = optional(body.sourceLocale, "原语言");
    const targetLocale = optional(body.targetLocale, "目标语言");
    const fallbackLocale = optional(body.fallbackLocale, "回退语言");
    const maxLength = body.maxLength;
    if (maxLength !== undefined && (typeof maxLength !== "number" || !Number.isSafeInteger(maxLength) || maxLength < 1)) return bad("最大字符数须为正整数");
    return { kind: body.kind, source, candidate, ...(sourceLocale && { sourceLocale }), ...(targetLocale && { targetLocale }), ...(fallbackLocale && { fallbackLocale }), ...(maxLength !== undefined && { maxLength }) };
  }
  if (body.kind !== "balance") return bad("请选择本地化表或数值表");
  const primaryKey = optional(body.primaryKey, "主键列");
  const rules = body.rules === undefined ? [] : array(body.rules, "校验规则", 100).map(parseRule);
  return { kind: body.kind, source, candidate, ...(primaryKey && { primaryKey }), rules };
}

function parseRule(value: unknown): GameTableRule {
  const body = record(value);
  const field = string(body.field, "规则列名", false, 100);
  const number = (input: unknown) => {
    if (input === undefined) return undefined;
    if (typeof input !== "number" || !Number.isFinite(input)) return bad("数值范围必须是有限数字");
    return input;
  };
  const min = number(body.min);
  const max = number(body.max);
  if (min !== undefined && max !== undefined && min > max) bad(`列 ${field} 的最小值不能大于最大值`);
  if (body.probability !== undefined && typeof body.probability !== "boolean") bad("概率规则需要 true 或 false");
  const ref = body.reference === undefined ? undefined : record(body.reference);
  const reference = ref && { path: string(ref.path, "引用表路径"), key: string(ref.key, "引用表主键", false, 100) };
  return { field, ...(min !== undefined && { min }), ...(max !== undefined && { max }), ...(body.probability === true && { probability: true }), ...(reference && { reference }) };
}
