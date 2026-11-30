import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { apiUrl, DEFAULT_API_URL, MCP_SCOPE, mcpUrl, paths, VERSION } from "./config.js";
import { readJson, tryLock, writeJson } from "./fs.js";
import { rmSync } from "node:fs";

export type Credentials =
  | { type: "api_key"; apiKey: string; apiUrl?: string }
  | {
      type: "oauth";
      accessToken: string;
      refreshToken?: string;
      /** Epoch ms. */
      expiresAt: number;
      clientId: string;
      tokenEndpoint: string;
      apiUrl?: string;
      scope?: string;
      /** Epoch ms of the browser login (identifies this sign-in across refreshes). */
      createdAt?: number;
    };

export interface AuthHeader {
  headers: Record<string, string>;
  source: "env" | "api_key" | "oauth";
  /** Fingerprint of the exact credential these headers came from (see accountFingerprint). */
  account: string;
}

function fingerprintOf(target: string, identity: string): string {
  return createHash("sha256").update(`${target.replace(/\/+$/, "")}|${identity}`).digest("hex").slice(0, 16);
}

const identityOf = (creds: Credentials): string =>
  creds.type === "api_key" ? `key:${creds.apiKey}` : `oauth:${creds.clientId}:${creds.tokenEndpoint}:${creds.createdAt ?? ""}`;

const REFRESH_SKEW_MS = 60_000;

export function loadCredentials(): Credentials | null {
  const data = readJson<Credentials>(paths.credentials());
  if (!data) return null;
  if (data.type === "api_key" && data.apiKey) return data;
  if (data.type === "oauth" && data.accessToken) return data;
  return null;
}

/** Credentials are bound to the API origin they were issued for. */
export function saveCredentials(credentials: Credentials): void {
  withCredentialsLock(() => writeJson(paths.credentials(), { ...credentials, apiUrl: credentials.apiUrl ?? apiUrl() }));
}

/** Login, logout and refresh writes are serialized on one lock file (shared with the Python plugin). */
function withCredentialsLock(fn: () => void): void {
  let release: (() => void) | null = null;
  for (let i = 0; i < 200 && !release; i++) {
    release = tryLock(`${paths.credentials()}.lock`, 15_000);
    if (!release) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
  }
  // Never mutate credentials without owning the lock.
  if (!release) throw new Error("MemContext credentials are busy (another sign-in or refresh is running); try again");
  try {
    fn();
  } finally {
    release();
  }
}

/**
 * Stable, non-secret id of the active account/origin. Session queues are tagged with it so a
 * stale conversation is never replayed into a different account after logout/login.
 */
export function accountFingerprint(target?: string): string | null {
  const envKey = process.env.MEMCONTEXT_API_KEY?.trim();
  const creds = envKey ? null : loadCredentials();
  const identity = envKey ? `key:${envKey}` : creds ? identityOf(creds) : null;
  if (!identity) return null;
  return fingerprintOf(target ?? apiUrl(), identity);
}

export function clearCredentials(): void {
  withCredentialsLock(() => rmSync(paths.credentials(), { force: true }));
}

const origin = (url: string) => url.replace(/\/+$/, "");

/**
 * Resolve request headers for `target` (default: the configured API). Env API key wins, then a
 * saved key, then OAuth (refreshed when due). Saved credentials are only sent to the origin they
 * were issued for; legacy credentials without a binding only to the default API.
 */
export async function getAuthHeader(options: { refresh?: boolean; target?: string } = {}): Promise<AuthHeader | null> {
  const envKey = process.env.MEMCONTEXT_API_KEY?.trim();
  if (envKey) return { headers: { "X-API-Key": envKey }, source: "env", account: fingerprintOf(options.target ?? apiUrl(), `key:${envKey}`) };
  const creds = loadCredentials();
  if (!creds) return null;
  const target = origin(options.target ?? apiUrl());
  if (origin(creds.apiUrl ?? DEFAULT_API_URL) !== target) return null;
  if (creds.type === "api_key") return { headers: { "X-API-Key": creds.apiKey }, source: "api_key", account: fingerprintOf(target, identityOf(creds)) };
  let current = creds;
  if (options.refresh !== false && creds.expiresAt - REFRESH_SKEW_MS < Date.now() && creds.refreshToken) {
    const refreshed = await refreshOAuth(creds);
    if (!refreshed) {
      // Logged out or replaced meanwhile: never fall back to the old token.
      const latest = loadCredentials();
      if (!latest || latest.type !== "oauth" || latest.createdAt !== creds.createdAt) return null;
      current = latest;
    } else current = refreshed;
  }
  return { headers: { Authorization: `Bearer ${current.accessToken}` }, source: "oauth", account: fingerprintOf(target, identityOf(current)) };
}

async function refreshOAuth(creds: Extract<Credentials, { type: "oauth" }>): Promise<Extract<Credentials, { type: "oauth" }> | null> {
  const release = tryLock(`${paths.credentials()}.lock`, 15_000);
  if (!release) {
    // Another process is refreshing: wait briefly for its result instead of sending a stale token.
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const latest = loadCredentials();
      // Only accept the winner's result for the same sign-in and origin.
      if (latest?.type === "oauth" && latest.clientId === creds.clientId && latest.createdAt === creds.createdAt && latest.apiUrl === creds.apiUrl && latest.expiresAt - REFRESH_SKEW_MS > Date.now()) return latest;
    }
    return null;
  }
  try {
    // Another process may have refreshed while we waited for the lock.
    const latest = loadCredentials();
    if (!latest || latest.type !== "oauth" || latest.clientId !== creds.clientId || latest.createdAt !== creds.createdAt || latest.apiUrl !== creds.apiUrl) return null;
    if (latest.expiresAt - REFRESH_SKEW_MS > Date.now()) return latest;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: creds.refreshToken ?? "",
      client_id: creds.clientId,
      resource: mcpUrl(),
    });
    const res = await fetch(creds.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const token = (await res.json()) as TokenResponse;
    if (typeof token.access_token !== "string" || !token.access_token) return null;
    // A logout or new login that happened meanwhile wins over this refresh.
    const current = loadCredentials();
    if (!current || current.type !== "oauth" || current.clientId !== creds.clientId || current.createdAt !== creds.createdAt) return null;
    const next: Extract<Credentials, { type: "oauth" }> = {
      ...creds,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? creds.refreshToken,
      expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
      scope: token.scope ?? creds.scope,
    };
    // Already holding the credentials lock: write directly (compare above + write are atomic w.r.t. login/logout).
    writeJson(paths.credentials(), next);
    return next;
  } catch {
    return null;
  } finally {
    release();
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  authorization_response_iss_parameter_supported?: boolean;
}

export async function discoverAuthServer(base = apiUrl()): Promise<AuthServerMetadata> {
  const res = await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`OAuth discovery failed (${res.status})`);
  return (await res.json()) as AuthServerMetadata;
}

const base64url = (buf: Buffer) => buf.toString("base64url");

export interface LoginOptions {
  /** Open the system browser automatically (default true). */
  openBrowser?: boolean;
  /** Called with the authorize URL so callers can print it. */
  onUrl?: (url: string) => void;
  /** Loopback port; 0 picks a free port. */
  port?: number;
  timeoutMs?: number;
}

/**
 * OAuth 2.1 authorization code + PKCE with a loopback redirect (RFC 8252).
 * The client registers itself (DCR) once per redirect URI and is reused afterwards.
 */
export async function loginWithBrowser(options: LoginOptions = {}): Promise<Credentials> {
  const meta = await discoverAuthServer();
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = base64url(randomBytes(24));

  const { server, port } = await listen(options.port ?? 19897);
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  try {
    const clientId = await ensureClient(meta, redirectUri);
    const authorize = new URL(meta.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: `${MCP_SCOPE} offline_access`,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: mcpUrl(),
      prompt: "consent",
    }).toString();
    options.onUrl?.(authorize.toString());
    if (options.openBrowser !== false) openUrl(authorize.toString());

    const params = await waitForCallback(server, state, options.timeoutMs ?? 5 * 60_000);
    // RFC 9207: when the server advertises iss in responses, it must be present and match.
    const iss = params.get("iss");
    if ((iss && iss !== meta.issuer) || (!iss && meta.authorization_response_iss_parameter_supported)) throw new Error("OAuth issuer mismatch");
    const code = params.get("code");
    if (!code) throw new Error(params.get("error_description") || params.get("error") || "No authorization code");

    const res = await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: mcpUrl(),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Token exchange failed (${res.status})`);
    const token = (await res.json()) as TokenResponse;
    if (typeof token.access_token !== "string" || !token.access_token) throw new Error("Token exchange returned no access token");
    const creds: Credentials = {
      type: "oauth",
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
      clientId,
      tokenEndpoint: meta.token_endpoint,
      scope: token.scope,
      createdAt: Date.now(),
    };
    saveCredentials(creds);
    return creds;
  } finally {
    server.close();
  }
}

async function ensureClient(meta: AuthServerMetadata, redirectUri: string): Promise<string> {
  const saved = readJson<{ clientId: string; redirectUri: string; issuer: string }>(paths.oauthClient());
  if (saved && saved.redirectUri === redirectUri && saved.issuer === meta.issuer) return saved.clientId;
  if (!meta.registration_endpoint) throw new Error("Authorization server does not support dynamic client registration");
  const res = await fetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "MemContext Plugins",
      client_uri: "https://memcontext.in",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: `${MCP_SCOPE} offline_access`,
      software_id: "memcontext-plugin",
      software_version: VERSION,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Client registration failed (${res.status})`);
  const client = (await res.json()) as { client_id: string };
  writeJson(paths.oauthClient(), { clientId: client.client_id, redirectUri, issuer: meta.issuer });
  return client.client_id;
}

function listen(preferred: number): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    const onError = (err: NodeJS.ErrnoException) => {
      if (preferred !== 0 && err.code === "EADDRINUSE") {
        server.removeAllListeners();
        listen(0).then(resolve, reject);
      } else reject(err);
    };
    server.once("error", onError);
    server.listen(preferred, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : preferred;
      resolve({ server, port });
    });
  });
}

const PAGE = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;background:#0b0b0c;color:#f4f4f5;display:grid;place-items:center;min-height:100vh;margin:0"><div style="text-align:center;max-width:420px"><div style="font-size:42px">${title.startsWith("Connected") ? "✓" : "!"}</div><h1 style="font-weight:600">${title}</h1><p style="color:#a1a1aa">${body}</p></div></body></html>`;

function waitForCallback(server: Server, state: string, timeoutMs: number): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for browser sign-in")), timeoutMs);
    server.on("request", (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      if (url.searchParams.get("state") !== state) {
        res.writeHead(400, { "Content-Type": "text/html" }).end(PAGE("Sign-in failed", "The sign-in state did not match. Run the login again."));
        return;
      }
      const ok = Boolean(url.searchParams.get("code"));
      res
        .writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" })
        .end(ok ? PAGE("Connected to MemContext", "You can close this tab and return to your terminal.") : PAGE("Sign-in failed", "Access was not granted. Return to your terminal and try again."));
      clearTimeout(timer);
      resolve(url.searchParams);
    });
  });
}

export function openUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  const [cmd, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // Printing the URL is the fallback.
  }
}
