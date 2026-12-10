import { Router, type Request, type Response } from "express";
import { createLogger } from "../logger.js";
import type { AppConfig } from "../types.js";
import {
  OAuthStore,
  sha256Base64Url,
  timingSafeEqualStr
} from "./oauth-store.js";

const log = createLogger("oauth-router");

export function getBaseUrl(req: Request, config: AppConfig): string {
  if (config.publicUrl) {
    return config.publicUrl;
  }
  const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto = forwardedProto === "https" || forwardedProto === "http"
    ? forwardedProto
    : req.protocol || "http";
  const host = req.header("x-forwarded-host")?.split(",")[0]?.trim() || req.get("host") || `127.0.0.1:${config.port}`;
  return `${proto}://${host}`.replace(/\/+$/, "");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderAuthorizeHtml(params: {
  nonce: string;
  clientName: string;
  clientId: string;
  redirectOrigin: string;
  scopes: string[];
  errorMessage?: string;
}): string {
  const errBanner = params.errorMessage
    ? `<div class="error">${escapeHtml(params.errorMessage)}</div>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Antigravity Bridge MCP</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0d1117;
      color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 24px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 16px; color: #8b949e; font-size: 14px; line-height: 1.5; }
    .meta {
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 12px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .meta div { margin-bottom: 6px; word-break: break-all; }
    .meta div:last-child { margin-bottom: 0; }
    .label { color: #8b949e; }
    .error {
      background: rgba(248, 81, 73, 0.15);
      border: 1px solid #f85149;
      color: #ffa198;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    label.field { display: block; font-size: 13px; margin-bottom: 6px; color: #c9d1d9; }
    input[type="password"] {
      width: 100%;
      box-sizing: border-box;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 14px;
      margin-bottom: 16px;
    }
    .actions { display: flex; flex-direction: row-reverse; gap: 10px; }
    button {
      flex: 1;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid transparent;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .approve { background: #238636; color: #ffffff; }
    .approve:hover { background: #2ea043; }
    .deny { background: #21262d; border-color: #30363d; color: #c9d1d9; }
    .deny:hover { background: #30363d; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Authorize Antigravity Bridge</h1>
    <p>An external AI client is requesting permission to run coding tasks via your local Antigravity engine and IDE.</p>
    ${errBanner}
    <div class="meta">
      <div><span class="label">Client:</span> ${escapeHtml(params.clientName)}</div>
      <div><span class="label">Client ID:</span> ${escapeHtml(params.clientId)}</div>
      <div><span class="label">Redirect Target:</span> ${escapeHtml(params.redirectOrigin)}</div>
      <div><span class="label">Scopes:</span> ${escapeHtml(params.scopes.join(" "))}</div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="nonce" value="${escapeHtml(params.nonce)}" />
      <label class="field" for="passphrase">Local Admin Passphrase (shown in terminal / .data/secrets.json)</label>
      <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" placeholder="XXXXXX-XXXXXX-XXXXXX" />
      <div class="actions">
        <button class="approve" type="submit" name="decision" value="approve">Approve</button>
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

function parseBasicAuth(headerValue?: string): { clientId: string; clientSecret: string } | undefined {
  if (!headerValue || !headerValue.toLowerCase().startsWith("basic ")) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(headerValue.slice(6).trim(), "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx < 0) {
      return undefined;
    }
    return {
      clientId: decodeURIComponent(decoded.slice(0, colonIdx)),
      clientSecret: decodeURIComponent(decoded.slice(colonIdx + 1))
    };
  } catch {
    return undefined;
  }
}

export function createOAuthRouter(config: AppConfig, store: OAuthStore): Router {
  const router = Router();

  const handleProtectedResourceMetadata = (req: Request, res: Response): void => {
    const baseUrl = getBaseUrl(req, config);
    res.json({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp:tools"]
    });
  };

  router.get("/.well-known/oauth-protected-resource", handleProtectedResourceMetadata);
  router.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResourceMetadata);

  const handleAuthServerMetadata = (req: Request, res: Response): void => {
    const baseUrl = getBaseUrl(req, config);
    res.json({
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      revocation_endpoint: `${baseUrl}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: [
        "none",
        "client_secret_post",
        "client_secret_basic"
      ],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools"]
    });
  };

  router.get("/.well-known/oauth-authorization-server", handleAuthServerMetadata);
  router.get("/.well-known/openid-configuration", handleAuthServerMetadata);

  // RFC 7591 Dynamic Client Registration
  router.post("/oauth/register", (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const redirectUris = Array.isArray(body.redirect_uris)
        ? body.redirect_uris.filter((v): v is string => typeof v === "string")
        : [];
      const grantTypes = Array.isArray(body.grant_types)
        ? body.grant_types.filter((v): v is string => typeof v === "string")
        : undefined;
      const responseTypes = Array.isArray(body.response_types)
        ? body.response_types.filter((v): v is string => typeof v === "string")
        : undefined;

      const { client, clientSecret } = store.registerClient({
        clientName: typeof body.client_name === "string" ? body.client_name : undefined,
        redirectUris,
        grantTypes,
        responseTypes,
        tokenEndpointAuthMethod:
          typeof body.token_endpoint_auth_method === "string"
            ? body.token_endpoint_auth_method
            : undefined
      });

      log.info("Registered dynamic OAuth client", {
        clientId: client.clientId,
        clientName: client.clientName
      });

      res.status(201).json({
        client_id: client.clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        client_id_issued_at: client.createdAt,
        client_secret_expires_at: 0,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        grant_types: client.grantTypes,
        response_types: client.responseTypes,
        token_endpoint_auth_method: client.tokenEndpointAuthMethod
      });
    } catch (err) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: err instanceof Error ? err.message : String(err)
      });
    }
  });

  // OAuth 2.1 Authorization Endpoint (Consent Form)
  router.get("/oauth/authorize", (req: Request, res: Response): void => {
    const responseType = typeof req.query.response_type === "string" ? req.query.response_type : "";
    const clientId = typeof req.query.client_id === "string" ? req.query.client_id : "";
    const redirectUri = typeof req.query.redirect_uri === "string" ? req.query.redirect_uri : "";
    const codeChallenge = typeof req.query.code_challenge === "string" ? req.query.code_challenge : "";
    const codeChallengeMethod =
      typeof req.query.code_challenge_method === "string" ? req.query.code_challenge_method : "";
    const state = typeof req.query.state === "string" ? req.query.state : undefined;
    const scopeStr = typeof req.query.scope === "string" ? req.query.scope : "mcp:tools";
    const resource = typeof req.query.resource === "string" ? req.query.resource : undefined;

    if (!clientId || !redirectUri) {
      res.status(400).send("Missing client_id or redirect_uri.");
      return;
    }

    const client = store.getClient(clientId);
    if (!client) {
      res.status(400).send("Unknown client_id.");
      return;
    }
    if (!store.isRedirectAllowedForClient(client, redirectUri)) {
      res.status(400).send("Invalid or unregistered redirect_uri.");
      return;
    }

    const redirectBackWithError = (error: string, desc: string): void => {
      const target = new URL(redirectUri);
      target.searchParams.set("error", error);
      target.searchParams.set("error_description", desc);
      if (state) {
        target.searchParams.set("state", state);
      }
      res.redirect(302, target.toString());
    };

    if (responseType !== "code") {
      redirectBackWithError("unsupported_response_type", "Only response_type=code is supported.");
      return;
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      redirectBackWithError(
        "invalid_request",
        "PKCE with code_challenge_method=S256 is required."
      );
      return;
    }

    const scopes = scopeStr.split(/\s+/).filter(Boolean);
    const csrf = store.createCsrfSession({
      clientId: client.clientId,
      redirectUri,
      codeChallenge,
      codeChallengeMethod: "S256",
      state,
      scopes: scopes.length > 0 ? scopes : ["mcp:tools"],
      resource
    });

    log.info("Rendering OAuth consent page", {
      clientId: client.clientId,
      redirectOrigin: new URL(redirectUri).origin
    });

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
    res.status(200).send(
      renderAuthorizeHtml({
        nonce: csrf.nonce,
        clientName: client.clientName || client.clientId,
        clientId: client.clientId,
        redirectOrigin: new URL(redirectUri).origin,
        scopes: csrf.scopes
      })
    );
  });

  router.post("/oauth/authorize", (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const nonce = typeof body.nonce === "string" ? body.nonce : "";
    const decision = typeof body.decision === "string" ? body.decision : "deny";
    const passphrase = typeof body.passphrase === "string" ? body.passphrase.trim() : "";

    const session = store.consumeCsrfSession(nonce);
    if (!session) {
      log.warn("OAuth consent session expired or invalid", { hasNonce: Boolean(nonce) });
      res.status(400).send("Authorization session expired or invalid. Please restart sign-in.");
      return;
    }

    const target = new URL(session.redirectUri);
    if (decision !== "approve") {
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "User denied the authorization request.");
      if (session.state) {
        target.searchParams.set("state", session.state);
      }
      res.redirect(302, target.toString());
      return;
    }

    if (!passphrase || !timingSafeEqualStr(passphrase, config.secrets.adminPassphrase)) {
      log.warn("Rejected OAuth authorization due to invalid admin passphrase", {
        clientId: session.clientId
      });
      const retrySession = store.createCsrfSession({
        clientId: session.clientId,
        redirectUri: session.redirectUri,
        codeChallenge: session.codeChallenge,
        codeChallengeMethod: session.codeChallengeMethod,
        state: session.state,
        scopes: session.scopes,
        resource: session.resource
      });
      const client = store.getClient(session.clientId);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
      res.status(403).send(
        renderAuthorizeHtml({
          nonce: retrySession.nonce,
          clientName: client?.clientName || session.clientId,
          clientId: session.clientId,
          redirectOrigin: new URL(session.redirectUri).origin,
          scopes: session.scopes,
          errorMessage: "Invalid Admin Passphrase. Check the terminal output or .data/secrets.json and try again."
        })
      );
      return;
    }

    const code = store.issueAuthorizationCode({
      clientId: session.clientId,
      redirectUri: session.redirectUri,
      codeChallenge: session.codeChallenge,
      codeChallengeMethod: "S256",
      scopes: session.scopes,
      resource: session.resource
    });

    log.info("Issued OAuth authorization code", { clientId: session.clientId });
    target.searchParams.set("code", code);
    if (session.state) {
      target.searchParams.set("state", session.state);
    }
    res.redirect(302, target.toString());
  });

  // OAuth 2.1 Token Endpoint
  router.post("/oauth/token", (req: Request, res: Response): void => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    const body = (req.body ?? {}) as Record<string, unknown>;
    const basic = parseBasicAuth(req.header("authorization"));

    const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
    const clientId =
      (typeof body.client_id === "string" ? body.client_id : undefined) ??
      basic?.clientId ??
      "";
    const clientSecret =
      (typeof body.client_secret === "string" ? body.client_secret : undefined) ??
      basic?.clientSecret;

    const client = clientId ? store.getClient(clientId) : undefined;
    log.info("Handling OAuth token request", { grantType, clientId: clientId || "(missing)" });
    if (!client) {
      log.warn("Rejected OAuth token request: unknown client_id", {
        grantType,
        clientId: clientId || "(missing)"
      });
      res.status(401).json({
        error: "invalid_client",
        error_description: "Unknown client_id."
      });
      return;
    }

    if (!store.verifyClientCredentials(client, clientSecret)) {
      log.warn("Rejected OAuth token request: invalid client_secret", {
        grantType,
        clientId: client.clientId
      });
      res.status(401).json({
        error: "invalid_client",
        error_description: "Invalid client_secret."
      });
      return;
    }

    if (grantType === "authorization_code") {
      const code = typeof body.code === "string" ? body.code : "";
      const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
      const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";

      const pending = code ? store.consumeAuthorizationCode(code) : undefined;
      if (!pending) {
        log.warn("Rejected OAuth token request: invalid or expired authorization code", {
          grantType,
          clientId: client.clientId
        });
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code is invalid, expired, or already used."
        });
        return;
      }

      if (pending.clientId !== client.clientId || pending.redirectUri !== redirectUri) {
        log.warn("Rejected OAuth token request: client_id or redirect_uri mismatch", {
          grantType,
          clientId: client.clientId
        });
        res.status(400).json({
          error: "invalid_grant",
          error_description: "client_id or redirect_uri does not match authorization request."
        });
        return;
      }

      const computedChallenge = sha256Base64Url(codeVerifier);
      if (!codeVerifier || !timingSafeEqualStr(computedChallenge, pending.codeChallenge)) {
        log.warn("Rejected OAuth token request: PKCE verification failed", {
          grantType,
          clientId: client.clientId
        });
        res.status(400).json({
          error: "invalid_grant",
          error_description: "PKCE code_verifier verification failed."
        });
        return;
      }

      const issued = store.issueTokenPair({
        clientId: client.clientId,
        scopes: pending.scopes,
        resource: pending.resource
      });

      res.json({
        access_token: issued.accessToken,
        token_type: "Bearer",
        expires_in: issued.expiresIn,
        refresh_token: issued.refreshToken,
        scope: pending.scopes.join(" ")
      });
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
      const existing = refreshToken
        ? store.consumeRefreshToken(refreshToken, client.clientId)
        : undefined;

      if (!existing) {
        log.warn("Rejected OAuth token request: refresh token invalid or expired", {
          grantType,
          clientId: client.clientId
        });
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Refresh token is invalid or expired."
        });
        return;
      }

      const issued = store.issueTokenPair({
        clientId: existing.clientId,
        scopes: existing.scopes,
        resource: existing.resource
      });

      res.json({
        access_token: issued.accessToken,
        token_type: "Bearer",
        expires_in: issued.expiresIn,
        refresh_token: issued.refreshToken,
        scope: existing.scopes.join(" ")
      });
      return;
    }

    res.status(400).json({
      error: "unsupported_grant_type",
      error_description: "Supported grant_types: authorization_code, refresh_token."
    });
  });

  // RFC 7009 Token Revocation
  router.post("/oauth/revoke", (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body.token === "string" ? body.token : "";
    if (token) {
      store.revokeToken(token);
    }
    res.status(200).json({ revoked: true });
  });

  return router;
}
