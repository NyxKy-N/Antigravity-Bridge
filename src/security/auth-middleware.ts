import type { NextFunction, Request, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { createLogger } from "../logger.js";
import type { AppConfig, AuthContext } from "../types.js";
import { getBaseUrl } from "./oauth-router.js";
import { OAuthStore, timingSafeEqualStr } from "./oauth-store.js";

const log = createLogger("auth-middleware");

export interface AuthenticatedRequest extends Request {
  auth?: AuthInfo;
  authContext?: AuthContext;
}

function extractToken(req: Request): string | undefined {
  const authHeader = req.header("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) {
      return token;
    }
  }
  const apiKey = req.header("x-api-key")?.trim();
  if (apiKey) {
    return apiKey;
  }
  return undefined;
}

export function createAuthMiddleware(config: AppConfig, store: OAuthStore) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const token = extractToken(req);

    if (token) {
      // 1. Check static Bearer token (for Gemini CLI / local scripts / manual Bearer mode)
      if (timingSafeEqualStr(token, config.secrets.bearerToken)) {
        req.auth = {
          token,
          clientId: "static-bearer",
          scopes: ["mcp:tools"]
        };
        req.authContext = {
          subject: "static-bearer",
          clientId: "static-bearer",
          scopes: ["mcp:tools"],
          authMethod: "bearer"
        };
        next();
        return;
      }

      // 2. Check OAuth 2.1 access token
      const oauthRecord = store.verifyAccessToken(token);
      if (oauthRecord) {
        req.auth = {
          token,
          clientId: oauthRecord.clientId,
          scopes: oauthRecord.scopes,
          expiresAt: oauthRecord.expiresAt,
          resource: oauthRecord.resource ? new URL(oauthRecord.resource) : undefined
        };
        req.authContext = {
          subject: `oauth:${oauthRecord.clientId}`,
          clientId: oauthRecord.clientId,
          scopes: oauthRecord.scopes,
          authMethod: "oauth"
        };
        next();
        return;
      }
    }

    const rawAuth = req.header("authorization") ?? "";
    const authScheme = rawAuth ? rawAuth.split(/\s+/)[0] : "(none)";
    log.warn("Rejected unauthenticated request", {
      method: req.method,
      path: req.path,
      authScheme,
      hasToken: Boolean(token)
    });

    const baseUrl = getBaseUrl(req, config);
    res.setHeader(
      "WWW-Authenticate",
      `Bearer realm="antigravity-bridge", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
    );
    res.status(401).json({
      error: "unauthorized",
      error_description:
        "Valid Bearer token or OAuth 2.1 access token is required."
    });
  };
}
