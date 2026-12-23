const MIN_SECRET_LENGTH = 32;

// These values appear in this public repository's history, so anyone can sign tokens with them.
const PUBLISHED_SECRETS = new Set([
  "syncspace-super-secure-production-secret-key-32-chars-min",
  "syncspace-super-secure-local-dev-jwt-secret-key-32-chars-long",
  "syncspace-super-secure-production-secret-min-32-chars-key-2026",
]);

/**
 * Signing key shared by the web app and the collaboration server.
 * Throws instead of falling back, because a known key lets anyone sign in as any user.
 */
export function getAuthSecret(): Uint8Array {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`AUTH_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters.`);
  }
  if (PUBLISHED_SECRETS.has(secret)) {
    throw new Error("AUTH_SECRET is a value published in the SyncSpace repository. Generate a new one.");
  }
  return new TextEncoder().encode(secret);
}
