import { useState } from "react";
import type { Workspace } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { GameProjectContent, type GameProjectSection } from "./GameProjectContent.js";

export function GameProjectDialog({ link, workspace, initialSection = "build", onClose }: { link: HostLink; workspace: Workspace; initialSection?: GameProjectSection; onClose(): void }) {
  const [section, setSection] = useState<GameProjectSection>(initialSection);
  const [busy, setBusy] = useState(false);
  return (
    <Modal portal backdropClassName="confirm-backdrop game-project-backdrop" className="confirm-modal game-project" labelledBy="game-project-title" testId="game-project" onClose={onClose} busy={busy}>
      <span className="modal-title" id="game-project-title">游戏工作台 · {workspace.name}</span>
      <div className="game-project-tabs" aria-label="游戏工作台">
        <button type="button" className={section === "build" ? "btn-primary small" : "btn-ghost small"} aria-pressed={section === "build"} onClick={() => setSection("build")}>Android 构建</button>
        <button type="button" className={section === "settings" ? "btn-primary small" : "btn-ghost small"} aria-pressed={section === "settings"} onClick={() => setSection("settings")}>项目配置</button>
        <button type="button" className={section === "tables" ? "btn-primary small" : "btn-ghost small"} aria-pressed={section === "tables"} onClick={() => setSection("tables")}>本地化与数值表</button>
      </div>

      <GameProjectContent link={link} workspace={workspace} section={section} onBusyChange={setBusy} />
      <div className="settings-row end"><button type="button" className="btn-ghost small" disabled={busy} onClick={onClose}>返回项目设置</button></div>
    </Modal>
  );
}
