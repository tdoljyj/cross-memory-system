/**
 * Web Push as the standards define it, on WebCrypto alone (设计 D:/w/tmp/PLAN-owner-confirm-notify-20261205.md §2.2):
 * `vapidAuthorization()` is the RFC 8292 ES256 authorization, `encryptPayload()` is the RFC 8291 aes128gcm body,
 * and `sendPush()` posts one notification. No third-party package: a Worker needs these three calls and nothing else.
 */

export type VapidKeys = { public_key: string; private_key: string };

// What the database hands out for one device (whimwren_private.owner_notify_subscriptions_v1): endpoint, p256dh, auth.
export type PushTarget = { endpoint: string; p256dh: string; auth: string };

export type PushAnswer = { status: number; ok: boolean; gone: boolean; error: string | null };

// aes128gcm record size: one record holds every notification this Worker sends.
const RECORD_SIZE = 4096;
// The last (only) record ends with the 0x02 delimiter (RFC 8188 §2).
const LAST_RECORD = 2;
// RFC 8292 §2: a token may be valid for at most 24 hours; the sender asks for 12.
const VAPID_TOKEN_SECONDS = 12 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;

const encoder = new TextEncoder();
const HKDF_SALT_INFO = "Content-Encoding: aes128gcm\0";
const HKDF_NONCE_INFO = "Content-Encoding: nonce\0";
const AUTH_INFO_PREFIX = "WebPush: info\0";

export function base64UrlEncode(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  const standard = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function concatenate(...parts: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

/** One VAPID pair: the public key uncompressed (65 bytes), the private scalar (32 bytes), both base64url. */
export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (typeof jwk.d !== "string") throw new Error("vapid_private_key_unavailable");
  return { public_key: base64UrlEncode(publicKey), private_key: base64UrlEncode(base64UrlDecode(jwk.d)) };
}

async function vapidSigningKey(keys: VapidKeys): Promise<CryptoKey> {
  const publicKey = base64UrlDecode(keys.public_key);
  if (publicKey.length !== 65 || publicKey[0] !== 4) throw new Error("vapid_public_key_invalid");
  const point = publicKey.subarray(1);
  return crypto.subtle.importKey("jwk", {
    kty: "EC", crv: "P-256", ext: false,
    x: base64UrlEncode(point.subarray(0, 32)), y: base64UrlEncode(point.subarray(32)),
    d: base64UrlEncode(base64UrlDecode(keys.private_key)),
  }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

/** RFC 8292: `vapid t=<ES256 JWT>,k=<public key>`, the token aud scoped to the push service's origin. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(encoder.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + VAPID_TOKEN_SECONDS,
    sub: subject,
  })));
  const signingInput = encoder.encode(`${header}.${claims}`);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, await vapidSigningKey(keys), signingInput,
  ));
  return `vapid t=${header}.${claims}.${base64UrlEncode(signature)},k=${keys.public_key}`;
}

async function hkdf(ikm: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bits: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info }, key, bits,
  ));
}

/** RFC 8291 §3.4: one aes128gcm record (salt, record size, ephemeral key, then the sealed payload). */
export async function encryptPayload(target: PushTarget, payload: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const userAgentPublic = base64UrlDecode(target.p256dh);
  const authSecret = base64UrlDecode(target.auth);
  const userAgentKey = await crypto.subtle.importKey(
    "raw", userAgentPublic, { name: "ECDH", namedCurve: "P-256" }, false, [],
  );
  const ephemeral = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"],
  )) as CryptoKeyPair;
  const ephemeralPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: userAgentKey }, ephemeral.privateKey, 256,
  ));
  // The key the notification is sealed under: ECDH, then the auth secret and both public keys (RFC 8291 §3.3).
  const ikm = await hkdf(shared, authSecret,
    concatenate(encoder.encode(AUTH_INFO_PREFIX), userAgentPublic, ephemeralPublic), 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await hkdf(ikm, salt, encoder.encode(HKDF_SALT_INFO), 128);
  const nonce = await hkdf(ikm, salt, encoder.encode(HKDF_NONCE_INFO), 96);
  const key = await crypto.subtle.importKey("raw", contentKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const plaintext = concatenate(encoder.encode(JSON.stringify(payload)), new Uint8Array([LAST_RECORD]));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, tagLength: 128 }, key, plaintext,
  ));
  const header = new Uint8Array(16 + 4 + 1 + ephemeralPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = ephemeralPublic.length;
  header.set(ephemeralPublic, 21);
  return concatenate(header, sealed);
}

/** One notification to one device. 404 and 410 mean the subscription is gone; anything else failing is an error. */
export async function sendPush(
  target: PushTarget,
  payload: unknown,
  keys: VapidKeys,
  { subject, ttl = 300, now = Date.now() }: { subject: string; ttl?: number; now?: number },
): Promise<PushAnswer> {
  const body = await encryptPayload(target, payload);
  const response = await fetch(target.endpoint, {
    method: "POST",
    headers: {
      authorization: await vapidAuthorization(target.endpoint, keys, subject, now),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(ttl),
      "content-length": String(body.length),
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
  });
  // The body is never read: a push service answers with a status and nothing the sender needs.
  const gone = response.status === 404 || response.status === 410;
  const ok = response.status >= 200 && response.status < 300;
  return { status: response.status, ok, gone, error: ok || gone ? null : `push_${response.status}` };
}
