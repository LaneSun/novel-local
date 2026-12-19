// Novelia authentication client.
// Security invariants:
// - Password values are wrapped in RedactedSecret and never returned/logged.
// - Access tokens live in memory only; optional refresh-token persistence goes
//   exclusively to <runtimeDir>/novelia-session.json with 0o600 permissions.
// - All thrown errors are sanitized so neither passwords nor tokens leak.

import { join } from "@std/path";
import type { AuthState, AuthStatusDto } from "@shared/api.ts";

const SESSION_FILENAME = "novelia-session.json";
const DEFAULT_AUTH_BASE_URL = "https://auth.novelia.cc/api";

export class RedactedSecret {
  #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return "[REDACTED]";
  }

  toJSON(): string {
    return "[REDACTED]";
  }

  [Symbol.for("Deno.customInspect")](): string {
    return "[REDACTED]";
  }
}

export interface ParsedEnvCredentials {
  username: string;
  password: RedactedSecret;
  keysDetected: string[];
}

export interface DecodedJwtPayload {
  sub?: string;
  uid?: string;
  role?: string;
  crat?: number;
  exp?: number;
  iat?: number;
}

function stripSurroundingQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

export async function parseEnvFileCredentials(
  envFilePath: string,
): Promise<ParsedEnvCredentials | null> {
  const fileValues = new Map<string, string>();
  try {
    const text = await Deno.readTextFile(envFilePath);
    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("export ")) {
        line = line.slice("export ".length).trimStart();
      }
      const eqIndex = line.indexOf("=");
      if (eqIndex <= 0) continue;
      const key = line.slice(0, eqIndex).trim();
      if (!key) continue;
      const value = stripSurroundingQuotes(line.slice(eqIndex + 1).trim());
      fileValues.set(key, value);
    }
  } catch {
    // Missing/unreadable env file is treated as empty; env fallback still applies.
  }

  const lookup = (key: string): string | null => {
    const fromFile = fileValues.get(key);
    if (fromFile !== undefined && fromFile !== "") return key;
    try {
      const fromEnv = Deno.env.get(key);
      if (fromEnv !== undefined && fromEnv !== "") return key;
    } catch {
      // Env access may be denied; ignore.
    }
    return null;
  };

  const readValue = (key: string | null): string | null => {
    if (!key) return null;
    const fromFile = fileValues.get(key);
    if (fromFile !== undefined && fromFile !== "") return fromFile;
    try {
      const fromEnv = Deno.env.get(key);
      if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
    } catch {
      // ignore
    }
    return null;
  };

  const usernameKey = lookup("NOVEL_USER_ID") ?? lookup("NOVELIA_USERNAME");
  const passwordKey = lookup("NOVEL_USER_PASS") ?? lookup("NOVELIA_PASSWORD");
  if (!usernameKey || !passwordKey) return null;

  const username = readValue(usernameKey);
  const passwordValue = readValue(passwordKey);
  if (!username || !passwordValue) return null;

  return {
    username,
    password: new RedactedSecret(passwordValue),
    keysDetected: [usernameKey, passwordKey],
  };
}

export function decodeJwtPayload(jwt: string): DecodedJwtPayload | null {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  const segment = parts[1];
  if (!segment) return null;
  try {
    let base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4 !== 0) base64 += "=";
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const jsonText = new TextDecoder().decode(bytes);
    const parsed: unknown = JSON.parse(jsonText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as DecodedJwtPayload;
  } catch {
    return null;
  }
}

export function maskUsername(name: string): string {
  if (!name) return "";
  if (name.length <= 1) return "***";
  if (name.length === 2) return `${name.slice(0, 1)}***`;
  return `${name.slice(0, 2)}***${name.slice(-1)}`;
}

export function classify401Response(
  res: Response,
  bodyText: string,
): "TOKEN_INVALID" | "NSFW_AGE_RESTRICTED" | "ACCESS_DENIED" {
  const wwwAuthenticate = res.headers?.get?.("www-authenticate")?.toLowerCase() ?? "";
  if (
    wwwAuthenticate.includes("invalid_token") ||
    bodyText.includes("Token不合法") ||
    bodyText.includes("过期")
  ) {
    return "TOKEN_INVALID";
  }
  if (bodyText.includes("太年轻")) {
    return "NSFW_AGE_RESTRICTED";
  }
  if (bodyText.includes("没有权限")) {
    return "ACCESS_DENIED";
  }
  return "TOKEN_INVALID";
}

class SanitizedAuthError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "SanitizedAuthError";
    this.code = code;
  }
}

function extractRefreshTokenFromHeaders(headers: Headers): string | null {
  const cookies: string[] = [];
  try {
    const maybe = headers as Headers & { getSetCookie?: () => string[] };
    if (typeof maybe.getSetCookie === "function") {
      const list = maybe.getSetCookie();
      if (Array.isArray(list)) cookies.push(...list);
    }
  } catch {
    // fall through
  }
  if (cookies.length === 0) {
    try {
      const single = headers.get("set-cookie");
      if (single) cookies.push(single);
    } catch {
      // ignore
    }
  }

  for (const cookie of cookies) {
    const match = cookie.match(/(?:^|[;,])\s*refresh-token=([^;,\s]+)/i);
    if (match && match[1]) {
      const rawValue = stripSurroundingQuotes(match[1]);
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
}

export interface NoveliaAuthManagerOptions {
  envFilePath: string;
  runtimeDir: string;
  authBaseUrl?: string;
  fetchFn?: typeof fetch;
}

export interface AccessTokenResult {
  token: string;
  generation: number;
}

export class NoveliaAuthManager {
  private readonly envFilePath: string;
  private readonly runtimeDir: string;
  private readonly sessionFilePath: string;
  private readonly authBaseUrl: string;
  private readonly fetchFn: typeof fetch;

  private credentials: ParsedEnvCredentials | null = null;
  private credentialsLoaded = false;
  private envKeysDetected: string[] = [];

  private accessToken: string | null = null;
  private accessExp: number | null = null;
  private tokenGeneration = 0;

  private refreshToken: string | null = null;
  private refreshExp: number | null = null;

  private authInFlight: Promise<AccessTokenResult> | null = null;

  private lastErrorCode: string | null = null;
  private lastErrorMessage: string | null = null;

  constructor(options: NoveliaAuthManagerOptions) {
    this.envFilePath = options.envFilePath;
    this.runtimeDir = options.runtimeDir;
    this.sessionFilePath = join(options.runtimeDir, SESSION_FILENAME);
    this.authBaseUrl = (options.authBaseUrl ?? DEFAULT_AUTH_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.loadPersistedSession();
  }

  private loadPersistedSession(): void {
    try {
      const text = Deno.readTextFileSync(this.sessionFilePath);
      const parsed: unknown = JSON.parse(text);
      let token: unknown = null;
      if (typeof parsed === "string") {
        token = parsed;
      } else if (typeof parsed === "object" && parsed !== null) {
        const record = parsed as Record<string, unknown>;
        token = record.refreshToken ?? record["refresh-token"] ?? record.refresh_token ?? null;
      }
      if (typeof token === "string" && token.length > 0) {
        this.refreshToken = token;
        this.refreshExp = decodeJwtPayload(token)?.exp ?? null;
      }
    } catch {
      // Missing or malformed session file: start fresh.
    }
  }

  private async ensureCredentials(): Promise<ParsedEnvCredentials | null> {
    if (!this.credentialsLoaded) {
      this.credentials = await parseEnvFileCredentials(this.envFilePath);
      this.envKeysDetected = this.credentials?.keysDetected ?? [];
      this.credentialsLoaded = true;
    }
    return this.credentials;
  }

  private sanitizeErrorMessage(message: string, extraSecrets: Array<string | null> = []): string {
    const secrets = new Set<string>();
    if (this.credentials) secrets.add(this.credentials.password.reveal());
    if (this.accessToken) secrets.add(this.accessToken);
    if (this.refreshToken) secrets.add(this.refreshToken);
    for (const extra of extraSecrets) {
      if (extra) secrets.add(extra);
    }
    let safe = message;
    for (const secret of secrets) {
      if (!secret) continue;
      if (safe.includes(secret)) {
        safe = safe.split(secret).join("[REDACTED]");
      }
    }
    return safe;
  }

  private async persistSession(): Promise<void> {
    if (!this.refreshToken) {
      await this.removeSessionFile();
      return;
    }
    try {
      await Deno.mkdir(this.runtimeDir, { recursive: true });
      const payload = JSON.stringify({ refreshToken: this.refreshToken }) + "\n";
      await Deno.writeTextFile(this.sessionFilePath, payload, { mode: 0o600 });
      if (Deno.build.os !== "windows") {
        try {
          await Deno.chmod(this.sessionFilePath, 0o600);
        } catch {
          // ignore chmod failures on unusual filesystems
        }
      }
    } catch {
      // Persistence failure must not break authentication.
    }
  }

  private async removeSessionFile(): Promise<void> {
    try {
      await Deno.remove(this.sessionFilePath);
    } catch {
      // ignore missing file / permissions
    }
  }

  private setAccessToken(token: string): void {
    this.accessToken = token;
    const payload = decodeJwtPayload(token);
    this.accessExp = payload && typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp
      : null;
    this.tokenGeneration += 1;
  }

  private async performAuth(): Promise<AccessTokenResult> {
    const creds = await this.ensureCredentials();
    if (!creds) {
      const error = new SanitizedAuthError(
        "Novelia credentials are not configured",
        "UNCONFIGURED",
      );
      this.lastErrorCode = error.code;
      this.lastErrorMessage = error.message;
      throw error;
    }

    let candidateToken: string | null = null;
    let candidateRefresh: string | null = null;

    try {
      const nowSec = Date.now() / 1000;
      let refreshed = false;

      if (
        this.refreshToken &&
        (this.refreshExp === null || nowSec < this.refreshExp - 300)
      ) {
        const refreshUrl = `${this.authBaseUrl}/v1/auth/refresh?app=n`;
        let res: Response;
        try {
          res = await this.fetchFn(refreshUrl, {
            method: "POST",
            headers: {
              Cookie: `refresh-token=${this.refreshToken}`,
              Accept: "text/plain",
            },
          });
        } catch {
          throw new SanitizedAuthError(
            "Novelia token refresh failed (network error)",
            "NETWORK",
          );
        }

        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => {});
          this.refreshToken = null;
          this.refreshExp = null;
          await this.removeSessionFile();
        } else if (res.status === 200) {
          const body = (await res.text()).trim();
          if (!body) {
            throw new SanitizedAuthError(
              "Novelia token refresh returned an empty token",
              "BAD_RESPONSE",
            );
          }
          candidateToken = body;
          const rotated = extractRefreshTokenFromHeaders(res.headers);
          if (rotated) {
            candidateRefresh = rotated;
            this.refreshToken = rotated;
            this.refreshExp = decodeJwtPayload(rotated)?.exp ?? null;
            await this.persistSession();
          }
          refreshed = true;
        } else {
          await res.body?.cancel().catch(() => {});
          throw new SanitizedAuthError(
            `Novelia token refresh failed with status ${res.status}`,
            "REFRESH_FAILED",
          );
        }
      }

      if (!refreshed) {
        const loginUrl = `${this.authBaseUrl}/v1/auth/login`;
        let res: Response;
        try {
          res = await this.fetchFn(loginUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/plain",
            },
            body: JSON.stringify({
              app: "n",
              username: creds.username,
              password: creds.password.reveal(),
            }),
          });
        } catch {
          throw new SanitizedAuthError("Novelia login failed (network error)", "NETWORK");
        }

        if (res.status !== 200) {
          await res.body?.cancel().catch(() => {});
          throw new SanitizedAuthError(
            `Novelia login failed with status ${res.status}`,
            "LOGIN_FAILED",
          );
        }

        const body = (await res.text()).trim();
        if (!body) {
          throw new SanitizedAuthError(
            "Novelia login returned an empty token",
            "BAD_RESPONSE",
          );
        }
        candidateToken = body;

        const newRefresh = extractRefreshTokenFromHeaders(res.headers);
        if (newRefresh) {
          candidateRefresh = newRefresh;
          this.refreshToken = newRefresh;
          this.refreshExp = decodeJwtPayload(newRefresh)?.exp ?? null;
          await this.persistSession();
        } else {
          this.refreshToken = null;
          this.refreshExp = null;
          await this.removeSessionFile();
        }
      }

      if (!candidateToken) {
        throw new SanitizedAuthError(
          "Novelia authentication produced no token",
          "BAD_RESPONSE",
        );
      }

      this.setAccessToken(candidateToken);
      this.lastErrorCode = null;
      this.lastErrorMessage = null;
      return { token: this.accessToken as string, generation: this.tokenGeneration };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = this.sanitizeErrorMessage(rawMessage, [
        candidateToken,
        candidateRefresh,
      ]);
      const code = error instanceof SanitizedAuthError
        ? error.code
        : (this.lastErrorCode ?? "AUTH_FAILED");
      this.lastErrorCode = code;
      this.lastErrorMessage = safeMessage;
      if (error instanceof SanitizedAuthError && error.message === safeMessage) {
        throw error;
      }
      throw new SanitizedAuthError(safeMessage, code);
    }
  }

  async getAccessToken(options?: {
    forceRefresh?: boolean;
    failedGeneration?: number;
  }): Promise<AccessTokenResult> {
    const forceRefresh = options?.forceRefresh === true;
    const failedGeneration = options?.failedGeneration;

    if (forceRefresh && failedGeneration !== undefined) {
      if (
        this.accessToken !== null &&
        failedGeneration !== this.tokenGeneration
      ) {
        return { token: this.accessToken, generation: this.tokenGeneration };
      }
    }

    const nowSec = Date.now() / 1000;
    const isExpiring = this.accessToken !== null &&
      this.accessExp !== null &&
      nowSec >= this.accessExp - 120;
    const needsAuth = forceRefresh || this.accessToken === null || isExpiring;

    if (!needsAuth && this.accessToken !== null) {
      return { token: this.accessToken, generation: this.tokenGeneration };
    }

    if (this.authInFlight) {
      return this.authInFlight;
    }

    const inFlight = this.performAuth();
    let tracked: Promise<AccessTokenResult>;
    tracked = inFlight.finally(() => {
      if (this.authInFlight === tracked) {
        this.authInFlight = null;
      }
    });
    this.authInFlight = tracked;
    return tracked;
  }

  async warmup(): Promise<boolean> {
    const creds = await this.ensureCredentials();
    if (!creds) return false;
    const nowSec = Date.now() / 1000;
    if (
      this.accessToken !== null &&
      (this.accessExp === null || nowSec < this.accessExp - 120)
    ) {
      return true;
    }
    try {
      await this.getAccessToken();
      return true;
    } catch {
      return false;
    }
  }

  async testAndReload(): Promise<AuthStatusDto> {
    const previousUsername = this.credentials?.username ?? null;
    const previousPassword = this.credentials?.password.reveal() ?? null;

    const reloaded = await parseEnvFileCredentials(this.envFilePath);
    this.credentialsLoaded = true;
    this.credentials = reloaded;
    this.envKeysDetected = reloaded?.keysDetected ?? [];

    if (!reloaded) {
      this.accessToken = null;
      this.accessExp = null;
      this.refreshToken = null;
      this.refreshExp = null;
      this.lastErrorCode = "UNCONFIGURED";
      this.lastErrorMessage = "Novelia credentials are not configured";
      await this.removeSessionFile();
      return this.getStatus();
    }

    const credentialsChanged = previousUsername !== reloaded.username ||
      previousPassword !== reloaded.password.reveal();

    if (credentialsChanged) {
      if (previousUsername !== null) {
        this.tokenGeneration += 1;
      }
      this.accessToken = null;
      this.accessExp = null;
      this.refreshToken = null;
      this.refreshExp = null;
      await this.removeSessionFile();
    }

    try {
      await this.getAccessToken({ forceRefresh: true });
    } catch {
      if (!this.lastErrorCode) {
        this.lastErrorCode = "AUTH_FAILED";
        this.lastErrorMessage = "Novelia authentication failed";
      }
      this.lastErrorMessage = this.sanitizeErrorMessage(
        this.lastErrorMessage ?? "Novelia authentication failed",
      );
    }

    return this.getStatus();
  }

  async getStatus(): Promise<AuthStatusDto> {
    if (!this.credentialsLoaded) {
      await this.ensureCredentials();
    }

    if (this.authInFlight) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          this.authInFlight.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5000);
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    const restoreNowSec = Date.now() / 1000;
    const tokenMissingOrExpired = this.accessToken === null ||
      (this.accessExp !== null && restoreNowSec >= this.accessExp);
    if (
      this.credentials !== null &&
      tokenMissingOrExpired &&
      this.lastErrorCode === null &&
      this.refreshToken !== null &&
      (this.refreshExp === null || restoreNowSec < this.refreshExp - 300)
    ) {
      await this.getAccessToken().catch(() => {});
    }

    const configured = this.credentials !== null;
    const nowSec = Date.now() / 1000;
    const payload = this.accessToken ? decodeJwtPayload(this.accessToken) : null;
    const role = typeof payload?.role === "string" ? payload.role : null;
    const crat = typeof payload?.crat === "number" && Number.isFinite(payload.crat)
      ? payload.crat
      : null;
    const nsfwEligible = role === "admin" ||
      (crat !== null && nowSec - crat >= 30 * 86400);

    const tokenValid = this.accessToken !== null &&
      (this.accessExp === null || nowSec < this.accessExp);

    let state: AuthState;
    if (!configured) {
      state = "unconfigured";
    } else if (tokenValid) {
      state = "authenticated";
    } else if (this.lastErrorCode) {
      state = "error";
    } else {
      state = "expired";
    }

    const account = this.accessToken && this.credentials
      ? {
        usernameMasked: maskUsername(this.credentials.username),
        role: role ?? "user",
        nsfwEligible,
      }
      : null;

    const tokenExpiresAt = this.accessExp !== null && Number.isFinite(this.accessExp)
      ? new Date(this.accessExp * 1000).toISOString()
      : null;

    return {
      configured,
      envKeysDetected: [...this.envKeysDetected],
      state,
      account,
      tokenExpiresAt,
      lastErrorCode: this.lastErrorCode,
      lastErrorMessage: this.lastErrorMessage,
    };
  }
}
