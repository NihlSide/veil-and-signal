// Tamper-evident session hash chain (SHA-256 via Web Crypto) and optional passphrase-derived HMAC-SHA256.
// Honest security note: A hash chain detects post-hoc edits to exported/stored logs, but CANNOT prevent
// edits. A passphrase or key stored on the same device provides weak authentication against someone
// with access to that device.

function getSubtle() {
  if (typeof globalThis !== "undefined" && globalThis.crypto && globalThis.crypto.subtle) {
    return globalThis.crypto.subtle;
  }
  throw new Error("Web Crypto subtle API unavailable (requires HTTPS or localhost).");
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Deterministic canonical JSON stringification (sorted keys recursively).
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export async function sha256Hex(text) {
  const subtle = getSubtle();
  const data = new TextEncoder().encode(text);
  const digest = await subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

async function deriveHmacKey(passphrase, saltHex) {
  const subtle = getSubtle();
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: enc.encode(saltHex),
      iterations: 100000,
      hash: "SHA-256",
    },
    baseKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"]
  );
}

export async function hmacSha256Hex(passphrase, saltHex, text) {
  const subtle = getSubtle();
  const key = await deriveHmacKey(passphrase, saltHex);
  const sig = await subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Build a tamper-evident hash-chained export bundle from a list of sessions.
 * Sessions are ordered chronologically (oldest first) for chaining.
 */
export async function buildSignedLogBundle(sessions, passphrase = "") {
  const ordered = [...sessions].sort(
    (a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
  );

  const chain = [];
  let prevHash = "GENESIS";

  for (let i = 0; i < ordered.length; i++) {
    const payload = ordered[i];
    const material = canonicalJson({ index: i, prevHash, payload });
    const hash = await sha256Hex(material);
    chain.push({
      index: i,
      prevHash,
      hash,
      session: payload,
    });
    prevHash = hash;
  }

  const headHash = prevHash;
  const bundle = {
    app: "veil-and-signal",
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    chainAlgorithm: "SHA-256",
    headHash,
    entries: chain,
    sessions: ordered, // Backward-compatible flat array for simple importers
  };

  if (passphrase && passphrase.trim().length > 0) {
    const salt = await sha256Hex(`veil-and-signal-hmac:${bundle.exportedAt}:${headHash}`);
    const hmac = await hmacSha256Hex(passphrase.trim(), salt, canonicalJson({ headHash, count: chain.length }));
    bundle.hmac = {
      algorithm: "PBKDF2-HMAC-SHA256",
      iterations: 100000,
      salt,
      signature: hmac,
    };
  }

  return bundle;
}

/**
 * Verify a tamper-evident hash-chained log bundle (and optional passphrase HMAC).
 */
export async function verifySignedLogBundle(bundle, passphrase = "") {
  if (!bundle || !Array.isArray(bundle.entries)) {
    return { valid: false, reason: "Missing entries array in bundle.", checkedCount: 0, hmacValid: null };
  }

  let expectedPrev = "GENESIS";
  for (let i = 0; i < bundle.entries.length; i++) {
    const entry = bundle.entries[i];
    if (entry.index !== i) {
      return { valid: false, reason: `Index mismatch at position ${i}`, checkedCount: i, hmacValid: null };
    }
    if (entry.prevHash !== expectedPrev) {
      return { valid: false, reason: `Broken prevHash link at entry ${i}`, checkedCount: i, hmacValid: null };
    }
    const material = canonicalJson({ index: i, prevHash: entry.prevHash, payload: entry.session });
    const recomputed = await sha256Hex(material);
    if (recomputed !== entry.hash) {
      return { valid: false, reason: `Hash mismatch (tampering detected) at entry ${i} (session ${entry.session?.id || "?"})`, checkedCount: i, hmacValid: null };
    }
    expectedPrev = entry.hash;
  }

  if (bundle.headHash !== expectedPrev) {
    return { valid: false, reason: "Head hash does not match final chain entry.", checkedCount: bundle.entries.length, hmacValid: null };
  }

  let hmacValid = null;
  if (bundle.hmac) {
    if (!passphrase || !passphrase.trim()) {
      hmacValid = "passphrase_required";
    } else {
      const recomputedHmac = await hmacSha256Hex(
        passphrase.trim(),
        bundle.hmac.salt,
        canonicalJson({ headHash: bundle.headHash, count: bundle.entries.length })
      );
      hmacValid = recomputedHmac === bundle.hmac.signature;
      if (!hmacValid) {
        return {
          valid: false,
          reason: "Hash chain intact, but HMAC signature failed (wrong passphrase or modified head).",
          checkedCount: bundle.entries.length,
          hmacValid: false,
        };
      }
    }
  }

  return {
    valid: true,
    reason: hmacValid === true
      ? `Verified ${bundle.entries.length} chained session(s) + HMAC signature.`
      : hmacValid === "passphrase_required"
        ? `Verified ${bundle.entries.length} chained session(s) (enter passphrase to verify HMAC).`
        : `Verified ${bundle.entries.length} chained session(s).`,
    checkedCount: bundle.entries.length,
    hmacValid,
  };
}
