import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const WINDOWS_EXT = [".cmd", ".exe", ".bat", ".com"];

/** Find an executable on PATH without spawning a shell. */
export function which(cmd: string): string | null {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ...WINDOWS_EXT] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, cmd + ext);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** Run a CLI non-interactively; output is captured and stripped of ANSI codes. */
export function run(cmd: string, args: string[], options: { timeoutMs?: number; input?: string; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const resolved = which(cmd) ?? cmd;
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
    const child = spawn(resolved, args, {
      cwd: options.cwd,
      shell: useShell,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: process.env.CI ?? "1" },
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    if (options.input !== undefined) child.stdin?.end(options.input);
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 120_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: stderr + String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: stdout.replace(ANSI, ""), stderr: stderr.replace(ANSI, "") });
    });
  });
}

export function runSync(cmd: string, args: string[]): RunResult {
  const r = spawnSync(which(cmd) ?? cmd, args, { encoding: "utf8", timeout: 20_000, env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status ?? 1, stdout: (r.stdout ?? "").replace(ANSI, ""), stderr: (r.stderr ?? "").replace(ANSI, "") };
}
