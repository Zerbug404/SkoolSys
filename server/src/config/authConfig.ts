/**
 * Centralized authentication configuration & startup validation.
 * Keeps client-supplied expected audiences strictly disallowed.
 */

const PLACEHOLDER_CLIENT_ID = 'REPLACE_WITH_WEB_CLIENT_ID.apps.googleusercontent.com';

export function isGoogleLoginEnabled(): boolean {
  return process.env.GOOGLE_LOGIN_ENABLED === 'true';
}

export function getGoogleClientId(): string {
  return (process.env.GOOGLE_CLIENT_ID || '').trim();
}

export function getAllowedAppOrigins(): string[] {
  const origins = new Set<string>();
  const appOrigin = (process.env.APP_ORIGIN || '').trim();
  if (appOrigin) {
    for (const part of appOrigin.split(',')) {
      const cleaned = part.trim().replace(/\/+$/, '');
      if (cleaned) origins.add(cleaned);
    }
  }
  const clientUrl = (process.env.CLIENT_URL || '').trim();
  if (clientUrl) {
    for (const part of clientUrl.split(',')) {
      const cleaned = part.trim().replace(/\/+$/, '');
      if (cleaned) origins.add(cleaned);
    }
  }
  if (origins.size === 0) {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
    origins.add('http://localhost:4173');
    origins.add('http://127.0.0.1:4173');
  }
  return Array.from(origins);
}

/**
 * Legacy password login is enabled only during explicit migration/transition
 * (LEGACY_PASSWORD_LOGIN_ENABLED=true) or in non-Google test runs.
 */
export function isLegacyPasswordLoginEnabled(): boolean {
  if (process.env.LEGACY_PASSWORD_LOGIN_ENABLED === 'true') return true;
  if (process.env.LEGACY_PASSWORD_LOGIN_ENABLED === 'false') return false;
  return !isGoogleLoginEnabled() && (process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT));
}

/**
 * Optional audited administrator recovery path when ordinary legacy password login is disabled.
 */
export function isLegacyAdminRecoveryEnabled(): boolean {
  return process.env.LEGACY_ADMIN_RECOVERY_ENABLED === 'true';
}

/**
 * Obsolete public password self-registration is disabled unless explicitly enabled.
 */
export function isLegacyRegistrationEnabled(): boolean {
  return process.env.LEGACY_REGISTRATION_ENABLED === 'true';
}

export function getOfflineSessionMaxAgeHours(): number {
  const parsed = Number(process.env.OFFLINE_SESSION_MAX_AGE_HOURS);
  if (Number.isFinite(parsed) && parsed > 0 && parsed <= 168) {
    return parsed;
  }
  return 24;
}

export function validateGoogleAuthConfig(): void {
  if (!isGoogleLoginEnabled()) return;

  const clientId = getGoogleClientId();
  if (!clientId || clientId === PLACEHOLDER_CLIENT_ID || !clientId.endsWith('.apps.googleusercontent.com')) {
    throw new Error(
      'FATAL SECURITY CONFIGURATION: GOOGLE_LOGIN_ENABLED=true requires a valid GOOGLE_CLIENT_ID ending in .apps.googleusercontent.com.'
    );
  }

  const origins = getAllowedAppOrigins();
  if (origins.length === 0) {
    throw new Error(
      'FATAL SECURITY CONFIGURATION: APP_ORIGIN or CLIENT_URL must specify at least one trusted origin when GOOGLE_LOGIN_ENABLED=true.'
    );
  }

  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`FATAL SECURITY CONFIGURATION: Invalid APP_ORIGIN URL "${origin}".`);
    }
    if (parsed.origin !== origin) {
      throw new Error(
        `FATAL SECURITY CONFIGURATION: APP_ORIGIN "${origin}" must be an exact origin without path, query, or trailing slash.`
      );
    }
  }
}
