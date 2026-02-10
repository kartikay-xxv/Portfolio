const CLOUD_ASNS = new Set([
  16509,  // Amazon AWS
  14618,  // Amazon AWS
  15169,  // Google Cloud / Googlebot
  396982, // Google Cloud
  8075,   // Microsoft Azure
  14061,  // DigitalOcean
  16276,  // OVH
  24940,  // Hetzner
  63949,  // Akamai / Linode
  20473,  // Vultr
  31898,  // Oracle Cloud
  45102,  // Alibaba Cloud
  132203, // Tencent Cloud
  13335,  // Cloudflare
  54113,  // Fastly
  12876,  // Scaleway
  51167,  // Contabo
  212238, // Datacamp / CDN77
  9009,   // M247
  39351,  // 31173 Services AB
  64286,  // LogicWeb
]);

const HOSTING_ISP_REGEX =
  /\b(hosting|datacenter|data\s*center|colocation|vps|dedicated|infrastructure|cloud|server|servers|proxy|vpn|compute|cdn)\b/i;

const HEADLESS_LINUX_RES = new Set([
  "800x600",
  "1024x768",
  "1280x1024",
  "1600x1200",
]);

const BOT_UA_REGEX =
  /bot|crawler|spider|headless|puppeteer|playwright|selenium|phantomjs|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|statuscake|curl|wget|python-requests|aiohttp|go-http-client|axios|node-fetch|facebookexternalhit|twitterbot|linkedinbot|whatsapp|slackbot|discordbot|telegrambot|applebot|bingpreview|ahrefs|semrush|mj12bot|dotbot|petalbot|yandex|bytespider|gptbot|claudebot|oai-searchbot/i;

export const VISITOR_COOKIE_NAME = "mf_vid";
export const MONTHLY_API_CAP = 950;

export function n(val) {
  return val === undefined || val === "" ? null : val;
}

export function currentMonthKey() {
  return new Date().toISOString().slice(0, 7); // e.g. "2026-12"
}

export function isAppleOrSafari(client = {}) {
  const os = String(client.os || "");
  const browser = String(client.browser || "");
  return (
    /^(iOS|macOS|iPadOS)$/i.test(os) ||
    /\bSafari\b/i.test(browser)
  );
}

export function cleanReferrer(referrer) {
  if (!referrer || typeof referrer !== "string") return null;
  if (referrer.includes("__cf_chl_tk")) return null;

  try {
    const url = new URL(referrer);
    const host = url.hostname.toLowerCase();
    if (host === "kartikay.dev" || host === "www.kartikay.dev") {
      return null;
    }
    return referrer;
  } catch {
    return null;
  }
}

export function getCookie(request, name) {
  const header = request.headers.get("cookie");
  if (!header) return null;

  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

export function buildVisitorCookie(visitorId) {
  return `${VISITOR_COOKIE_NAME}=${encodeURIComponent(visitorId)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`;
}

export function formatDuration(totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return `${h}h ${rm}m`;
}

export function shortTime(iso) {
  if (!iso) return "?";
  try {
    return new Date(iso).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return String(iso).slice(0, 16);
  }
}

export function extractCfMeta(request) {
  const cf = request.cf || {};
  const headers = request.headers;

  const ip =
    headers.get("cf-connecting-ip") ||
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    null;

  const ua = headers.get("user-agent") || "";

  return {
    ip,
    isp_org: cf.asOrganization || null,
    asn: typeof cf.asn === "number" ? cf.asn : cf.asn ? Number(cf.asn) : null,
    continent: cf.continent || null,
    country: cf.country || null,
    region: cf.region || null,
    city: cf.city || null,
    postal_code: cf.postalCode || null,
    latitude: cf.latitude ? String(cf.latitude) : null,
    longitude: cf.longitude ? String(cf.longitude) : null,
    cf_timezone: cf.timezone || null,
    cf_colo: cf.colo || null,
    http_protocol: cf.httpProtocol || null,
    tls_version: cf.tlsVersion || null,
    user_agent: ua || null,
  };
}

export function detectBot(cfMeta, client = {}) {
  const reasons = [];

  if (cfMeta.asn && CLOUD_ASNS.has(cfMeta.asn)) {
    reasons.push(`cloud_asn:${cfMeta.asn}`);
  } else if (cfMeta.isp_org && HOSTING_ISP_REGEX.test(cfMeta.isp_org)) {
    reasons.push("hosting_isp");
  }

  if (cfMeta.user_agent && BOT_UA_REGEX.test(cfMeta.user_agent)) {
    reasons.push("bot_ua");
  }

  if (client.browser && /^not.?a.?brand/i.test(String(client.browser).trim())) {
    reasons.push("spoofed_ua_brand");
  }

  if (client.webdriver === true) {
    reasons.push("webdriver");
  }

  if (
    client.screenWidth > 0 &&
    client.viewportWidth > 0 &&
    client.viewportWidth > client.screenWidth + 20
  ) {
    reasons.push("viewport_gt_screen");
  }

  if (client.screenRes === "0x0") {
    reasons.push("zero_screen");
  }

  if (
    client.os === "Linux" &&
    client.screenRes &&
    HEADLESS_LINUX_RES.has(client.screenRes)
  ) {
    reasons.push(`headless_linux_res:${client.screenRes}`);
  }

  if (!cfMeta.user_agent) {
    reasons.push("empty_ua");
  }

  return {
    isBot: reasons.length > 0 ? 1 : 0,
    botReason: reasons.length > 0 ? reasons.join(",") : null,
  };
}

export async function resolveVisitorId(clientVisitorId, cfMeta, client = {}, cookieVisitorId = null) {
  if (
    typeof cookieVisitorId === "string" &&
    cookieVisitorId.length >= 8 &&
    cookieVisitorId.length <= 80
  ) {
    return { visitorId: cookieVisitorId, idSource: "cookie" };
  }

  if (
    typeof clientVisitorId === "string" &&
    clientVisitorId.length >= 8 &&
    clientVisitorId.length <= 80
  ) {
    return { visitorId: clientVisitorId, idSource: "localStorage" };
  }

  const seed = `${cfMeta.ip || "noip"}|${client.os || "noos"}|${client.browser || "nobrowser"}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(seed)
  );
  const hashHex = Array.from(new Uint8Array(digest))
    .slice(0, 10)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return { visitorId: `fb_${hashHex}`, idSource: "fallback_hash" };
}

export async function sendDiscordWebhook(webhookUrl, embed) {
  if (!webhookUrl) return;

  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ embeds: [embed] }),
    });
  } catch {
    // Never break logging if Discord is temporarily unreachable
  }
}

function hexToBytes(hex) {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

export async function verifyDiscordSignature(request, rawBody, publicKeyHex) {
  const signatureHex = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  if (!signatureHex || !timestamp || !publicKeyHex) return false;

  const publicKeyBytes = hexToBytes(publicKeyHex);
  const signatureBytes = hexToBytes(signatureHex);
  if (!publicKeyBytes || !signatureBytes) return false;

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const message = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify("Ed25519", key, signatureBytes, message);
  } catch {
    return false;
  }
}