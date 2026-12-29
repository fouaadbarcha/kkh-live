import { createClient } from "npm:@supabase/supabase-js@2";

const encoder = new TextEncoder();
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-push-hook-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};
const allowedStatuses = new Set(["OPEN", "SLOW", "BLOCKED"]);
const allowedPushHostSuffixes = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com"
];
const recordSize = 4096;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function concatBytes(...values: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((length, value) => length + value.length, 0));
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.length;
  }
  return result;
}

async function hmacSha256(key: Uint8Array, value: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, value));
}

async function hkdfExpand(
  pseudorandomKey: Uint8Array,
  info: Uint8Array,
  length: number
): Promise<Uint8Array> {
  const output: Uint8Array[] = [];
  let previous = new Uint8Array();
  for (let counter = 1; output.reduce((size, part) => size + part.length, 0) < length; counter++) {
    previous = await hmacSha256(pseudorandomKey, concatBytes(previous, info, Uint8Array.of(counter)));
    output.push(previous);
  }
  return concatBytes(...output).slice(0, length);
}

async function encryptPayload(
  subscription: { p256dh: string; auth: string },
  payload: Uint8Array
): Promise<Uint8Array> {
  const subscriberPublicKey = fromBase64Url(subscription.p256dh);
  const authSecret = fromBase64Url(subscription.auth);
  if (subscriberPublicKey.length !== 65 || authSecret.length !== 16) {
    throw new Error("Push subscription contains invalid encryption keys");
  }

  const subscriberKey = await crypto.subtle.importKey(
    "raw",
    subscriberPublicKey,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const ephemeralKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const ephemeralPublicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", ephemeralKeys.publicKey)
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: subscriberKey },
      ephemeralKeys.privateKey,
      256
    )
  );

  const keyInfo = concatBytes(
    encoder.encode("WebPush: info\0"),
    subscriberPublicKey,
    ephemeralPublicKey
  );
  const inputKeyMaterial = await hkdfExpand(
    await hmacSha256(authSecret, sharedSecret),
    keyInfo,
    32
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, inputKeyMaterial);
  const contentKey = await hkdfExpand(prk, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpand(prk, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  const plaintext = concatBytes(payload, Uint8Array.of(2));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      aesKey,
      plaintext
    )
  );

  const header = new Uint8Array(21);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, recordSize);
  header[20] = ephemeralPublicKey.length;
  return concatBytes(header, ephemeralPublicKey, ciphertext);
}

async function createVapidToken(endpoint: URL, publicKey: string, privateKey: string, subject: string) {
  const publicBytes = fromBase64Url(publicKey);
  const privateBytes = fromBase64Url(privateKey);
  if (publicBytes.length !== 65 || privateBytes.length !== 32) {
    throw new Error("VAPID keys must be an uncompressed P-256 public key and a 32-byte private key");
  }

  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: toBase64Url(publicBytes.slice(1, 33)),
    y: toBase64Url(publicBytes.slice(33, 65)),
    d: toBase64Url(privateBytes),
    ext: true,
    key_ops: ["sign"]
  };
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const header = toBase64Url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = toBase64Url(encoder.encode(JSON.stringify({
    aud: endpoint.origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: subject
  })));
  const unsignedToken = `${header}.${claims}`;
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    encoder.encode(unsignedToken)
  ));
  return `${unsignedToken}.${toBase64Url(signature)}`;
}

async function sendWebPush(
  endpoint: string,
  keys: { p256dh: string; auth: string },
  payload: Uint8Array,
  publicKey: string,
  privateKey: string,
  subject: string
): Promise<Response> {
  const endpointUrl = new URL(endpoint);
  const allowedHost = allowedPushHostSuffixes.some((suffix) =>
    endpointUrl.hostname === suffix || endpointUrl.hostname.endsWith(`.${suffix}`)
  );
  if (
    endpointUrl.protocol !== "https:" ||
    endpointUrl.username ||
    endpointUrl.password ||
    endpointUrl.port ||
    !allowedHost
  ) {
    throw new Error("Push endpoint is not a supported HTTPS push service");
  }

  const body = await encryptPayload(keys, payload);
  const token = await createVapidToken(endpointUrl, publicKey, privateKey, subject);
  return fetch(endpointUrl, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${token}, k=${publicKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "60"
    },
    body,
    signal: AbortSignal.timeout(10_000)
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  if (request.method === "GET") {
    if (!publicKey) {
      return Response.json({ error: "Push notifications are not configured" }, {
        status: 503,
        headers: corsHeaders
      });
    }
    return Response.json({ publicKey }, { headers: corsHeaders });
  }

  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: corsHeaders });
  }

  const hookSecret = Deno.env.get("PUSH_HOOK_SECRET");
  if (!hookSecret || request.headers.get("x-push-hook-secret") !== hookSecret) {
    return Response.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT");
  if (!supabaseUrl || !serviceRoleKey || !publicKey || !privateKey || !subject) {
    return Response.json({ error: "Push notification secrets are not configured" }, {
      status: 503,
      headers: corsHeaders
    });
  }

  let event: {
    segmentId?: unknown;
    updatedAt?: unknown;
    status?: unknown;
    statusNote?: unknown;
  };
  try {
    event = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON" }, {
      status: 400,
      headers: corsHeaders
    });
  }
  if (
    typeof event.segmentId !== "string" ||
    typeof event.updatedAt !== "string" ||
    typeof event.status !== "string" ||
    typeof event.statusNote !== "string"
  ) {
    return Response.json({ error: "A complete published segment event is required" }, {
      status: 400,
      headers: corsHeaders
    });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  const { data: segment, error: segmentError } = await admin
    .from("segments")
    .select("id,name,status,status_note,updated_at")
    .eq("id", event.segmentId)
    .maybeSingle();
  if (segmentError) {
    console.error("Could not load the published road segment.", segmentError.message);
    return Response.json({ error: "Could not load the published road segment" }, {
      status: 500,
      headers: corsHeaders
    });
  }
  if (
    !segment ||
    Date.parse(segment.updated_at) !== Date.parse(event.updatedAt) ||
    segment.status !== event.status ||
    segment.status_note !== event.statusNote
  ) {
    return Response.json({ ignored: true, reason: "A newer road update exists" }, {
      headers: corsHeaders
    });
  }
  if (!allowedStatuses.has(segment.status)) {
    return Response.json({ ignored: true, reason: "The road status is not publishable" }, {
      headers: corsHeaders
    });
  }

  const { data: subscriptions, error: subscriptionsError } = await admin
    .from("push_subscriptions")
    .select("endpoint,p256dh,auth");
  if (subscriptionsError) {
    console.error("Could not load push subscriptions.", subscriptionsError.message);
    return Response.json({ error: "Could not load push subscriptions" }, {
      status: 500,
      headers: corsHeaders
    });
  }

  const payload = encoder.encode(JSON.stringify({
    segmentId: segment.id,
    segmentName: segment.name,
    status: segment.status,
    note: (segment.status_note || "").trim().slice(0, 180)
  }));
  let sent = 0;
  let expired = 0;
  let failed = 0;

  await Promise.all(subscriptions.map(async (subscription) => {
    try {
      const response = await sendWebPush(
        subscription.endpoint,
        subscription,
        payload,
        publicKey,
        privateKey,
        subject
      );
      if (response.status === 404 || response.status === 410) {
        const { error } = await admin
          .from("push_subscriptions")
          .delete()
          .eq("endpoint", subscription.endpoint);
        if (error) throw new Error(`Could not remove expired subscription: ${error.message}`);
        expired += 1;
      } else if (response.ok) {
        sent += 1;
      } else {
        failed += 1;
        console.error("Push provider rejected a notification.", response.status);
      }
    } catch (error) {
      failed += 1;
      console.error("Could not send a road alert.", error);
    }
  }));

  return Response.json({ sent, expired, failed }, { headers: corsHeaders });
});
