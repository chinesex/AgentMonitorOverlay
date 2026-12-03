import { useEffect, useRef, useState } from "react";
import { AMO_CHANNEL_KEYS, BALANCE_TEMPLATES, CHANNEL_KIND_LABEL, DSH_IMAGE_MODEL_NAMES, type BalanceConfig, type BalanceTemplate, type ChannelBalance, type ChannelInput, type ChannelKind, type ModelChannel } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { balanceText } from "../lib/balance.js";
import { Modal } from "../lib/Modal.js";
import { CredentialLink } from "./CredentialsSection.js";

// 设置 → 模型 → 添加渠道 / 编辑: the endpoint, credentials and model choices for Claude Code, Codex or DSH.

const PLACEHOLDER: Record<ChannelKind, string> = {
  claude: "https://example.com/api/anthropic（Claude Code 的 ANTHROPIC_BASE_URL）",
  codex: "https://example.com/v1（Codex 会在后面接 /responses）",
  dsh: "https://example.com/anthropic（Anthropic 兼容的地址，像 https://api.deepseek.com/anthropic）",
};

type Draft = {
  kind: ChannelKind;
  label: string;
  baseUrl: string;
  model: string;
  /** DSH: the site's model names, one per line. */
  models: string;
  /** DSH: 能看图 lit or put out by the person in this dialog; a name not here keeps what it was (imageChecked). */
  images: Record<string, boolean>;
  smallModel: string;
  claudeAuth: "bearer" | "x-api-key";
  transport: NonNullable<ModelChannel["transport"]> | null;
  key: string;
  keyFrom: string | null;
  template: BalanceTemplate | "none";
  balanceUrl: string;
  userId: string;
  accessToken: string;
  remainingPath: string;
  usedPath: string;
  totalPath: string;
  divisor: string;
  unit: string;
};

type ChannelPreset = Pick<Draft, "kind" | "label" | "baseUrl"> & Partial<Pick<Draft, "transport" | "claudeAuth">> & {
  id: string;
  hint: string;
  docs: string;
};

const CHANNEL_PRESETS: readonly ChannelPreset[] = [
  { id: "openai", label: "OpenAI", kind: "codex", baseUrl: "https://api.openai.com/v1", hint: "通过 Codex 调用 OpenAI Responses API。填写 OpenAI API Key。", docs: "https://developers.openai.com/api/docs/quickstart" },
  { id: "anthropic", label: "Anthropic", kind: "claude", baseUrl: "https://api.anthropic.com", claudeAuth: "x-api-key", hint: "通过 Claude Code 调用 Anthropic Messages API。填写 Anthropic Console 签发的 API Key。", docs: "https://platform.claude.com/docs/en/get-api-key" },
  { id: "openrouter", label: "OpenRouter", kind: "dsh", baseUrl: "https://openrouter.ai/api/v1", transport: "openai-completions", hint: "填写 OpenRouter API Key，再从网址读取模型。", docs: "https://openrouter.ai/developers" },
  { id: "siliconflow", label: "SiliconFlow", kind: "dsh", baseUrl: "https://api.siliconflow.cn/v1", transport: "openai-completions", hint: "填写硅基流动中国站的 API Key，再从网址读取模型。", docs: "https://docs.siliconflow.cn/docs/userguide/quickstart" },
  { id: "xdpool", label: "XD Pool", kind: "dsh", baseUrl: "http://127.0.0.1:8326/v1", transport: "openai-completions", hint: "在 XD Pool 中开启网关，粘贴网关页面签发的 API Key。网关地址不同时可在下方修改。", docs: "https://github.com/XDTrees/dsh-xdpool" },
];

function draftOf(c: ModelChannel | null, kind: ChannelKind): Draft {
  const b = c?.balance;
  return {
    kind: c?.kind ?? kind,
    label: c?.label ?? "",
    baseUrl: c?.baseUrl ?? "",
    model: c?.model ?? "",
    models: (c?.models ?? []).join("\n"),
    images: {},
    smallModel: c?.smallModel ?? "",
    claudeAuth: c?.claudeAuth ?? "bearer",
    transport: c?.transport ?? null,
    key: "",
    keyFrom: c?.keyFrom ?? null,
    template: b?.template ?? "none",
    balanceUrl: b?.url ?? "",
    userId: b?.userId ?? "",
    accessToken: "",
    remainingPath: b?.remainingPath ?? "",
    usedPath: b?.usedPath ?? "",
    totalPath: b?.totalPath ?? "",
    divisor: b?.divisor ? String(b.divisor) : "",
    unit: b?.unit ?? "",
  };
}

/** Chat Completions IDs stay verbatim, including commas. Older DeepSeek channels accept comma- and space-separated lists. */
export function modelLines(text: string, chatCompletions = false): string[] {
  return [...new Set(text.split(chatCompletions ? /\r\n?|\n/ : /[\s,，]+/).map((s) => s.trim()).filter(Boolean))];
}

/**
 * Whether a DSH channel's model name takes pictures in the dialog: what the person set here, else what the channel
 * says for a name it already had, else whether DSH's own catalog says so (a deepseek-flash just typed in is lit).
 */
export function imageChecked(name: string, images: Record<string, boolean>, channel: ModelChannel | null, chatCompletions = false): boolean {
  if (Object.hasOwn(images, name)) return images[name]!;
  if (channel?.models?.includes(name)) return (channel.imageModels ?? []).includes(name);
  return !chatCompletions && DSH_IMAGE_MODEL_NAMES.includes(name);
}

function balanceOf(d: Draft): BalanceConfig | null {
  if (d.template === "none") return null;
  const out: BalanceConfig = { template: d.template };
  if (d.balanceUrl.trim()) out.url = d.balanceUrl.trim();
  if (d.template === "newapi" && d.userId.trim()) out.userId = d.userId.trim();
  if (d.template === "custom") {
    if (d.remainingPath.trim()) out.remainingPath = d.remainingPath.trim();
    if (d.usedPath.trim()) out.usedPath = d.usedPath.trim();
    if (d.totalPath.trim()) out.totalPath = d.totalPath.trim();
    if (d.divisor.trim()) out.divisor = Number(d.divisor);
    if (d.unit.trim()) out.unit = d.unit.trim();
  }
  return out;
}

export function ChannelDialog({ link, channel, kind = "claude", focusKey = false, onClose, onSaved }: { link: HostLink; channel: ModelChannel | null; kind?: ChannelKind; focusKey?: boolean; onClose(): void; onSaved(c: ModelChannel, note?: string): void }) {
  const [d, setD] = useState<Draft>(() => draftOf(channel, kind));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<ChannelBalance | null>(null);
  const [siteModels, setSiteModels] = useState<string[] | null>(null);
  const [presetId, setPresetId] = useState("");
  const first = useRef<HTMLInputElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  useEffect(() => (focusKey ? keyInput : first).current?.focus(), [focusKey]);
  const set = (patch: Partial<Draft>) => setD((cur) => ({ ...cur, ...patch }));
  const editing = !!channel;
  const preset = CHANNEL_PRESETS.find((entry) => entry.id === presetId);
  const chatCompletions = d.kind === "dsh" && d.transport === "openai-completions";
  const typed = modelLines(d.models, chatCompletions);
  const amoKeys = AMO_CHANNEL_KEYS.filter((k) => k.kind === d.kind);
  const keyFromLabel = AMO_CHANNEL_KEYS.find((k) => k.id === d.keyFrom)?.label;

  function applyPreset(id: string) {
    setPresetId(id);
    const selected = CHANNEL_PRESETS.find((entry) => entry.id === id);
    if (!selected) return;
    const { kind, label, baseUrl, claudeAuth = "bearer", transport = null } = selected;
    setD({ ...draftOf(null, kind), label, baseUrl, claudeAuth, transport });
    setError(null);
    setTest(null);
    setSiteModels(null);
  }

  async function save() {
    setBusy(true);
    setError(null);
    const input: ChannelInput = {
      label: d.label,
      baseUrl: d.baseUrl,
      // DSH chooses the first selected model, or lets the Host supply the catalog when empty.
      model: d.kind === "dsh" ? null : d.model.trim() || null,
      ...(d.kind === "dsh" ? { transport: d.transport, models: typed, imageModels: typed.filter((m) => imageChecked(m, d.images, channel, chatCompletions)) } : {}),
      balance: balanceOf(d),
      ...(d.kind === "claude" ? { smallModel: d.smallModel.trim() || null, claudeAuth: d.claudeAuth } : {}),
      ...(d.key.trim() ? { key: d.key.trim() } : { keyFrom: d.keyFrom }),
      ...(d.accessToken.trim() ? { accessToken: d.accessToken.trim() } : {}),
    };
    try {
      if (channel) {
        const saved = await call(link, "PATCH /api/channels/:id", { id: channel.id }, input);
        onSaved(saved, (saved as ModelChannel & { note?: string }).note);
      } else onSaved(await call(link, "POST /api/channels", {}, { ...input, kind: d.kind }));
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runTest() {
    const balance = balanceOf(d);
    if (!balance) return;
    setTest(null);
    setBusy(true);
    try {
      setTest(
        await call(link, "POST /api/channels/balance-test", {}, {
          ...(channel ? { id: channel.id } : {}),
          baseUrl: d.baseUrl,
          balance,
          ...(d.key.trim() ? { key: d.key.trim() } : d.keyFrom ? { keyFrom: d.keyFrom } : {}),
          ...(d.accessToken.trim() ? { accessToken: d.accessToken.trim() } : {}),
        }),
      );
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  /** DSH: 从网址读取 — the names the site lists, to pick from. */
  async function readModels() {
    setSiteModels(null);
    setError(null);
    setBusy(true);
    try {
      const r = await call(link, "POST /api/channels/models-test", {}, {
        ...(channel ? { id: channel.id } : {}),
        baseUrl: d.baseUrl,
        ...(d.key.trim() ? { key: d.key.trim() } : d.keyFrom ? { keyFrom: d.keyFrom } : {}),
      });
      setSiteModels(r.models);
      if (!r.models.length) setError("网址回了一个空的模型列表");
    } catch (err) {
      setError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  const toggleModel = (m: string) => set({ models: (typed.includes(m) ? typed.filter((x) => x !== m) : [...typed, m]).join("\n") });

  const tpl = BALANCE_TEMPLATES.find((t) => t.id === d.template);
  return (
    <Modal portal backdropClassName="confirm-backdrop" className="channel-modal" labelledBy="channel-title" testId="channel-dialog" onClose={onClose}>
      <span className="modal-title" id="channel-title">
        {editing ? `编辑渠道「${channel.label}」` : "添加第三方渠道"}
      </span>
      {!editing && (
        <div className="kind-choices" role="radiogroup" aria-label="渠道类型">
          {(["claude", "codex", "dsh"] as const).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={d.kind === k} className="kind-choice" disabled={busy} onClick={() => {
              if (d.kind === k) return;
              setPresetId("");
              setSiteModels(null);
              set({ kind: k, transport: null, keyFrom: null });
            }} data-testid={`channel-kind-${k}`}>
              {k === "dsh" ? "第三方模型网关" : CHANNEL_KIND_LABEL[k]}
              <span className="kind-sub">{k === "claude" ? "用 Claude Code 跑" : k === "codex" ? "用 Codex 跑" : "用 DSH 跑"}</span>
            </button>
          ))}
        </div>
      )}
      <div className="channel-form">
        {!editing && (
          <label className="channel-field">
            <span>渠道预设</span>
            <select className="field" value={presetId} disabled={busy} onChange={(e) => applyPreset(e.target.value)}>
              <option value="">手动填写</option>
              {CHANNEL_PRESETS.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
            </select>
          </label>
        )}
        {preset && (
          <span className="settings-hint">
            {preset.hint} <CredentialLink href={preset.docs} onOpenError={() => setError("未能打开系统浏览器。")}>接入说明</CredentialLink>
          </span>
        )}
        {d.kind === "dsh" && (
          <label className="channel-field">
            <span>接口协议</span>
            <select className="field" value={d.transport ?? ""} disabled={busy} onChange={(e) => {
              setPresetId("");
              setSiteModels(null);
              set({ transport: e.target.value === "openai-completions" ? "openai-completions" : null });
            }}>
              <option value="">Anthropic Messages</option>
              <option value="openai-completions">OpenAI Chat Completions</option>
            </select>
          </label>
        )}
        <label className="channel-field">
          <span>名字</span>
          <input ref={first} className="field" value={d.label} maxLength={40} onChange={(e) => set({ label: e.target.value })} placeholder={d.kind === "claude" ? "例如 中转 Claude" : d.kind === "dsh" ? "例如 中转 DeepSeek" : "例如 GPT-Dxx"} aria-label="渠道名字" data-testid="channel-label" />
        </label>
        <label className="channel-field">
          <span>网址</span>
          <input className="field mono" value={d.baseUrl} disabled={busy} spellCheck={false} onChange={(e) => {
            setSiteModels(null);
            set({ baseUrl: e.target.value });
          }} placeholder={chatCompletions ? "https://example.com/v1" : PLACEHOLDER[d.kind]} aria-label="渠道网址" data-testid="channel-url" />
        </label>
        <label className="channel-field">
          <span>API Key</span>
          <span className="channel-key">
            <input
              ref={keyInput}
              className="field"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={d.key}
              disabled={busy}
              onChange={(e) => {
                setSiteModels(null);
                set({ key: e.target.value });
              }}
              placeholder={keyFromLabel ? `正在用${keyFromLabel}；粘贴新 Key 改用它` : channel?.keySaved ? "已保存；粘贴新 Key 以替换" : "sk-…"}
              aria-label="API Key"
              data-testid="channel-key"
            />
            {amoKeys.map((k) => (
              <button
                key={k.id}
                type="button"
                className="chip small"
                disabled={busy}
                aria-pressed={d.keyFrom === k.id}
                title={`不另存 Key，直接读旧 AMO 保存的那份（只读）${d.baseUrl ? "" : `；网址填 ${k.baseUrl}`}`}
                onClick={() => set({ keyFrom: d.keyFrom === k.id ? null : k.id, key: "", ...(d.baseUrl ? {} : { baseUrl: k.baseUrl }) })}
              >
                沿用{k.label}
              </button>
            ))}
          </span>
        </label>
        {d.kind !== "dsh" && (
          <label className="channel-field">
            <span>模型</span>
            <input className="field mono" value={d.model} spellCheck={false} onChange={(e) => set({ model: e.target.value })} placeholder={d.kind === "claude" ? "留空用 Claude Code 自己的；例如 claude-opus-5-5" : "留空用 Codex 默认的；例如 gpt-5.6-sol"} aria-label="模型" data-testid="channel-model" />
          </label>
        )}
        {d.kind === "dsh" && (
          <>
            <div className="channel-field">
              <span>模型</span>
              <span className="channel-models">
                <textarea
                  className="field mono"
                  rows={3}
                  value={d.models}
                  spellCheck={false}
                  onChange={(e) => set({ models: e.target.value })}
                  placeholder={chatCompletions ? "每行一个渠道模型 ID，首个为默认" : "第三方叫这些模型的名字，一行一个，第一个是默认\n例如 deepseek/deepseek-v4-pro\n留空用 DSH 自带的（deepseek-v4-pro 等官方名字）"}
                  aria-label="模型列表"
                  data-testid="channel-models"
                />
                <button type="button" className="btn-ghost small" disabled={busy || !d.baseUrl.trim()} onClick={() => void readModels()} title="向网址要它的模型列表（GET 网址/v1/models），点选加进来" data-testid="channel-models-read">
                  从网址读取
                </button>
              </span>
            </div>
            {siteModels && siteModels.length > 0 && (
              <div className="channel-site-models" role="group" aria-label="网址上的模型" data-testid="channel-site-models">
                {siteModels.map((m) => (
                  <button key={m} type="button" className="chip small mono" aria-pressed={typed.includes(m)} onClick={() => toggleModel(m)}>
                    {m}
                  </button>
                ))}
              </div>
            )}
            {/* 2026-11-11, the person: 渠道里标哪个型号能看图 — DSH sends pictures only to the names lit here. */}
            {typed.length > 0 && (
              <div className="channel-field">
                <span>能看图</span>
                <span className="channel-images" role="group" aria-label="能看图的型号" data-testid="channel-image-models">
                  {typed.map((m) => {
                    const on = imageChecked(m, d.images, channel, chatCompletions);
                    return (
                      <button key={m} type="button" className="chip small mono" aria-pressed={on} title={on ? "能看图：DSH 会给它发图片；点一下取消" : "不收图片；这个型号能看图的话点亮它"} onClick={() => set({ images: { ...d.images, [m]: !on } })}>
                        {on ? `✓ ${m}` : m}
                      </button>
                    );
                  })}
                </span>
              </div>
            )}
            <span className="settings-hint" data-testid="channel-dsh-hint">
              {chatCompletions
                ? "填渠道的基础网址，例如以 /v1 结尾的地址。可从网址读取并点选模型，或逐行填写渠道提供的模型 ID。发送图片前，在「能看图」中标记支持图片的型号。"
                : "填第三方的 Anthropic 兼容地址，再填写渠道使用的 DeepSeek 模型名。官方名 deepseek-flash 会自动标为「能看图」，渠道使用其他名称时可手动标记。"}
            </span>
          </>
        )}
        {d.kind === "claude" && (
          <>
            <label className="channel-field">
              <span>快速模型</span>
              <input className="field mono" value={d.smallModel} spellCheck={false} onChange={(e) => set({ smallModel: e.target.value })} placeholder="后台小任务用的（ANTHROPIC_DEFAULT_HAIKU_MODEL），可留空" aria-label="快速模型" />
            </label>
            <div className="channel-field">
              <span>Key 的传法</span>
              <span className="settings-row">
                {(
                  [
                    ["bearer", "Authorization: Bearer（多数中转）"],
                    ["x-api-key", "x-api-key（官方 API 风格）"],
                  ] as const
                ).map(([id, label]) => (
                  <button key={id} type="button" className="chip small" aria-pressed={d.claudeAuth === id} onClick={() => set({ claudeAuth: id })}>
                    {label}
                  </button>
                ))}
              </span>
            </div>
          </>
        )}
      </div>

      <div className="channel-balance">
        <span className="settings-label">余额查询</span>
        <div className="settings-row" role="radiogroup" aria-label="余额查询方式">
          {[{ id: "none" as const, label: "不查", hint: "不查询余额" }, ...BALANCE_TEMPLATES].map((t) => (
            <button key={t.id} type="button" role="radio" className="chip small" aria-checked={d.template === t.id} aria-pressed={d.template === t.id} title={t.hint} onClick={() => set({ template: t.id })} data-testid={`balance-${t.id}`}>
              {t.label}
            </button>
          ))}
        </div>
        {tpl && <span className="settings-hint">{tpl.hint}</span>}
        {(d.template === "newapi" || d.template === "sub2api" || d.template === "openai" || d.template === "general") && (
          <label className="channel-field">
            <span>{d.template === "newapi" ? "面板网址" : "查询网址"}</span>
            <input className="field mono" value={d.balanceUrl} spellCheck={false} onChange={(e) => set({ balanceUrl: e.target.value })} placeholder="留空用上面的网址" aria-label="查询网址" />
          </label>
        )}
        {d.template === "newapi" && (
          <>
            <label className="channel-field">
              <span>用户 ID</span>
              <input className="field" value={d.userId} onChange={(e) => set({ userId: e.target.value })} placeholder="面板 → 个人设置里的 ID" aria-label="用户 ID" />
            </label>
            <label className="channel-field">
              <span>系统访问令牌</span>
              <input className="field" type="password" autoComplete="off" value={d.accessToken} onChange={(e) => set({ accessToken: e.target.value })} placeholder={channel?.accessTokenSaved ? "已保存；粘贴新令牌以替换" : "面板 → 个人设置 → 生成系统访问令牌"} aria-label="系统访问令牌" />
            </label>
          </>
        )}
        {d.template === "custom" && (
          <>
            <label className="channel-field">
              <span>查询地址</span>
              <input className="field mono" value={d.balanceUrl} spellCheck={false} onChange={(e) => set({ balanceUrl: e.target.value })} placeholder="{{baseUrl}}/api/balance（GET，自动带 Bearer Key）" aria-label="查询地址" data-testid="balance-url" />
            </label>
            <div className="channel-paths">
              <input className="field mono" value={d.remainingPath} onChange={(e) => set({ remainingPath: e.target.value })} placeholder="剩余：data.balance" aria-label="剩余的位置" data-testid="balance-remaining-path" />
              <input className="field mono" value={d.usedPath} onChange={(e) => set({ usedPath: e.target.value })} placeholder="已用：data.used" aria-label="已用的位置" />
              <input className="field mono" value={d.totalPath} onChange={(e) => set({ totalPath: e.target.value })} placeholder="总额：data.total" aria-label="总额的位置" />
              <input className="field" value={d.divisor} onChange={(e) => set({ divisor: e.target.value })} placeholder="除以（可空）" aria-label="除数" />
              <input className="field" value={d.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="单位 USD" aria-label="单位" />
            </div>
          </>
        )}
        {d.template !== "none" && (
          <div className="settings-row">
            <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void runTest()} data-testid="balance-test">
              测试查询
            </button>
            {test && (
              <span className={test.ok ? "credential-state saved" : "form-error"} role="status" data-testid="balance-test-result">
                {balanceText(test)}
              </span>
            )}
          </div>
        )}
      </div>

      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
      <span className="settings-hint">Key 和令牌保存在系统凭据服务中。Studio 在查询渠道或启动会话时按需使用。</span>
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" onClick={onClose}>
          取消
        </button>
        <button type="button" className="btn-primary small" disabled={busy || !d.label.trim() || !d.baseUrl.trim()} onClick={() => void save()} data-testid="channel-save">
          {editing ? "保存" : "添加"}
        </button>
      </div>
    </Modal>
  );
}
