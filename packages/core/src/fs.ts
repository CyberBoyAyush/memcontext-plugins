import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Atomic write with owner-only permissions (credentials and state never leak to other users). */
export function writeJson(file: string, data: unknown, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  renameSync(tmp, file);
}

export function writeText(file: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file);
}

/**
 * Best-effort exclusive lock. Returns a release function, or null when another process
 * holds a fresh lock. Stale locks (older than `staleMs`) are taken over.
 */
export function tryLock(file: string, staleMs = 30_000): (() => void) | null {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(file, "wx"));
  } catch {
    try {
      if (Date.now() - statSync(file).mtimeMs < staleMs) return null;
      rmSync(file, { force: true });
      closeSync(openSync(file, "wx"));
    } catch {
      return null;
    }
  }
  return () => rmSync(file, { force: true });
}

export const exists = (file: string): boolean => existsSync(file);
