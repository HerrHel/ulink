// 本文件由 scripts/build-probe-pages.mjs 从 functions/api/read-page.ts 生成，请勿手改
// functions/_lib/probe-sign.ts
var PROBE_SIG_MAX_SKEW_MS = 6e4;
var PROBE_SECRET_MIN_LEN = 32;
var enc = new TextEncoder();
function toHex(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}
async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
}
function safeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function isProbeSecretUsable(secret) {
  return typeof secret === "string" && secret.trim().length >= PROBE_SECRET_MIN_LEN;
}
async function signProbe(secret, ts, url) {
  return hmacHex(secret, `${ts}
${url}`);
}
async function verifyProbeSignature(secret, url, tsRaw, sig, now = Date.now()) {
  if (!isProbeSecretUsable(secret)) return "not_configured";
  if (!tsRaw || !sig || !/^[0-9]{10,16}$/.test(tsRaw) || !/^[a-f0-9]{64}$/.test(sig)) return "missing";
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > PROBE_SIG_MAX_SKEW_MS) return "expired";
  const expected = await signProbe(secret, ts, url);
  return safeEqualHex(expected, sig) ? null : "bad_signature";
}
function readSignPayload(url) {
  return `read:${url}`;
}

// cloudbase/_shared/ssrf-guard.ts
var PRIVATE_LITERAL_HOSTS = /* @__PURE__ */ new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "metadata.google.internal",
  "metadata"
]);
function isPrivateIPv4(octets) {
  if (octets.length !== 4 || octets.some((o) => o < 0 || o > 255)) return false;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}
function isPrivateIPv6(hextets) {
  if (hextets.length !== 8) return false;
  const a = hextets[0];
  const b = hextets[1];
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true;
  if (hextets.every((h) => h === 0)) return true;
  if ((a & 65024) === 64512) return true;
  if ((a & 65472) === 65152) return true;
  if (a === 8193 && b === 3512) return true;
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 65535) {
    const ipv4 = [hextets[6] >> 8 & 255, hextets[6] & 255, hextets[7] >> 8 & 255, hextets[7] & 255];
    return isPrivateIPv4(ipv4);
  }
  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0) {
    const ipv4 = [hextets[6] >> 8 & 255, hextets[6] & 255, hextets[7] >> 8 & 255, hextets[7] & 255];
    return isPrivateIPv4(ipv4);
  }
  return false;
}
function parseIPv4Hostname(hostname) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (m) {
    const octets = m.slice(1).map(Number);
    if (octets.some((o) => Number.isNaN(o) || o > 255)) return null;
    return octets;
  }
  const mm = /^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.exec(hostname);
  if (mm) {
    const isHex = /^0x/i.test(hostname);
    const isOct = /^0[0-7]+$/i.test(hostname);
    const base = isHex ? 16 : isOct ? 8 : 10;
    const n = parseInt(hostname, base);
    if (Number.isNaN(n) || n < 0 || n > 4294967295) return null;
    return [n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255];
  }
  return null;
}
function parseIPv6Hostname(hostname) {
  let h = hostname.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h.includes(":")) return null;
  const parts = h.split("::");
  if (parts.length > 2) return null;
  function expandLastDottedQuad(segs2) {
    if (segs2.length === 0) return segs2;
    const last = segs2[segs2.length - 1];
    if (last.includes(".")) {
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(last);
      if (!m) return null;
      const octets = m.slice(1).map(Number);
      if (octets.some((o) => Number.isNaN(o) || o > 255)) return null;
      const hi = octets[0] << 8 | octets[1];
      const lo = octets[2] << 8 | octets[3];
      return [...segs2.slice(0, -1), hi.toString(16), lo.toString(16)];
    }
    return segs2;
  }
  if (parts.length === 2) {
    let left = parts[0] ? parts[0].split(":") : [];
    let right = parts[1] ? parts[1].split(":") : [];
    left = expandLastDottedQuad(left);
    right = expandLastDottedQuad(right);
    if (left === null || right === null) return null;
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    h = [...left, ...Array(fill).fill("0"), ...right].join(":");
  } else {
    const segs2 = expandLastDottedQuad(parts[0].split(":"));
    if (segs2 === null) return null;
    h = segs2.join(":");
  }
  const segs = h.split(":");
  if (segs.length !== 8) return null;
  const hextets = segs.map((s) => {
    const v = parseInt(s, 16);
    return Number.isNaN(v) || v < 0 || v > 65535 ? null : v;
  });
  if (hextets.some((x) => x === null)) return null;
  return hextets;
}
function isPrivateHost(hostname) {
  let lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) lower = lower.slice(1, -1);
  if (PRIVATE_LITERAL_HOSTS.has(lower)) return true;
  const ipv4 = parseIPv4Hostname(lower);
  if (ipv4) return isPrivateIPv4(ipv4);
  const ipv6 = parseIPv6Hostname(lower);
  if (ipv6) return isPrivateIPv6(ipv6);
  return false;
}

// functions/_lib/probe-read.ts
var MAX_URL_LENGTH = 2048;
var MAX_TEXT_CHARS = 1e5;
var DEFAULT_TIMEOUT_MS = 28e3;
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}
function parseTarget(raw) {
  if (!raw || raw.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || isPrivateHost(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}
async function handleRead(request, opts) {
  if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  const q = new URL(request.url).searchParams;
  const raw = q.get("url") || "";
  const failure = await verifyProbeSignature(opts.signatureSecret, readSignPayload(raw), q.get("ts"), q.get("sig"));
  if (failure) return json({ error: "forbidden" }, 403);
  const target = parseTarget(raw);
  if (!target) return json({ error: "invalid_url" }, 400);
  try {
    const res = await (opts.fetchImpl ?? fetch)("https://r.jina.ai/" + target.href, {
      headers: {
        Accept: "text/markdown, text/plain, */*",
        "X-No-Cache": "true",
        ...opts.jinaApiKey ? { Authorization: `Bearer ${opts.jinaApiKey}` } : {}
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    });
    if (!res.ok) return json({ ok: false, status: res.status });
    return json({ ok: true, text: (await res.text()).slice(0, MAX_TEXT_CHARS) });
  } catch {
    return json({ ok: false, status: 0 });
  }
}

// functions/api/read-page.ts
async function onRequest(context) {
  return handleRead(context.request, {
    signatureSecret: context.env?.PROBE_SHARED_SECRET ?? "",
    jinaApiKey: context.env?.JINA_API_KEY
  });
}
export {
  onRequest
};
