/**
 * Zero-dependency Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) built strictly on Node 22 `node:crypto`.
 * Enables native OS notifications on Android Firefox, Chrome/Edge, and iPad/iPhone Home Screen Web Apps
 * without third-party bots or extra npm dependencies.
 */

import crypto from "node:crypto";

export function toBase64Url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(str) {
  const s = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, "base64");
}

/**
 * Generates a fresh P-256 VAPID keypair:
 * - publicKey: base64url-encoded 65-byte uncompressed point (0x04 || x || y), safe to publish in meta.json
 * - privateKeyJwk: full EC private JWK, stored strictly in GitHub Secrets / encrypted store
 */
export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pubJwk = publicKey.export({ format: "jwk" });
  const privJwk = privateKey.export({ format: "jwk" });

  const x = fromBase64Url(pubJwk.x);
  const y = fromBase64Url(pubJwk.y);
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);

  return {
    publicKey: toBase64Url(uncompressed),
    privateKeyJwk: {
      kty: privJwk.kty,
      crv: privJwk.crv,
      x: privJwk.x,
      y: privJwk.y,
      d: privJwk.d,
    },
  };
}

/**
 * Creates RFC 8292 `Authorization: vapid t=<jwt>, k=<publicKey>` header for a push endpoint.
 */
export function buildVapidAuthHeader({
  endpoint,
  vapidPublicKey,
  vapidPrivateKeyJwk,
  subject = "mailto:quota-pulse@users.noreply.github.com",
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const parsed = new URL(endpoint);
  const aud = parsed.origin;

  const header = toBase64Url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = toBase64Url(
    JSON.stringify({
      aud,
      exp: nowSec + 12 * 3600,
      sub: subject,
    }),
  );
  const signingInput = `${header}.${claims}`;

  const privateKeyObj = crypto.createPrivateKey({ key: vapidPrivateKeyJwk, format: "jwk" });
  const sig = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyObj,
    dsaEncoding: "ieee-p1363",
  });

  const jwt = `${signingInput}.${toBase64Url(sig)}`;
  return `vapid t=${jwt}, k=${vapidPublicKey}`;
}

/**
 * Encrypts a UTF-8 push payload per RFC 8291 + RFC 8188 (`Content-Encoding: aes128gcm`).
 */
export function encryptWebPushPayload({
  payload,
  p256dh,
  auth,
  salt = crypto.randomBytes(16),
  serverEcdh = null,
}) {
  const uaPublic = fromBase64Url(p256dh);
  const authSecret = fromBase64Url(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid Web Push p256dh key (expected 65-byte uncompressed P-256 point)");
  }
  if (authSecret.length !== 16) {
    throw new Error("Invalid Web Push auth secret (expected 16 bytes)");
  }

  const ecdh = serverEcdh || crypto.createECDH("prime256v1");
  if (!serverEcdh) ecdh.generateKeys();

  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, L=32)
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));

  // RFC 8291 §3.4 / RFC 8188: CEK (16 bytes) and Nonce (12 bytes)
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  // Append final record delimiter 0x02 (RFC 8188 §2)
  const plaintext = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0x02])]);

  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  // RFC 8188 binary header: salt (16) || rs (4, BE) || idlen (1) || keyid (asPublic, 65)
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const idlen = Buffer.from([asPublic.length]);

  return Buffer.concat([salt, rs, idlen, asPublic, encrypted]);
}

/**
 * Decrypts an RFC 8291 aes128gcm payload (used in unit tests to verify byte-exact spec compliance).
 */
export function decryptWebPushPayload({ body, uaEcdh, auth }) {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  const idlen = buf[20];
  const asPublic = buf.subarray(21, 21 + idlen);
  const ciphertextWithTag = buf.subarray(21 + idlen);

  const authSecret = fromBase64Url(auth);
  const uaPublic = uaEcdh.getPublicKey();
  const ecdhSecret = uaEcdh.computeSecret(asPublic);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "utf8"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12));

  const tag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);

  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  // Strip trailing 0x00 padding and final 0x02 delimiter
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  if (end < 0 || padded[end] !== 0x02) {
    throw new Error("Invalid RFC 8188 record delimiter");
  }
  return padded.subarray(0, end).toString("utf8");
}

/**
 * Sends a single encrypted Web Push notification to a browser subscription endpoint.
 */
export async function sendWebPushNotification({
  subscription,
  payload,
  vapidPublicKey,
  vapidPrivateKeyJwk,
  subject = "mailto:quota-pulse@users.noreply.github.com",
  ttl = 86400,
  urgency = "normal",
  fetchImpl = fetch,
}) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error("Incomplete Web Push subscription object");
  }
  const parsed = new URL(subscription.endpoint);
  if (parsed.protocol !== "https:") {
    throw new Error("Web Push endpoint must use https://");
  }

  const body = encryptWebPushPayload({
    payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    p256dh: subscription.keys.p256dh,
    auth: subscription.keys.auth,
  });

  const authorization = buildVapidAuthHeader({
    endpoint: subscription.endpoint,
    vapidPublicKey,
    vapidPrivateKeyJwk,
    subject,
  });

  const res = await fetchImpl(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(ttl),
      Urgency: urgency,
    },
    body,
    signal: AbortSignal.timeout(15000),
  });

  const expired = res.status === 404 || res.status === 410;
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    expired,
    detail: `HTTP ${res.status}`,
  };
}
