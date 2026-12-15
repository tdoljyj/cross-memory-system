// Sealed box for the Worker secret move (Task 489152fa B5a, plan 2): ECDH P-256 ephemeral key, HKDF-SHA256, AES-256-GCM.
// WebCrypto only, so the same file runs in the temporary export Worker and in the migration job. Only the holder of the
// private key (the job's memory) can open what the Worker returns; an intercepted response is ciphertext.
const INFO = new TextEncoder().encode('whimwren-secret-seal/1');
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const unb64 = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

async function aesKey(privateKey, publicKey, usage) {
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: INFO }, base,
    { name: 'AES-GCM', length: 256 }, false, [usage]);
}

/** One-time recipient key pair. publicKey is raw base64url (goes into the temporary version); privateKey stays in memory. */
export async function generateRecipient() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { privateKey: pair.privateKey, publicKey: b64(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

export async function seal(recipientPublicKey, plaintext) {
  const recipient = await crypto.subtle.importKey('raw', unb64(recipientPublicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const key = await aesKey(ephemeral.privateKey, recipient, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  return { v: 1, epk: b64(await crypto.subtle.exportKey('raw', ephemeral.publicKey)), iv: b64(iv), ct: b64(ct) };
}

export async function open(privateKey, box) {
  if (box?.v !== 1) throw new Error('unsupported sealed box version');
  const epk = await crypto.subtle.importKey('raw', unb64(box.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const key = await aesKey(privateKey, epk, 'decrypt');
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct)));
}
