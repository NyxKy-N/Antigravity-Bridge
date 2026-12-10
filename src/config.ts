import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig, AppSecrets } from "./types.js";

/**
 * Parses a simple .env file into process.env without overwriting existing variables.
 */
export function loadDotEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) {
    return;
  }
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

function generateReadablePassphrase(): string {
  const bytes = crypto.randomBytes(9);
  const hex = bytes.toString("hex").toUpperCase();
  // Format as 3 groups of 6 hex chars (e.g., A1B2C3-D4E5F6-7890AB) for easy copy-paste
  return `${hex.slice(0, 6)}-${hex.slice(6, 12)}-${hex.slice(12, 18)}`;
}

function generateSecretToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function loadOrCreateSecrets(dataDir: string, env: NodeJS.ProcessEnv): AppSecrets {
  const secretsPath = path.join(dataDir, "secrets.json");
  let persisted: Partial<AppSecrets> = {};

  if (fs.existsSync(secretsPath)) {
    try {
      const raw = fs.readFileSync(secretsPath, "utf8");
      persisted = JSON.parse(raw) as Partial<AppSecrets>;
    } catch {
      persisted = {};
    }
  }

  const secrets: AppSecrets = {
    adminPassphrase:
      env.ADMIN_PASSPHRASE?.trim() ||
      persisted.adminPassphrase ||
      generateReadablePassphrase(),
    bearerToken:
      env.MCP_BEARER_TOKEN?.trim() ||
      persisted.bearerToken ||
      generateSecretToken(32),
    staticOauthClientId:
      env.OAUTH_CLIENT_ID?.trim() ||
      persisted.staticOauthClientId ||
      `ag-client-${crypto.randomBytes(8).toString("hex")}`,
    staticOauthClientSecret:
      env.OAUTH_CLIENT_SECRET?.trim() ||
      persisted.staticOauthClientSecret ||
      generateSecretToken(24)
  };

  // Persist generated defaults if any were missing on disk
  if (
    !fs.existsSync(secretsPath) ||
    persisted.adminPassphrase !== secrets.adminPassphrase ||
    persisted.bearerToken !== secrets.bearerToken ||
    persisted.staticOauthClientId !== secrets.staticOauthClientId ||
    persisted.staticOauthClientSecret !== secrets.staticOauthClientSecret
  ) {
    atomicWriteJson(secretsPath, secrets);
  }

  return secrets;
}

export interface LoadConfigOptions {
  baseDir?: string;
  env?: NodeJS.ProcessEnv;
  loadEnvFile?: boolean;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const baseDir = options.baseDir ?? process.cwd();
  if (options.loadEnvFile !== false) {
    loadDotEnv(path.join(baseDir, ".env"));
  }
  const env = options.env ?? process.env;

  const dataDir = path.resolve(
    baseDir,
    env.DATA_DIR?.trim() ? env.DATA_DIR.trim() : ".data"
  );
  fs.mkdirSync(dataDir, { recursive: true });

  const portParsed = Number.parseInt(env.PORT?.trim() || "3847", 10);
  const port = Number.isFinite(portParsed) && portParsed >= 0 && portParsed <= 65535 ? portParsed : 3847;
  const host = env.HOST?.trim() || "127.0.0.1";
  const publicUrlRaw = env.PUBLIC_URL?.trim();
  const publicUrl = publicUrlRaw ? publicUrlRaw.replace(/\/+$/, "") : undefined;

  const allowedRoots = (env.ALLOWED_ROOTS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => path.resolve(item));

  const waitParsed = Number.parseInt(env.DEFAULT_WAIT_SECONDS?.trim() || "20", 10);
  const defaultWaitSeconds =
    Number.isFinite(waitParsed) && waitParsed >= 0 && waitParsed <= 45 ? waitParsed : 20;

  const secrets = loadOrCreateSecrets(dataDir, env);

  return {
    port,
    host,
    publicUrl,
    dataDir,
    allowedRoots,
    agyBinOverride: env.AGY_BIN?.trim() || undefined,
    antigravityIdeDirOverride: env.ANTIGRAVITY_IDE_DIR?.trim() || undefined,
    defaultWaitSeconds,
    secrets
  };
}
