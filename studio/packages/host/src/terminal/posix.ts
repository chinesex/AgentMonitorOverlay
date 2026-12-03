import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { posixCliCandidates } from "@amo-studio/locate";
import { terminalCommand, type TerminalHandle, type TerminalLaunch } from "./launcher.js";
import type { PosixTerminalJob } from "./posix-runner.js";

const choices = [
  ["gnome-terminal", (title: string) => ["--wait", "--title", title, "--"]],
  ["konsole", (title: string) => ["--nofork", "-p", `tabtitle=${title}`, "-e"]],
  ["xfce4-terminal", (title: string) => ["--disable-server", "--title", title, "--execute"]],
  ["kitty", (title: string) => ["--title", title, "--"]],
  ["alacritty", (title: string) => ["--title", title, "-e"]],
  ["xterm", (title: string) => ["-T", title, "-e"]],
  ["x-terminal-emulator", () => ["-e"]],
] as const;

const terminalError = (message: string) => Object.assign(new Error(message), { code: "bad_request" });

/** Terminal emulators can delegate to an existing desktop process, so send the target environment over a private socket. */
export async function launchPosixTerminal(request: TerminalLaunch): Promise<TerminalHandle | undefined> {
  const argv = request.argv;
  if (!argv) throw terminalError("没有可在这个终端运行的命令");
  const mac = process.platform === "darwin";
  const linux = process.platform === "linux" ? choices.flatMap(([name, opts]) => posixCliCandidates(name).slice(0, 1).map((exe) => ({ exe, opts }))).at(0) : undefined;
  if (!mac && !linux) throw terminalError("没有找到可打开的桌面终端。请安装 GNOME Terminal、Konsole、Xfce Terminal 或 xterm 后再试。");
  // AF_UNIX paths are limited to about 100 bytes on macOS and Linux.
  const temp = tmpdir();
  const dir = mkdtempSync(join(Buffer.byteLength(temp) > 70 ? "/tmp" : temp, "amo-term-"));
  const path = join(dir, "s");
  const server = createServer();
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    server.listen(path);
    await once(server, "listening");
  } catch (err) {
    remove();
    throw err;
  }

  const forwarded = request.envMode === "replace" ? {} : { ...process.env };
  delete forwarded.ELECTRON_RUN_AS_NODE;
  const job: PosixTerminalJob = { argv, cwd: request.cwd, env: { ...forwarded, ...request.env }, track: !!request.track };
  const runner = fileURLToPath(new URL("./posix-runner.js", import.meta.url));
  const run = ["/usr/bin/env", ...(process.versions.electron ? ["ELECTRON_RUN_AS_NODE=1"] : []), process.execPath, runner, path] as const;

  return new Promise((resolve, reject) => {
    let ready = false;
    let running = true;
    const listeners: Array<() => void> = [];
    const timer = setTimeout(() => failed("终端未能启动命令。请检查桌面终端是否可用。"), 12_000);
    const failed = (message: string) => {
      clearTimeout(timer);
      server.close();
      remove();
      reject(terminalError(message));
    };
    server.once("connection", (socket) => {
      server.close();
      remove();
      socket.unref();
      socket.setEncoding("utf8");
      socket.write(`${JSON.stringify(job)}\n`);
      socket.on("data", (data: string) => {
        if (ready || data.trim() !== "ready") return;
        ready = true;
        clearTimeout(timer);
        // Kept until the runner has finished the CLI. A terminal launcher daemon may exit long before then.
        resolve(request.track ? {
          get running() { return running; },
          onExit(listener) { if (running) listeners.push(listener); else listener(); },
          kill() { if (running) socket.write("stop\n"); },
        } : undefined);
      });
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        running = false;
        if (!ready) failed("终端里的命令无法启动。请检查程序和工作目录。");
        for (const listener of listeners.splice(0)) listener();
      });
    });

    let launch: [string, string[]];
    if (mac) {
      // Only the runner path goes on disk. LaunchServices opens a .command file in Terminal without AppleScript access.
      const script = join(dir, "XPlatform.command");
      try {
        writeFileSync(script, `#!/bin/sh\nexec ${terminalCommand(run, "darwin")}\n`, { mode: 0o700 });
      } catch {
        return failed("无法建立终端启动文件");
      }
      launch = ["/usr/bin/open", ["-b", "com.apple.Terminal", script]];
    } else {
      launch = [linux!.exe, [...linux!.opts(request.title.replace(/[\x00-\x1f\x7f]/g, "")), ...run]];
    }
    const child = spawn(...launch, { detached: true, stdio: "ignore" });
    child.once("error", () => { if (!ready) failed("无法打开桌面终端"); });
    child.once("exit", (code) => { if (!ready && code !== 0) failed("桌面终端启动失败"); });
    child.unref();
  });
}
