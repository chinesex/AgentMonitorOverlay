import { useRef, useState } from "react";
import type { ChannelKind, ChannelModelRefresh, ModelChannel, ModelProfile, StudioSettings } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { CredentialMessage, GlmCredentialSection, useCredentials, type SettingsMessage } from "./CredentialsSection.js";
import { PresetsSection } from "./PresetsSection.js";
import { ChannelNavItem, ChannelPage, SCHEME, useChannels } from "./ChannelsSection.js";
import { ChannelDialog } from "./ChannelDialog.js";
import { QuickModelsSection } from "./QuickModelsSection.js";
import { DshSection } from "./DshSection.js";
import { ClaudeCodeSection } from "./ClaudeCodeSection.js";
import { ClaudeAccountsSection } from "./ClaudeAccountsSection.js";
import { CodexAccountSection } from "./CodexAccountSection.js";
import { useProfiles } from "../lib/balance.js";
import { invalidateProfileChoices } from "../lib/choices.js";

/** What each 「+ … 方案」 adds. */
const ADD_HINT = {
  codex: "添加一个用 Codex 跑的第三方接口（OpenAI 兼容）",
  claude: "添加一个用 Claude Code 跑的第三方接口（Anthropic 兼容）",
  dsh: "添加一个用 DSH 跑的第三方 DeepSeek（要 Anthropic 兼容的地址，模型名和官方一致）",
} as const;

// 设置 → 模型. S18 (2026-10-18): a list on the left — 支持的渠道 (built in), 第三方 (the person's own endpoints, each run
// as a Codex or a Claude one; added from the two buttons under them), then 快速选择 and 常用预设, which belong to no
// channel — and the chosen entry on the right. A channel's page holds everything about it: key, balance, hiding, the
// Claude subscription's accounts (Claude 多账号, 2026-11-03) or the DSH clone, the order and defaults of its models, and its 自动压缩点.

const CODEX = "codex-default";
const CLAUDE_SUBSCRIPTION = "claude-subscription";
const GLM = "claude-glm";

type View = { kind: "channel"; id: string } | { kind: "quick" } | { kind: "presets" };

/** What was open last: 设置 opens on it again (for this window). */
let lastView: View | null = null;

const SOURCE_LABEL: Record<Extract<ChannelModelRefresh, { status: "updated" }>["source"], string> = {
  provider: "渠道接口",
  codex: "Codex 当前目录",
  claude: "Claude Code",
  dsh: "本机 DSH",
};

function credentialAction(profile: ModelProfile | undefined): string | null {
  if (!profile) return null;
  if (profile.custom) return "编辑渠道";
  if (profile.id === CODEX || profile.id === CLAUDE_SUBSCRIPTION) return "管理登录";
  if (profile.id === GLM) return "设置 API Key";
  if (profile.runtime === "dsh") return "检查连接";
  return null;
}

export function ModelsPage({ link, settings }: { link: HostLink; settings: StudioSettings | null }) {
  const { list, setCredentials, reloadCredentials } = useCredentials(link);
  const profiles = useProfiles(link);
  const [channels, reloadChannels] = useChannels(link);
  const [view, setViewState] = useState<View | null>(lastView);
  const setView = (v: View | null) => {
    lastView = v;
    setViewState(v);
  };
  const [dialog, setDialog] = useState<{ channel: ModelChannel | null; kind: ChannelKind; focusKey?: boolean } | null>(null);
  const [message, setMessage] = useState<SettingsMessage>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [results, setResults] = useState<ChannelModelRefresh[] | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const credentialsTarget = useRef<HTMLDivElement>(null);
  if (!profiles) return <span className="settings-hint">正在读取渠道…</span>;

  const builtin = profiles.filter((p) => !p.custom);
  const custom = profiles.filter((p) => p.custom);
  // The chosen channel, or the first one when nothing (or a channel since removed) is chosen.
  const chosen = view?.kind === "channel" ? profiles.find((p) => p.id === view.id) : undefined;
  const current: View = view && (view.kind !== "channel" || chosen) ? view : profiles[0] ? { kind: "channel", id: profiles[0].id } : { kind: "quick" };
  const profile = current.kind === "channel" ? profiles.find((p) => p.id === current.id) : undefined;
  const channel = profile ? channels.find((c) => c.id === profile.id) : undefined;

  const extra =
    profile?.id === CODEX ? (
      <CodexAccountSection link={link} />
    ) : profile?.runtime === "claude" ? (
      <>
        {profile.id === CLAUDE_SUBSCRIPTION && settings && <ClaudeAccountsSection link={link} settings={settings} />}
        {profile.id === GLM && <GlmCredentialSection link={link} credential={list?.find((value) => value.id === profile.credentialId)} onSaved={setCredentials} onCheck={() => reloadCredentials(true)} />}
        <ClaudeCodeSection link={link} />
      </>
    ) : profile && !profile.custom && profile.runtime === "dsh" ? (
      <DshSection link={link} credentialId={profile.credentialId} />
    ) : undefined;

  const select = (v: View) => {
    setView(v);
    setMessage(null);
  };

  function openCredentials(profileId: string) {
    select({ kind: "channel", id: profileId });
    const provider = channels.find((item) => item.id === profileId);
    if (provider) {
      setDialog({ channel: provider, kind: provider.kind, focusKey: true });
    } else {
      requestAnimationFrame(() => credentialsTarget.current?.focus());
    }
  }

  async function refreshModels() {
    setRefreshing(true);
    setResults(null);
    setRefreshError(null);
    try {
      setResults(await call(link, "POST /api/channels/refresh-models"));
      invalidateProfileChoices();
      void reloadCredentials().catch(() => undefined);
    } catch (err) {
      setRefreshError(err instanceof HostApiError ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="models-layout">
      <nav className="models-nav" aria-label="渠道">
        <button type="button" className="btn-primary small models-refresh" disabled={refreshing || !profiles.length} onClick={() => void refreshModels()} data-testid="models-refresh">
          {refreshing ? "正在获取型号…" : "一键获取最新型号"}
        </button>
        <span className="models-nav-group">支持的渠道</span>
        {builtin.map((p) => (
          <ChannelNavItem key={p.id} profile={p} channel={undefined} selected={current.kind === "channel" && current.id === p.id} onSelect={() => select({ kind: "channel", id: p.id })} />
        ))}
        <span className="models-nav-group">第三方</span>
        {custom.map((p) => (
          <ChannelNavItem key={p.id} profile={p} channel={channels.find((c) => c.id === p.id)} selected={current.kind === "channel" && current.id === p.id} onSelect={() => select({ kind: "channel", id: p.id })} />
        ))}
        {(["codex", "claude", "dsh"] as const).map((k) => (
          <button key={k} type="button" className="models-nav-add" onClick={() => setDialog({ channel: null, kind: k })} title={ADD_HINT[k]} data-testid={`channel-add-${k}`}>
            + {SCHEME[k]}
          </button>
        ))}
        <span className="models-nav-sep" aria-hidden="true" />
        <button type="button" aria-current={current.kind === "quick" ? "page" : undefined} className="models-nav-item plain" onClick={() => select({ kind: "quick" })} data-testid="models-nav-quick">
          快速选择
        </button>
        <button type="button" aria-current={current.kind === "presets" ? "page" : undefined} className="models-nav-item plain" onClick={() => select({ kind: "presets" })} data-testid="models-nav-presets">
          常用预设
        </button>
      </nav>
      <div className="models-detail" key={current.kind === "channel" ? current.id : current.kind}>
        {refreshError && <span className="form-error" role="alert">{refreshError}</span>}
        {results && (
          <details className="models-refresh-results" open data-testid="models-refresh-results">
            <summary><span role="status">上次刷新获取了 {results.filter((result) => result.status === "updated").length}/{results.length} 个渠道的型号</span></summary>
            <ul>
              {results.map((result) => {
                const action = result.status === "updated" ? null : credentialAction(profiles.find((item) => item.id === result.profileId));
                return (
                  <li key={result.profileId}>
                    <b>{result.label}</b>
                    <span className={result.status === "failed" ? "form-error" : "settings-hint"}>
                      {result.status === "updated" ? `${SOURCE_LABEL[result.source]}返回 ${result.count} 个型号` : result.message}
                    </span>
                    {action && <button type="button" className="link-btn" onClick={() => openCredentials(result.profileId)}>{action}</button>}
                  </li>
                );
              })}
            </ul>
          </details>
        )}
        <CredentialMessage message={message} />
        {profile && (
          <ChannelPage
            link={link}
            settings={settings}
            profile={profile}
            channel={channel}
            credentials={list}
            extra={extra}
            credentialsTarget={credentialsTarget}
            onEdit={(c) => setDialog({ channel: c, kind: c.kind })}
            onRemoved={(c) => {
              setView(null);
              setMessage({ text: `已删除渠道「${c.label}」` });
            }}
          />
        )}
        {current.kind === "quick" && <QuickModelsSection link={link} settings={settings} profiles={profiles} />}
        {current.kind === "presets" && <PresetsSection link={link} presets={settings?.presets ?? []} />}
      </div>
      {dialog && (
        <ChannelDialog
          link={link}
          channel={dialog.channel}
          kind={dialog.kind}
          focusKey={dialog.focusKey}
          onClose={() => setDialog(null)}
          onSaved={(c, note) => {
            const added = !dialog.channel;
            setDialog(null);
            reloadChannels();
            setView({ kind: "channel", id: c.id });
            setMessage({ text: note ?? (added ? `已添加渠道「${c.label}」，新建任务和新会话里可以选它了` : `已保存渠道「${c.label}」`) });
          }}
        />
      )}
    </div>
  );
}
