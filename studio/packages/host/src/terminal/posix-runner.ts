import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

export interface PosixTerminalJob {
  argv: readonly [string, ...string[]];
  cwd: string;
  env: NodeJS.ProcessEnv;
  track: boolean;
}

const socket = createConnection(process.argv[2]!);
const incoming = createInterface({ input: socket });
socket.on("error", () => { process.exitCode = 1; });
incoming.once("line", (data) => {
  const { argv: [exe, ...args], cwd, env, track } = JSON.parse(data) as PosixTerminalJob;
  for (const key of ["TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(exe, args, { cwd, env, stdio: "inherit" });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 2000).unref();
  };
  incoming.once("line", (line) => { if (line === "stop") stop(); });
  // The CLI gets Ctrl+C directly from the tty; keep observing it until it actually exits.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  child.once("spawn", () => socket.write("ready\n"));
  child.once("error", (err) => {
    process.stderr.write(`XPlatform: ${err.message}\n`);
    socket.end();
    process.exitCode = 1;
  });
  child.once("exit", (code) => {
    socket.end();
    if (track || stopping || !process.stdin.isTTY) {
      process.exitCode = code ?? 0;
      return;
    }
    // Keep an ordinary shell open after an untracked session, using only the terminal's own environment.
    const shellEnv = { ...process.env };
    delete shellEnv.ELECTRON_RUN_AS_NODE;
    spawn(shellEnv.SHELL || "/bin/sh", ["-i"], { cwd, env: shellEnv, stdio: "inherit" }).once("error", () => { process.exitCode = 1; });
  });
});
