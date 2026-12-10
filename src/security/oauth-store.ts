import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createLogger } from "../logger.js";
import type {
  OAuthAccessTokenRecord,
  OAuthClientRecord,
  OAuthRefreshTokenRecord
} from "../types.js";

const log = createLogger("oauth-store");

export const ACCESS_TOKEN_TTL_SECONDS = 10 * 365 * 24 * 60 * 60; // 10 years (safe signed 32-bit int)
export const REFRESH_TOKEN_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;
const REFRESH_TOKEN_GRACE_SECONDS = 120; // Grace window for non-permanent refresh tokens
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CSRF_NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface PersistedOAuthData {
  clients: OAuthClientRecord[];
  accessTokens: OAuthAccessTokenRecord[];
  refreshTokens: OAuthRefreshTokenRecord[];
}

export interface PendingAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  scopes: string[];
  resource?: string;
  expiresAtMs: number;
}

export interface PendingCsrfSession {
  nonce: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state?: string;
  scopes: string[];
  resource?: string;
  expiresAtMs: number;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

/**
 * Constant-time comparison by hashing both inputs to fixed 32-byte SHA-256 digests.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.hash) {
      return false;
    }
    if (parsed.protocol === "https:") {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]"
      );
    }
    return false;
  } catch {
    return false;
  }
}

export class OAuthStore {
  private readonly storePath: string;
  private readonly clients = new Map<string, OAuthClientRecord>();
  private readonly accessTokens = new Map<string, OAuthAccessTokenRecord>();
  private readonly refreshTokens = new Map<string, OAuthRefreshTokenRecord>();
  private readonly authCodes = new Map<string, PendingAuthCode>();
  private readonly csrfSessions = new Map<string, PendingCsrfSession>();

  constructor(
    dataDir: string,
    private readonly staticClientId: string,
    private readonly staticClientSecret: string
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.storePath = path.join(dataDir, "oauth-store.json");
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.storePath)) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedOAuthData>;
      const nowSec = Math.floor(Date.now() / 1000);

      if (Array.isArray(parsed.clients)) {
        for (const c of parsed.clients) {
          if (c && typeof c.clientId === "string") {
            this.clients.set(c.clientId, c);
          }
        }
      }
      let upgraded = false;
      if (Array.isArray(parsed.accessTokens)) {
        for (const t of parsed.accessTokens) {
          if (t && typeof t.tokenHash === "string" && (t.neverExpires || t.expiresAt > nowSec)) {
            if (!t.neverExpires) {
              t.neverExpires = true;
              t.expiresAt = Math.max(t.expiresAt, nowSec + ACCESS_TOKEN_TTL_SECONDS);
              upgraded = true;
            }
            this.accessTokens.set(t.tokenHash, t);
          }
        }
      }
      if (Array.isArray(parsed.refreshTokens)) {
        for (const t of parsed.refreshTokens) {
          const graceExpired =
            !t.neverExpires &&
            t.consumedAt !== undefined &&
            nowSec - t.consumedAt > REFRESH_TOKEN_GRACE_SECONDS;
          if (t && typeof t.tokenHash === "string" && (t.neverExpires || t.expiresAt > nowSec) && !graceExpired) {
            if (!t.neverExpires) {
              t.neverExpires = true;
              t.expiresAt = Math.max(t.expiresAt, nowSec + REFRESH_TOKEN_TTL_SECONDS);
              upgraded = true;
            }
            this.refreshTokens.set(t.tokenHash, t);
          }
        }
      }
      if (upgraded) {
        this.persist();
      }
    } catch (err) {
      log.warn("Failed to load oauth-store.json", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  private persist(): void {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [k, v] of this.accessTokens.entries()) {
      if (!v.neverExpires && v.expiresAt <= nowSec) {
        this.accessTokens.delete(k);
      }
    }
    for (const [k, v] of this.refreshTokens.entries()) {
      const graceExpired =
        !v.neverExpires &&
        v.consumedAt !== undefined &&
        nowSec - v.consumedAt > REFRESH_TOKEN_GRACE_SECONDS;
      if (!v.neverExpires && (v.expiresAt <= nowSec || graceExpired)) {
        this.refreshTokens.delete(k);
      }
    }

    const payload: PersistedOAuthData = {
      clients: Array.from(this.clients.values()),
      accessTokens: Array.from(this.accessTokens.values()),
      refreshTokens: Array.from(this.refreshTokens.values())
    };
    const tmpPath = `${this.storePath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: "utf8",
      mode: 0o600
    });
    fs.renameSync(tmpPath, this.storePath);
  }

  registerClient(input: {
    clientName?: string;
    redirectUris: string[];
    grantTypes?: string[];
    responseTypes?: string[];
    tokenEndpointAuthMethod?: string;
  }): { client: OAuthClientRecord; clientSecret?: string } {
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
      throw new Error("redirect_uris must be a non-empty array.");
    }
    for (const uri of input.redirectUris) {
      if (!isValidRedirectUri(uri)) {
        throw new Error(
          `Invalid redirect_uri: "${uri}". Must be https:// or loopback http://.`
        );
      }
    }

    const authMethod =
      input.tokenEndpointAuthMethod === "client_secret_post" ||
      input.tokenEndpointAuthMethod === "client_secret_basic" ||
      input.tokenEndpointAuthMethod === "none"
        ? input.tokenEndpointAuthMethod
        : "none";

    const clientId = `dcr_${crypto.randomBytes(12).toString("hex")}`;
    const clientSecret =
      authMethod === "none" ? undefined : crypto.randomBytes(24).toString("hex");

    const client: OAuthClientRecord = {
      clientId,
      clientSecretHash: clientSecret ? sha256Hex(clientSecret) : undefined,
      clientName: input.clientName,
      redirectUris: input.redirectUris,
      grantTypes:
        input.grantTypes && input.grantTypes.length > 0
          ? input.grantTypes
          : ["authorization_code", "refresh_token"],
      responseTypes:
        input.responseTypes && input.responseTypes.length > 0
          ? input.responseTypes
          : ["code"],
      tokenEndpointAuthMethod: authMethod,
      createdAt: Math.floor(Date.now() / 1000)
    };

    this.clients.set(clientId, client);
    this.persist();
    return { client, clientSecret };
  }

  getClient(clientId: string): OAuthClientRecord | undefined {
    const dynamic = this.clients.get(clientId);
    if (dynamic) {
      return dynamic;
    }
    if (timingSafeEqualStr(clientId, this.staticClientId)) {
      return {
        clientId: this.staticClientId,
        clientSecretHash: sha256Hex(this.staticClientSecret),
        clientName: "Configured Static Client",
        redirectUris: [],
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        tokenEndpointAuthMethod: "client_secret_post",
        createdAt: 0,
        isStatic: true
      };
    }
    return undefined;
  }

  isRedirectAllowedForClient(client: OAuthClientRecord, redirectUri: string): boolean {
    if (!isValidRedirectUri(redirectUri)) {
      return false;
    }
    if (client.isStatic) {
      return true;
    }
    return client.redirectUris.includes(redirectUri);
  }

  verifyClientCredentials(client: OAuthClientRecord, clientSecret?: string): boolean {
    if (!client.clientSecretHash) {
      return true;
    }
    if (!clientSecret) {
      return false;
    }
    return timingSafeEqualStr(sha256Hex(clientSecret), client.clientSecretHash);
  }

  createCsrfSession(
    data: Omit<PendingCsrfSession, "nonce" | "expiresAtMs">
  ): PendingCsrfSession {
    this.purgeExpiredMemory();
    const nonce = crypto.randomBytes(24).toString("hex");
    const session: PendingCsrfSession = {
      ...data,
      nonce,
      expiresAtMs: Date.now() + CSRF_NONCE_TTL_MS
    };
    this.csrfSessions.set(nonce, session);
    return session;
  }

  consumeCsrfSession(nonce: string): PendingCsrfSession | undefined {
    this.purgeExpiredMemory();
    const session = this.csrfSessions.get(nonce);
    if (!session) {
      return undefined;
    }
    this.csrfSessions.delete(nonce);
    if (session.expiresAtMs <= Date.now()) {
      return undefined;
    }
    return session;
  }

  issueAuthorizationCode(
    data: Omit<PendingAuthCode, "code" | "expiresAtMs">
  ): string {
    this.purgeExpiredMemory();
    const code = crypto.randomBytes(24).toString("base64url");
    this.authCodes.set(code, {
      ...data,
      code,
      expiresAtMs: Date.now() + AUTH_CODE_TTL_MS
    });
    return code;
  }

  consumeAuthorizationCode(code: string): PendingAuthCode | undefined {
    this.purgeExpiredMemory();
    const entry = this.authCodes.get(code);
    if (!entry) {
      return undefined;
    }
    this.authCodes.delete(code);
    if (entry.expiresAtMs <= Date.now()) {
      return undefined;
    }
    return entry;
  }

  issueTokenPair(params: {
    clientId: string;
    scopes: string[];
    resource?: string;
  }): {
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    expiresAt: number;
  } {
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = `ag_at_${crypto.randomBytes(32).toString("base64url")}`;
    const refreshToken = `ag_rt_${crypto.randomBytes(32).toString("base64url")}`;
    const accessExpiresAt = nowSec + ACCESS_TOKEN_TTL_SECONDS;
    const refreshExpiresAt = nowSec + REFRESH_TOKEN_TTL_SECONDS;

    this.accessTokens.set(sha256Hex(accessToken), {
      tokenHash: sha256Hex(accessToken),
      clientId: params.clientId,
      scopes: params.scopes,
      resource: params.resource,
      expiresAt: accessExpiresAt,
      createdAt: nowSec,
      neverExpires: true
    });

    this.refreshTokens.set(sha256Hex(refreshToken), {
      tokenHash: sha256Hex(refreshToken),
      clientId: params.clientId,
      scopes: params.scopes,
      resource: params.resource,
      expiresAt: refreshExpiresAt,
      createdAt: nowSec,
      neverExpires: true
    });

    this.persist();
    return {
      accessToken,
      refreshToken,
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      expiresAt: accessExpiresAt
    };
  }

  verifyAccessToken(token: string): OAuthAccessTokenRecord | undefined {
    const hash = sha256Hex(token);
    const record = this.accessTokens.get(hash);
    if (!record) {
      return undefined;
    }
    if (record.neverExpires) {
      return record;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (record.expiresAt <= nowSec) {
      this.accessTokens.delete(hash);
      this.persist();
      return undefined;
    }
    return record;
  }

  consumeRefreshToken(
    refreshToken: string,
    clientId: string
  ): OAuthRefreshTokenRecord | undefined {
    const hash = sha256Hex(refreshToken);
    const record = this.refreshTokens.get(hash);
    if (!record) {
      return undefined;
    }
    if (record.clientId !== clientId) {
      return undefined;
    }
    if (record.neverExpires) {
      return record;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (record.expiresAt <= nowSec) {
      return undefined;
    }
    if (record.consumedAt !== undefined) {
      if (nowSec - record.consumedAt > REFRESH_TOKEN_GRACE_SECONDS) {
        this.refreshTokens.delete(hash);
        this.persist();
        return undefined;
      }
      return record;
    }
    record.consumedAt = nowSec;
    this.persist();
    return record;
  }

  revokeToken(token: string): void {
    const hash = sha256Hex(token);
    const changed =
      this.accessTokens.delete(hash) || this.refreshTokens.delete(hash);
    if (changed) {
      this.persist();
    }
  }

  getSummary(): {
    clients: Array<{
      clientId: string;
      clientName?: string;
      createdAt: number;
      redirectOriginCount: number;
    }>;
    accessTokens: Array<{
      tokenId: string;
      clientId: string;
      scopes: string[];
      resource?: string;
      createdAt: number;
      expiresAt: number;
      neverExpires: boolean;
      expired: boolean;
    }>;
    refreshTokens: Array<{
      tokenId: string;
      clientId: string;
      scopes: string[];
      resource?: string;
      createdAt: number;
      expiresAt: number;
      consumedAt?: number;
      neverExpires: boolean;
      expired: boolean;
    }>;
  } {
    const nowSec = Math.floor(Date.now() / 1000);
    return {
      clients: Array.from(this.clients.values()).map((c) => ({
        clientId: c.clientId,
        clientName: c.clientName,
        createdAt: c.createdAt,
        redirectOriginCount: c.redirectUris.length
      })),
      accessTokens: Array.from(this.accessTokens.values()).map((t) => ({
        tokenId: t.tokenHash.slice(0, 12),
        clientId: t.clientId,
        scopes: t.scopes,
        resource: t.resource,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        neverExpires: Boolean(t.neverExpires),
        expired: !t.neverExpires && t.expiresAt <= nowSec
      })),
      refreshTokens: Array.from(this.refreshTokens.values()).map((t) => ({
        tokenId: t.tokenHash.slice(0, 12),
        clientId: t.clientId,
        scopes: t.scopes,
        resource: t.resource,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        consumedAt: t.consumedAt,
        neverExpires: Boolean(t.neverExpires),
        expired: !t.neverExpires && t.expiresAt <= nowSec
      }))
    };
  }

  revokeAllTokens(): number {
    const count = this.accessTokens.size + this.refreshTokens.size;
    if (count > 0) {
      this.accessTokens.clear();
      this.refreshTokens.clear();
      this.persist();
    }
    return count;
  }

  revokeByTokenId(tokenId: string): boolean {
    const prefix = typeof tokenId === "string" ? tokenId.trim().toLowerCase() : "";
    if (prefix.length < 8) {
      return false;
    }
    let deleted = false;
    for (const key of this.accessTokens.keys()) {
      if (key.toLowerCase().startsWith(prefix)) {
        this.accessTokens.delete(key);
        deleted = true;
      }
    }
    for (const key of this.refreshTokens.keys()) {
      if (key.toLowerCase().startsWith(prefix)) {
        this.refreshTokens.delete(key);
        deleted = true;
      }
    }
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  private purgeExpiredMemory(): void {
    const now = Date.now();
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expiresAtMs <= now) {
        this.authCodes.delete(k);
      }
    }
    for (const [k, v] of this.csrfSessions.entries()) {
      if (v.expiresAtMs <= now) {
        this.csrfSessions.delete(k);
      }
    }
  }
}
