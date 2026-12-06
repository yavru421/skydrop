// Pure WebCrypto RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push sender
// Zero external dependencies; compatible with Apple Web Push (iOS 16.4+ PWA) and FCM/Chrome.

const textEncoder = new TextEncoder();

export function isAllowedPushEndpoint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string" || rawUrl.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "" || parsed.username || parsed.password) {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return (
    host === "web.push.apple.com" ||
    host.endsWith(".push.apple.com") ||
    host === "fcm.googleapis.com" ||
    host === "updates.push.services.mozilla.com" ||
    host.endsWith(".push.services.mozilla.com") ||
    host.endsWith(".notify.windows.com")
  );
}

export function base64UrlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(str) {
  const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const binary = atob(clean + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a instanceof Uint8Array ? a : new Uint8Array(a), offset);
    offset += a.byteLength;
  }
  return out;
}

async function hkdfDerive(ikmBytes, saltBytes, infoBytes, lengthBytes) {
  const key = await crypto.subtle.importKey("raw", ikmBytes, { name: "HKDF" }, false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: saltBytes,
      info: infoBytes,
    },
    key,
    lengthBytes * 8
  );
  return new Uint8Array(bits);
}

export async function generateVapidKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    publicKey: base64UrlEncode(rawPub),
    privateJwk: JSON.stringify(privateJwk),
  };
}

async function buildVapidAuthHeader(endpointUrl, vapidPublicKey, vapidPrivateJwkJson, subject) {
  const origin = new URL(endpointUrl).origin;
  const header = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const payload = base64UrlEncode(
    textEncoder.encode(
      JSON.stringify({
        aud: origin,
        exp,
        sub: subject || "mailto:john@dondlingergc.com",
      })
    )
  );
  const signingInput = `${header}.${payload}`;
  const jwk = JSON.parse(vapidPrivateJwkJson);
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  // WebCrypto ECDSA returns raw 64-byte IEEE P1363 (r || s), exact format for JWS ES256
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, textEncoder.encode(signingInput))
  );
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${vapidPublicKey}`;
}

async function encryptPayloadAes128Gcm(plaintextBytes, uaPublicKeyB64, authSecretB64) {
  const uaPubRaw = base64UrlDecode(uaPublicKeyB64);
  const authSecret = base64UrlDecode(authSecretB64);

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPubRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  // Ephemeral application server ECDH key pair
  const asPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", asPair.publicKey));

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, asPair.privateKey, 256)
  );

  // RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, 32)
  const keyInfo = concatBytes(textEncoder.encode("WebPush: info\0"), uaPubRaw, asPubRaw);
  const ikm = await hkdfDerive(ecdhSecret, authSecret, keyInfo, 32);

  // Random 16-byte content salt
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cekInfo = textEncoder.encode("Content-Encoding: aes128gcm\0");
  const nonceInfo = textEncoder.encode("Content-Encoding: nonce\0");

  const cekBytes = await hkdfDerive(ikm, salt, cekInfo, 16);
  const nonceBytes = await hkdfDerive(ikm, salt, nonceInfo, 12);

  const aesKey = await crypto.subtle.importKey("raw", cekBytes, { name: "AES-GCM" }, false, ["encrypt"]);
  // RFC 8188 final record delimiter 0x02
  const paddedRecord = concatBytes(plaintextBytes, new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonceBytes }, aesKey, paddedRecord)
  );

  // RFC 8188 header: salt(16) || rs(4, BE=4096) || idlen(1=65) || keyid(asPubRaw, 65)
  const header = new Uint8Array(16 + 4 + 1 + asPubRaw.length);
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false);
  header[20] = asPubRaw.length;
  header.set(asPubRaw, 21);

  return concatBytes(header, ciphertext);
}

export async function sendWebPush(subscription, payloadObj, env) {
  if (!isAllowedPushEndpoint(subscription?.endpoint)) {
    return { ok: false, status: 400, error: "Unsupported Web Push endpoint host." };
  }
  const pubKey = (env.VAPID_PUBLIC_KEY || "").trim();
  const privJwk = (env.VAPID_PRIVATE_JWK || "").trim();
  const subject = (env.VAPID_SUBJECT || "mailto:john@dondlingergc.com").trim();
  if (!pubKey || !privJwk) {
    return { ok: false, status: 503, error: "VAPID keys are not configured on Worker." };
  }

  const authHeader = await buildVapidAuthHeader(subscription.endpoint, pubKey, privJwk, subject);
  const plaintext = textEncoder.encode(JSON.stringify(payloadObj));
  const encryptedBody = await encryptPayloadAes128Gcm(plaintext, subscription.p256dh, subscription.auth);

  const endpointHost = (() => {
    try { return new URL(subscription.endpoint).host; } catch { return "unknown"; }
  })();

  const res = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "Content-Length": String(encryptedBody.byteLength),
      TTL: "300",
      Urgency: "high",
    },
    body: encryptedBody,
  });

  if (res.ok) {
    return { ok: true, status: res.status, endpointHost };
  }

  return {
    ok: false,
    status: res.status,
    endpointHost,
    expired: res.status === 404 || res.status === 410,
    error: `Push service (${endpointHost}) returned HTTP ${res.status}`,
  };
}
