import crypto from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { db } from '../db/database.js';
import { getGoogleClientId, isGoogleLoginEnabled } from '../config/authConfig.js';

export interface VerifiedGoogleClaims {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  nonce?: string;
  aud: string;
  iss: string;
  exp: number;
}

export interface GoogleTokenVerifier {
  verifyIdToken(idToken: string, expectedAudience: string): Promise<VerifiedGoogleClaims>;
}

export class GoogleAuthError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'GoogleAuthError';
    this.status = status;
    this.code = code;
  }
}

const VALID_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

let oauthClient: OAuth2Client | null = null;
let testVerifierOverride: GoogleTokenVerifier | null = null;

function getDefaultVerifier(): GoogleTokenVerifier {
  if (!oauthClient) {
    oauthClient = new OAuth2Client();
  }
  const client = oauthClient;
  return {
    async verifyIdToken(idToken: string, expectedAudience: string): Promise<VerifiedGoogleClaims> {
      const ticket = await client.verifyIdToken({
        idToken,
        audience: expectedAudience
      });
      const payload = ticket.getPayload();
      if (!payload) {
        throw new GoogleAuthError(401, 'INVALID_GOOGLE_TOKEN', 'Empty Google ID token payload.');
      }
      return {
        sub: String(payload.sub || ''),
        email: String(payload.email || ''),
        email_verified: Boolean(payload.email_verified),
        name: payload.name ? String(payload.name) : undefined,
        nonce: payload.nonce ? String(payload.nonce) : undefined,
        aud: Array.isArray(payload.aud) ? String(payload.aud[0] || '') : String(payload.aud || ''),
        iss: String(payload.iss || ''),
        exp: Number(payload.exp || 0)
      };
    }
  };
}

/**
 * Allows automated tests to replace ONLY the Google cryptographic token verification boundary
 * while preserving all issuer, audience, expiry, email_verified, and single-use nonce checks.
 */
export function setGoogleTokenVerifierForTest(verifier: GoogleTokenVerifier | null): void {
  if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
    throw new Error('Test Google verifier override is strictly restricted to test environments.');
  }
  testVerifierOverride = verifier;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createGoogleChallenge(): {
  nonce: string;
  browserSecret: string;
  expiresAt: string;
} {
  if (!isGoogleLoginEnabled()) {
    throw new GoogleAuthError(403, 'GOOGLE_LOGIN_DISABLED', 'Google sign-in is disabled on this server.');
  }

  const nonce = crypto.randomBytes(32).toString('base64url');
  const browserSecret = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString();

  db.exec("DELETE FROM google_auth_challenges WHERE expires_at < datetime('now', '-1 hour');");
  db.prepare(`
    INSERT INTO google_auth_challenges (nonce_hash, browser_binding_hash, expires_at)
    VALUES (?, ?, ?)
  `).run(sha256Hex(nonce), sha256Hex(browserSecret), expiresAt);

  return { nonce, browserSecret, expiresAt };
}

export async function verifyGoogleCredentialAndConsumeChallenge(params: {
  credential: string;
  browserSecret: string | undefined;
}): Promise<{
  sub: string;
  email: string;
  displayName: string;
}> {
  if (!isGoogleLoginEnabled()) {
    throw new GoogleAuthError(403, 'GOOGLE_LOGIN_DISABLED', 'Google sign-in is disabled on this server.');
  }

  const expectedAudience = getGoogleClientId();
  if (!expectedAudience) {
    throw new GoogleAuthError(500, 'GOOGLE_CONFIG_MISSING', 'Server Google Client ID is not configured.');
  }

  if (!params.credential || typeof params.credential !== 'string' || params.credential.length > 8192) {
    throw new GoogleAuthError(400, 'INVALID_GOOGLE_CREDENTIAL', 'A valid Google ID token credential is required.');
  }

  if (!params.browserSecret || typeof params.browserSecret !== 'string') {
    throw new GoogleAuthError(401, 'MISSING_CHALLENGE_COOKIE', 'Missing browser sign-in challenge binding. Please retry.');
  }

  const verifier = testVerifierOverride || getDefaultVerifier();
  let claims: VerifiedGoogleClaims;
  try {
    claims = await verifier.verifyIdToken(params.credential, expectedAudience);
  } catch (err: any) {
    if (err instanceof GoogleAuthError) throw err;
    throw new GoogleAuthError(401, 'GOOGLE_TOKEN_VERIFICATION_FAILED', 'Google sign-in token could not be verified.');
  }

  if (!claims || typeof claims.sub !== 'string' || !claims.sub.trim()) {
    throw new GoogleAuthError(401, 'GOOGLE_INVALID_SUBJECT', 'Google token is missing a valid subject identifier.');
  }
  if (!VALID_ISSUERS.has(claims.iss)) {
    throw new GoogleAuthError(401, 'GOOGLE_INVALID_ISSUER', 'Google token issuer is not trusted.');
  }
  if (claims.aud !== expectedAudience) {
    throw new GoogleAuthError(401, 'GOOGLE_AUDIENCE_MISMATCH', 'Google token audience does not match this application.');
  }
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
    throw new GoogleAuthError(401, 'GOOGLE_TOKEN_EXPIRED', 'Google sign-in token has expired.');
  }
  if (claims.email_verified !== true || !claims.email || !claims.email.trim()) {
    throw new GoogleAuthError(403, 'GOOGLE_EMAIL_NOT_VERIFIED', 'Google account email must be verified.');
  }
  if (!claims.nonce || typeof claims.nonce !== 'string' || !claims.nonce.trim()) {
    throw new GoogleAuthError(401, 'GOOGLE_NONCE_MISSING', 'Google token is missing the sign-in challenge nonce.');
  }

  const nonceHash = sha256Hex(claims.nonce.trim());
  const bindingHash = sha256Hex(params.browserSecret);
  const nowIso = new Date().toISOString();

  const consumeRes = db.prepare(`
    UPDATE google_auth_challenges
    SET consumed_at = ?
    WHERE nonce_hash = ?
      AND browser_binding_hash = ?
      AND consumed_at IS NULL
      AND expires_at > ?
  `).run(nowIso, nonceHash, bindingHash, nowIso);

  if (consumeRes.changes !== 1) {
    throw new GoogleAuthError(
      401,
      'GOOGLE_CHALLENGE_REPLAY_OR_EXPIRED',
      'Sign-in challenge has expired, been replayed, or does not match this browser session.'
    );
  }

  return {
    sub: claims.sub.trim(),
    email: claims.email.trim().toLowerCase(),
    displayName: (claims.name || claims.email.split('@')[0] || 'Google User').trim()
  };
}
