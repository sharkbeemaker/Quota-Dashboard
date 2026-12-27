/**
 * Browser-side AES-256-GCM + PBKDF2-SHA256 encryption & decryption using native Web Crypto API.
 * Mirrors scripts/lib/crypto.mjs byte-for-byte.
 */

const PBKDF2_ITERATIONS = 150000;

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) {
    bin += String.fromCharCode(arr[i]);
  }
  return btoa(bin);
}

async function deriveAesKey(passphrase, salt, iterations, usages) {
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return window.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}

export async function encryptEnvelopeWeb(data, passphrase) {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error("当前浏览器环境不支持 Web Crypto API（请通过 HTTPS 或 localhost 访问）");
  }
  if (!passphrase || typeof passphrase !== "string") {
    throw new Error("加密口令不能为空");
  }
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS, ["encrypt"]);
  const plaintext = new TextEncoder().encode(JSON.stringify(data));
  const encrypted = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plaintext);

  return {
    encrypted: true,
    v: 1,
    alg: "AES-256-GCM",
    kdf: "PBKDF2-SHA256",
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encrypted)),
  };
}

export async function decryptEnvelopeWeb(envelope, passphrase) {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error("当前浏览器环境不支持 Web Crypto API（请通过 HTTPS 或 localhost 访问）");
  }
  if (!envelope || !envelope.encrypted || !envelope.ciphertext) {
    throw new Error("无效的加密数据格式");
  }

  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const iterations = envelope.iterations || PBKDF2_ITERATIONS;

  const aesKey = await deriveAesKey(passphrase, salt, iterations, ["decrypt"]);
  const plainBuffer = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ciphertext);

  const decodedText = new TextDecoder().decode(plainBuffer);
  return JSON.parse(decodedText);
}
