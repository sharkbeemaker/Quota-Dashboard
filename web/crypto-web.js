/**
 * Browser-side AES-256-GCM + PBKDF2-SHA256 decryption using native Web Crypto API.
 * Mirrors scripts/lib/crypto.mjs byte-for-byte.
 */

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function decryptEnvelopeWeb(envelope, passphrase) {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error("当前浏览器环境不支持 Web Crypto API（请通过 HTTPS 或 localhost 访问）");
  }
  if (!envelope || !envelope.encrypted || !envelope.ciphertext) {
    throw new Error("无效的加密数据格式");
  }

  const enc = new TextEncoder();
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const iterations = envelope.iterations || 150000;

  const keyMaterial = await window.crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );

  const aesKey = await window.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );

  const plainBuffer = await window.crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    aesKey,
    ciphertext,
  );

  const decodedText = new TextDecoder().decode(plainBuffer);
  return JSON.parse(decodedText);
}
