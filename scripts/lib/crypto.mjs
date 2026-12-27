/**
 * AES-256-GCM + PBKDF2-SHA256 encryption compatible with browser Web Crypto API (crypto.subtle).
 * Allows private dashboard data protection even on publicly hosted GitHub Pages URLs.
 */

import crypto from "node:crypto";

const PBKDF2_ITERATIONS = 150000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;

export function encryptJsonPayload(data, passphrase) {
  if (!passphrase || typeof passphrase !== "string") {
    throw new Error("Passphrase is required for encryption.");
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = crypto.pbkdf2Sync(passphrase, salt, PBKDF2_ITERATIONS, KEY_BYTES, "sha256");

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(data), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Web Crypto AES-GCM expects ciphertext || authTag (16 bytes appended)
  const combined = Buffer.concat([encrypted, authTag]);

  return {
    encrypted: true,
    v: 1,
    alg: "AES-256-GCM",
    kdf: "PBKDF2-SHA256",
    iterations: PBKDF2_ITERATIONS,
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    ciphertext: combined.toString("base64"),
  };
}

export function decryptJsonPayload(envelope, passphrase) {
  if (!envelope || !envelope.encrypted || !envelope.ciphertext) {
    throw new Error("Invalid encrypted envelope.");
  }
  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const combined = Buffer.from(envelope.ciphertext, "base64");
  const iterations = envelope.iterations || PBKDF2_ITERATIONS;

  if (combined.length < 16) {
    throw new Error("Corrupted ciphertext.");
  }

  const ciphertext = combined.subarray(0, combined.length - 16);
  const authTag = combined.subarray(combined.length - 16);
  const key = crypto.pbkdf2Sync(passphrase, salt, iterations, KEY_BYTES, "sha256");

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString("utf8"));
}
