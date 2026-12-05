// WebCrypto-only primitives shared by the Worker and the Node test runner.
const enc = new TextEncoder();
const PBKDF2_ITERATIONS = 100000; // Cloudflare Workers maximum.

export const bytesToHex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const hexToBytes = (h) => {
  if (typeof h !== "string" || h.length % 2 || /[^0-9a-f]/i.test(h)) throw Error("CRYPTO_BAD_HEX");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
};
export const b64url = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromB64 = (s) => {
  const t = String(s).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(t + "=".repeat((4 - (t.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const randomToken = (n = 32) => b64url(randomBytes(n));
export async function sha256Hex(input) {
  const data = typeof input === "string" ? enc.encode(input) : input;
  return bytesToHex(await crypto.subtle.digest("SHA-256", data));
}
export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = enc.encode(a), y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

// ---------------------------------------------------------------- passwords
export async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
  const salt = randomBytes(16);
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return `pbkdf2_sha256$${iterations}$${b64url(salt)}$${b64url(bits)}`;
}
export async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isSafeInteger(iterations) || iterations < 10000 || iterations > PBKDF2_ITERATIONS) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: fromB64(parts[2]), iterations }, key, 256);
  return timingSafeEqual(b64url(bits), parts[3]);
}
// A fixed dummy hash keeps response timing similar for unknown accounts.
let dummyHash;
export async function burnPasswordCheck(password) {
  dummyHash ??= await hashPassword("dummy-password-never-valid");
  await verifyPassword(password, dummyHash);
  return false;
}
export function passwordProblem(password, email = "") {
  if (typeof password !== "string") return "Password is required.";
  if (password.length < 12) return "Use at least 12 characters.";
  if (password.length > 256) return "Password is too long.";
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
  if (classes < 3) return "Mix at least three of: lowercase, uppercase, digits, symbols.";
  const local = String(email).split("@")[0].toLowerCase();
  if (local.length >= 4 && password.toLowerCase().includes(local)) return "Password must not contain your email name.";
  return null;
}

// ---------------------------------------------------------------- AES-GCM for secrets at rest
async function dataKey(env) {
  const raw = env.SAAS_ENCRYPTION_KEY;
  if (typeof raw !== "string") throw Error("SAAS_ENCRYPTION_KEY_MISSING");
  const bytes = fromB64(raw);
  if (bytes.length !== 32) throw Error("SAAS_ENCRYPTION_KEY_INVALID");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
export async function encryptSecret(env, plaintext, aad) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, await dataKey(env), enc.encode(plaintext));
  return `v1.${b64url(iv)}.${b64url(ct)}`;
}
export async function decryptSecret(env, stored, aad) {
  const [v, iv, ct] = String(stored).split(".");
  if (v !== "v1" || !iv || !ct) throw Error("SAAS_SECRET_FORMAT");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv), additionalData: enc.encode(aad) }, await dataKey(env), fromB64(ct));
  return new TextDecoder().decode(pt);
}
// Keyed hash for IPs and rate-limit scopes so raw addresses are never stored.
export async function keyedHash(env, value) {
  const secret = env.SAAS_ENCRYPTION_KEY || "";
  return hmacHex(enc.encode("oc-scope:" + secret), String(value));
}

// ---------------------------------------------------------------- HMAC
export async function hmacHex(secretBytes, message) {
  const key = await crypto.subtle.importKey("raw", secretBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(await crypto.subtle.sign("HMAC", key, typeof message === "string" ? enc.encode(message) : message));
}

// ---------------------------------------------------------------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s)
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(bytes) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch); if (i < 0) throw Error("CRYPTO_BAD_BASE32");
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
export const newTotpSecret = () => base32Encode(randomBytes(20));
export async function totpAt(secretB32, step) {
  const key = await crypto.subtle.importKey("raw", base32Decode(secretB32), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new Uint8Array(8); let x = step;
  for (let i = 7; i >= 0; i--) { msg[i] = x & 255; x = Math.floor(x / 256); }
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const o = h[19] & 15;
  const code = (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6;
  return String(code).padStart(6, "0");
}
/** Returns the matched time step (for replay prevention) or 0 when invalid. */
export async function verifyTotp(secretB32, code, lastStep = 0, now = Date.now()) {
  if (!/^\d{6}$/.test(String(code))) return 0;
  const current = Math.floor(now / 30000);
  for (const step of [current, current - 1, current + 1]) {
    if (step <= lastStep) continue;
    if (timingSafeEqual(await totpAt(secretB32, step), String(code))) return step;
  }
  return 0;
}
export const otpauthUri = (secret, email, issuer = "ONE CLICK SaaS") =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
