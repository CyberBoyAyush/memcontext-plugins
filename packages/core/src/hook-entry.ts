// Bundled into every plugin as dist/hook.cjs: `node hook.cjs <harness> <event>` with hook JSON on stdin.
import { recoverStaleSessions, runHook, type HookPayload } from "./hook.js";
import { formatStatus, getStatus } from "./status.js";

async function readStdin(timeoutMs: number): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    let data = "";
    const done = () => resolve(data);
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      done();
    });
    process.stdin.on("error", done);
  });
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === "--recover") {
    await recoverStaleSessions(argv[1] || undefined).catch(() => 0);
    process.exit(0);
  }
  if (argv[0] === "--status") {
    const report = await getStatus();
    process.stdout.write(`${formatStatus(report)}\n`, () => process.exit(0));
    return;
  }
  const [harness, event] = argv;
  const raw = await readStdin(3000);
  let input: HookPayload = {};
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed as HookPayload;
  } catch {
    input = {};
  }
  // Hooks must never fail the agent: any error becomes "no output".
  const result = await runHook(harness, event, input).catch(() => ({ stdout: "" }));
  // Exit explicitly so idle keep-alive sockets never hold the agent's hook open.
  process.stdout.write(result.stdout ? `${result.stdout}\n` : "", () => process.exit(0));
}

if (!process.env.MEMCONTEXT_HOOK_NO_AUTORUN) void main();
