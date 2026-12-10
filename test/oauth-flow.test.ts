import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgyRunner } from "../src/agy/agy-runner.js";
import { TaskManager } from "../src/agy/task-manager.js";
import { loadConfig } from "../src/config.js";
import { GitInspector } from "../src/ide/git-inspector.js";
import { AntigravityIdeLauncher } from "../src/ide/ide-launcher.js";
import { LocalWorkspaceTools } from "../src/local/workspace-tools.js";
import { createHttpApp } from "../src/mcp/http-entry.js";
import { AuditLogger } from "../src/security/audit-log.js";

function createTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-oauth-test-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag-work-test-"));

  const config = loadConfig({
    baseDir: dataDir,
    loadEnvFile: false,
    env: {
      PORT: "0",
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      ADMIN_PASSPHRASE: "TEST-PASS-1234",
      MCP_BEARER_TOKEN: "static-test-bearer-token"
    }
  });

  const runner: AgyRunner = {
    isAvailable: () => true,
    getBinaryPath: () => "agy.exe",
    listModels: async () => [
      { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)" }
    ],
    listConversations: async () => ({
      conversations: [],
      rawOutput: "No saved conversations found."
    }),
    spawnTask(opts) {
      setTimeout(() => {
        opts.onEvent({
          type: "init",
          conversationId: "conv-oauth-1",
          model: "gemini-4-neon-high",
          raw: {}
        });
        opts.onEvent({
          type: "result",
          conversationId: "conv-oauth-1",
          status: "SUCCESS",
          response: "Mocked agy result",
          durationSeconds: 0.1,
          numTurns: 1,
          raw: {}
        });
        opts.onExit(0, null);
      }, 10);
      return { pid: 9999, kill: async () => {} };
    }
  };

  const taskManager = new TaskManager(dataDir, runner, []);
  const ideLauncher = new AntigravityIdeLauncher([]);
  const gitInspector = new GitInspector([]);
  const localTools = new LocalWorkspaceTools([]);
  const auditLogger = new AuditLogger(dataDir);

  const { app } = createHttpApp({
    config,
    runner,
    taskManager,
    ideLauncher,
    gitInspector,
    localTools,
    auditLogger
  });

  return { app, dataDir, workDir, config };
}

async function listenEphemeral(app: ReturnType<typeof createHttpApp>["app"]): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe("OAuth 2.1 + Streamable HTTP MCP flow", () => {
  const cleanupDirs: string[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const d of cleanupDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("enforces auth on /mcp, completes DCR + PKCE OAuth 2.1 flow, and executes MCP calls", async () => {
    const ctx = createTestServer();
    cleanupDirs.push(ctx.dataDir, ctx.workDir);
    const { server, baseUrl } = await listenEphemeral(ctx.app);
    servers.push(server);

    // 1. Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    expect(unauthRes.status).toBe(401);
    const wwwAuth = unauthRes.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("resource_metadata=");
    expect(wwwAuth).toContain("/.well-known/oauth-protected-resource");

    // 2. Discovery metadata
    const prMeta = (await (
      await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)
    ).json()) as { resource: string; authorization_servers: string[] };
    expect(prMeta.resource).toBe(`${baseUrl}/mcp`);
    expect(prMeta.authorization_servers).toEqual([baseUrl]);

    const asMeta = (await (
      await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
    ).json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
    };
    expect(asMeta.code_challenge_methods_supported).toContain("S256");

    // 3. Dynamic Client Registration
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/test-app";
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Google Gemini Test",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none"
      })
    });
    expect(regRes.status).toBe(201);
    const regJson = (await regRes.json()) as { client_id: string };
    expect(regJson.client_id).toMatch(/^dcr_/);

    // 4. GET /oauth/authorize renders HTML consent form with CSRF nonce
    const codeVerifier = crypto.randomBytes(32).toString("base64url");
    const codeChallenge = crypto
      .createHash("sha256")
      .update(codeVerifier)
      .digest("base64url");

    const authUrl = new URL(asMeta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", regJson.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "xyz-state");

    const formRes = await fetch(authUrl);
    expect(formRes.status).toBe(200);
    const csp = formRes.headers.get("content-security-policy") ?? "";
    expect(csp).not.toContain("form-action 'self'");
    const formHtml = await formRes.text();
    expect(formHtml.indexOf('value="approve"')).toBeLessThan(formHtml.indexOf('value="deny"'));
    const nonceMatch = formHtml.match(/name="nonce"\s+value="([^"]+)"/);
    expect(nonceMatch).toBeTruthy();
    const nonce1 = nonceMatch![1];

    // 5. Wrong passphrase is rejected with 403 and gives a retry nonce
    const badConsent = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        nonce: nonce1,
        passphrase: "WRONG-PASSWORD",
        decision: "approve"
      })
    });
    expect(badConsent.status).toBe(403);
    const retryHtml = await badConsent.text();
    const nonce2Match = retryHtml.match(/name="nonce"\s+value="([^"]+)"/);
    expect(nonce2Match).toBeTruthy();

    // 6. Valid passphrase issues authorization code redirect
    const goodConsent = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        nonce: nonce2Match![1],
        passphrase: "TEST-PASS-1234",
        decision: "approve"
      })
    });
    expect(goodConsent.status).toBe(302);
    const location = goodConsent.headers.get("location")!;
    const redirectBack = new URL(location);
    expect(redirectBack.searchParams.get("state")).toBe("xyz-state");
    const authCode = redirectBack.searchParams.get("code")!;
    expect(authCode).toBeTruthy();

    // 7. Wrong PKCE code_verifier fails
    const badTokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        code_verifier: "wrong-verifier"
      })
    });
    expect(badTokenRes.status).toBe(400);

    // 8. Re-authorize and exchange with valid PKCE code_verifier
    const formRes2 = await fetch(authUrl);
    const nonce3 = (await formRes2.text()).match(/name="nonce"\s+value="([^"]+)"/)![1];
    const goodConsent2 = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        nonce: nonce3,
        passphrase: "TEST-PASS-1234",
        decision: "approve"
      })
    });
    const authCode2 = new URL(goodConsent2.headers.get("location")!).searchParams.get("code")!;

    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode2,
        client_id: regJson.client_id,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier
      })
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
      expires_in: number;
    };
    expect(tokenJson.token_type).toBe("Bearer");
    expect(tokenJson.expires_in).toBe(10 * 365 * 24 * 60 * 60);
    expect(tokenJson.access_token).toMatch(/^ag_at_/);
    expect(tokenJson.refresh_token).toMatch(/^ag_rt_/);

    // 9. Permanent refresh token works repeatedly without invalidating prior refreshes
    const refreshRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: regJson.client_id
      })
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string; expires_in: number };
    expect(refreshed.access_token).toMatch(/^ag_at_/);
    expect(refreshed.expires_in).toBe(10 * 365 * 24 * 60 * 60);

    const retryRefreshRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: regJson.client_id
      })
    });
    expect(retryRefreshRes.status).toBe(200);

    const thirdRefreshRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokenJson.refresh_token,
        client_id: regJson.client_id
      })
    });
    expect(thirdRefreshRes.status).toBe(200);

    // 10. Authenticated MCP tools/list + tools/call using OAuth token (including Accept: application/json only)
    const jsonOnlyListRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${refreshed.access_token}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/list",
        params: {}
      })
    });
    expect(jsonOnlyListRes.status).toBe(200);
    const jsonOnlyListBody = await jsonOnlyListRes.text();
    expect(jsonOnlyListBody).toContain("run_coding_task");

    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${refreshed.access_token}`
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {}
      })
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("content-type") ?? "").toContain("application/json");
    const listBody = await listRes.text();
    expect(listBody).toContain("run_coding_task");
    expect(listBody).toContain("open_in_antigravity_ide");

    // 11. Authenticated DELETE /mcp cleanly closes stateless session with 204
    const deleteRes = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${refreshed.access_token}`
      }
    });
    expect(deleteRes.status).toBe(204);

    // 12. Authenticated MCP tools/call using static Bearer token
    const callRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer static-test-bearer-token"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "run_coding_task",
          arguments: {
            prompt: "Write hello",
            working_dir: ctx.workDir,
            wait_seconds: 5
          }
        }
      })
    });
    expect(callRes.status).toBe(200);
    const callText = await callRes.text();
    expect(callText).toContain("conv-oauth-1");
    expect(callText).toContain("Mocked agy result");

    // 13. Persistent http.log records requests without sensitive token leakage
    const httpLogPath = path.join(ctx.dataDir, "http.log");
    expect(fs.existsSync(httpLogPath)).toBe(true);
    const httpLogContent = fs.readFileSync(httpLogPath, "utf8");
    expect(httpLogContent).toContain('"/mcp"');
    expect(httpLogContent).not.toContain("static-test-bearer-token");
    expect(httpLogContent).not.toContain(refreshed.access_token);
  });
});
