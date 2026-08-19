const textEncoder = new TextEncoder();

export function nowIso(): string {
  return new Date().toISOString();
}

function toBase64Url(bytes: ArrayBuffer | ArrayBufferView): string {
  const source = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const raw = String.fromCharCode(...source);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.length % 4 === 0 ? normalized : `${normalized}${"=".repeat(4 - (normalized.length % 4))}`;
  const decoded = atob(padded);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return bytes;
}

export async function sha256Hex(input: string): Promise<string> {
  const raw = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
  return Array.from(new Uint8Array(raw))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function randomCode(length = 8): Promise<string> {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789abcdefghijkmnpqrstuvwxyz";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) {
    out += chars[b % chars.length];
  }
  return out;
}

export async function generateLookupHash(code: string, pepper: string): Promise<string> {
  return sha256Hex(`${pepper || ""}:${code}`);
}

export async function signSession(secret: string, payload: Record<string, unknown>): Promise<string> {
  const plain = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(plain));
  return `${toBase64Url(new TextEncoder().encode(plain))}.${toBase64Url(signature)}`;
}

export async function verifySession(token: string, secret: string): Promise<Record<string, unknown> | null> {
  const [encodedPayload, signature] = token.split(".");
  if (!encodedPayload || !signature) return null;

  let payloadText = "";
  try {
    const decoded = fromBase64Url(encodedPayload);
    payloadText = new TextDecoder().decode(decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength));
  } catch {
    return null;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign("HMAC", key, textEncoder.encode(payloadText));
  const provided = fromBase64Url(signature);

  if (provided.length !== expected.byteLength) return null;
  const expectedBytes = new Uint8Array(expected);
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided[i] ^ expectedBytes[i];
  }
  if (diff !== 0) return null;

  try {
    return JSON.parse(payloadText) as Record<string, unknown>;
  } catch {
    return null;
  }
}
