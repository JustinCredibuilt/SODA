import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from "jose";
import { SodaError, type Caller, type Logger, type Role } from "@soda/core";

export interface AuthOptions {
  tenantId?: string;
  /** SODA Portal app registration client ID (token audience). */
  clientId?: string;
  readerRole: string;
  adminRole: string;
  /** Local development only: unauthenticated requests get this role. */
  devRole?: Role;
  /** Azure's built-in sign-in is in front of SODA: also accept the token it attaches. */
  easyAuth?: boolean;
  /** Records why a token was refused (its issuer, audience and dates, never the token). */
  logger?: Logger;
}

export interface Credentials {
  authorization?: string;
  /** X-MS-TOKEN-AAD-ID-TOKEN, added by Easy Auth for a browser session. */
  easyAuthToken?: string;
  /** The request can change data. */
  unsafe?: boolean;
  /** SODA's own web UI sent it: other sites can't add this header. */
  fromUi?: boolean;
}
export type Authenticate = (c: Credentials) => Promise<Caller>;

/**
 * Validates Entra ID access tokens for the SODA Portal API and maps app roles to SODA roles.
 * Entra issues v1 or v2 tokens depending on the app's requestedAccessTokenVersion. They differ in
 * issuer and audience format but come from the same tenant and keys, so both are accepted.
 */
export function createAuthenticator(o: AuthOptions): Authenticate {
  const jwks = o.tenantId ? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${o.tenantId}/discovery/v2.0/keys`)) : null;
  return async ({ authorization, easyAuthToken, unsafe, fromUi }) => {
    let token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token && o.easyAuth && easyAuthToken) {
      // Easy Auth recognises the browser by a cookie, which browsers also send with requests that other sites start.
      if (unsafe && !fromUi) throw SodaError.forbidden("This request didn't come from SODA");
      // Its X-MS-CLIENT-PRINCIPAL headers aren't used: they're unsigned, so anyone could forge them if Easy Auth were
      // ever switched off. This token is signed by Entra and gets every check below.
      token = easyAuthToken;
    }
    if (!token) {
      if (o.devRole) return { id: "dev", displayName: "Developer", roles: new Set([o.devRole]), via: "http" };
      if (o.easyAuth) o.logger?.warn("request without a sign-in token: is Easy Auth on, with its token store?");
      throw new SodaError("UNAUTHENTICATED", "Sign in required");
    }
    if (!jwks || !o.clientId) throw new SodaError("UNAUTHENTICATED", "Token validation isn't configured (ENTRA_TENANT_ID / ENTRA_PORTAL_CLIENT_ID)");
    let payload: JWTPayload & { roles?: string[]; oid?: string; name?: string; preferred_username?: string };
    try {
      ({ payload } = await jwtVerify(token, jwks, {
        issuer: [`https://login.microsoftonline.com/${o.tenantId}/v2.0`, `https://sts.windows.net/${o.tenantId}/`],
        audience: [o.clientId, `api://${o.clientId}`],
        clockTolerance: 60,
      }));
    } catch (e) {
      throw refusal(e, token, o);
    }
    const roles = new Set<Role>();
    if (payload.roles?.includes(o.readerRole)) roles.add("reader");
    if (payload.roles?.includes(o.adminRole)) roles.add("admin");
    if (roles.size === 0) throw SodaError.forbidden("Your account isn't assigned a SODA role");
    return { id: payload.oid ?? String(payload.sub), displayName: payload.name ?? payload.preferred_username ?? "user", roles, via: "http" };
  };
}

/** Says which check failed. The caller holds the token already, so this tells them nothing secret. */
function refusal(e: unknown, token: string, o: AuthOptions): SodaError {
  const err = e as { code?: string; claim?: string; message?: string; cause?: { code?: string; message?: string } };
  let t: JWTPayload & { ver?: string } = {};
  try {
    t = decodeJwt(token);
  } catch {
    /* not a JWT */
  }
  const iso = (s?: number) => (typeof s === "number" ? new Date(s * 1000).toISOString() : undefined);
  o.logger?.warn("sign-in token refused", { reason: err.code ?? err.message, claim: err.claim, cause: err.cause?.code ?? err.cause?.message, issuer: t.iss, audience: t.aud, version: t.ver, notBefore: iso(t.nbf), expires: iso(t.exp), expectedTenant: o.tenantId, expectedAudience: o.clientId });

  if (err.code === "ERR_JWT_EXPIRED") return new SodaError("UNAUTHENTICATED", `Your sign-in expired at ${iso(t.exp)}. If that isn't in the past, the SODA server's clock is wrong.`);
  if (err.code === "ERR_JWT_CLAIM_VALIDATION_FAILED") {
    if (err.claim === "iss") return new SodaError("UNAUTHENTICATED", `This sign-in is from ${t.iss}, but ENTRA_TENANT_ID is ${o.tenantId}`);
    if (err.claim === "aud") return new SodaError("UNAUTHENTICATED", `This sign-in is for ${String(t.aud)}, but ENTRA_PORTAL_CLIENT_ID is ${o.clientId}`);
    if (err.claim === "nbf") return new SodaError("UNAUTHENTICATED", `This sign-in is only valid from ${iso(t.nbf)}. The SODA server's clock is probably slow.`);
    return new SodaError("UNAUTHENTICATED", `This sign-in token has a bad '${err.claim}'`);
  }
  if (err.code === "ERR_JWKS_NO_MATCHING_KEY" || err.code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") return new SodaError("UNAUTHENTICATED", "This sign-in token isn't signed with this tenant's keys. Check ENTRA_TENANT_ID.");
  // Every other complaint about the token itself. Only a timeout, a bad reply or a network error is about the keys.
  if (err.code?.startsWith("ERR_J") && err.code !== "ERR_JWKS_TIMEOUT" && err.code !== "ERR_JOSE_GENERIC") return new SodaError("UNAUTHENTICATED", "That isn't a valid sign-in token");
  // Anything else means the tenant's public keys couldn't be read, so no sign-in can be checked.
  return new SodaError("UNAVAILABLE", `The SODA server can't reach login.microsoftonline.com to check sign-ins (${err.cause?.code ?? err.code ?? err.message}). Check its internet access, proxy or TLS inspection.`);
}
