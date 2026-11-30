import { execFileSync } from "node:child_process";
import { basename, dirname, isAbsolute, resolve } from "node:path";

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 1000, encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

/** "git@github.com:Org/My.Repo.git" -> "my.repo"; "https://host/org/name" -> "name". */
export function repoNameFromRemote(remote: string): string | null {
  const cleaned = remote.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const last = cleaned.split(/[/:]/).filter(Boolean).pop();
  return last ? normalizeProject(last) : null;
}

/** Same rule as the MemContext API and MCP server ("My-App_v2" -> "myappv2"), so every surface agrees. */
export function normalizeProject(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s_-]+/g, "")
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 100);
}

export interface ProjectInfo {
  /** MemContext project name, or undefined outside any recognizable project. */
  name?: string;
  /** Repository root (main checkout for worktrees). */
  root?: string;
  /** The checkout actually being worked in (a linked worktree's own folder). Policy is read here. */
  workspace?: string;
}

/**
 * Project = git remote repo name, so Claude Code, Codex, Cursor… in the same repo share memory.
 * Worktrees resolve to the main checkout. Falls back to the folder name for non-git dirs,
 * and to nothing for the home directory.
 */
export function detectProject(cwd: string | undefined, override?: string): ProjectInfo {
  if (override) return { name: normalizeProject(override) };
  if (!cwd) return {};
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top) {
    const common = git(cwd, ["rev-parse", "--git-common-dir"]);
    const commonAbs = common ? (isAbsolute(common) ? common : resolve(cwd, common)) : null;
    const root = commonAbs && basename(commonAbs) === ".git" ? dirname(commonAbs) : top;
    const remote = git(cwd, ["config", "--get", "remote.origin.url"]);
    const name = (remote && repoNameFromRemote(remote)) || normalizeProject(basename(root));
    return { name: name || undefined, root, workspace: top };
  }
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home && resolve(cwd) === resolve(home)) return {};
  const name = normalizeProject(basename(resolve(cwd)));
  return { name: name || undefined, root: resolve(cwd), workspace: resolve(cwd) };
}
