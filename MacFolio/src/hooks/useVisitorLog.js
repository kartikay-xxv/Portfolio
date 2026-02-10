import { useEffect } from "react";

const VISITOR_ID_KEY = "macfolio_visitor_id";
const SESSION_KEY = "macfolio_active_session";
const VISITOR_DELAY_MS = 2500;
const FP_TIMEOUT_MS = 4000;

const FINGERPRINT_PUBLIC_KEY = import.meta.env.VITE_FINGERPRINT_PUBLIC_KEY || "";
const FINGERPRINT_REGION = import.meta.env.VITE_FINGERPRINT_REGION || "ap";
const THUMBMARK_API_KEY = import.meta.env.VITE_THUMBMARK_API_KEY || "";

export function getVisitorId() {
  try {
    let id = localStorage.getItem(VISITOR_ID_KEY);
    if (!id) {
      id =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `v_${crypto.randomUUID()}`
          : `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(VISITOR_ID_KEY, id);
    }
    return id;
  } catch {
    // Strict privacy browser blocking storage -> backend uses deterministic fallback hash
    return null;
  }
}

function setStoredVisitorId(id) {
  if (!id) return;
  try {
    localStorage.setItem(VISITOR_ID_KEY, id);
  } catch {
    // Ignore storage errors in strict browsers
  }
}

function cleanClientReferrer(ref) {
  if (!ref || ref.includes("__cf_chl_tk")) return null;
  try {
    const url = new URL(ref);
    if (url.hostname === window.location.hostname) return null;
    return ref;
  } catch {
    return null;
  }
}

function parseBrowserAndOS() {
  const ua = navigator.userAgent || "";
  const uaData = navigator.userAgentData;

  let browser = "Unknown";
  if (uaData?.brands?.length) {
    const picked =
      uaData.brands.find((b) => !/not.?a.?brand|chromium/i.test(b.brand)) ||
      uaData.brands[0];
    browser = `${picked.brand} ${picked.version}`.trim();
  } else if (/Edg\/([\d.]+)/.test(ua)) {
    browser = `Edge ${ua.match(/Edg\/([\d.]+)/)[1]}`;
  } else if (/OPR\/([\d.]+)/.test(ua)) {
    browser = `Opera ${ua.match(/OPR\/([\d.]+)/)[1]}`;
  } else if (/Chrome\/([\d.]+)/.test(ua)) {
    browser = `Chrome ${ua.match(/Chrome\/([\d.]+)/)[1]}`;
  } else if (/Firefox\/([\d.]+)/.test(ua)) {
    browser = `Firefox ${ua.match(/Firefox\/([\d.]+)/)[1]}`;
  } else if (/Safari\/([\d.]+)/.test(ua) && !/Chrome/.test(ua)) {
    const v = ua.match(/Version\/([\d.]+)/)?.[1] || "";
    browser = `Safari ${v}`.trim();
  }

  let os = uaData?.platform || "Unknown";
  if (os === "Unknown") {
    if (/Windows NT 10/i.test(ua)) os = "Windows";
    else if (/Windows/i.test(ua)) os = "Windows";
    else if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
    else if (/Android/i.test(ua)) os = "Android";
    else if (/Mac OS X/i.test(ua)) os = "macOS";
    else if (/Linux/i.test(ua)) os = "Linux";
  }

  const isMobile =
    typeof uaData?.mobile === "boolean"
      ? uaData.mobile
      : /Mobi|Android|iPhone|iPod/i.test(ua);

  const isTablet = /iPad|Tablet/i.test(ua);
  const deviceType = isTablet ? "tablet" : isMobile ? "mobile" : "desktop";

  return { browser, os, isMobile, deviceType };
}

export function collectClientMeta() {
  const params = new URLSearchParams(window.location.search);
  const { browser, os, isMobile, deviceType } = parseBrowserAndOS();

  const dpr = Number((window.devicePixelRatio || 1).toFixed(2));
  const screenWidth = window.screen?.width || 0;
  const screenHeight = window.screen?.height || 0;
  const physWidth = Math.round(screenWidth * dpr);
  const physHeight = Math.round(screenHeight * dpr);

  const viewportWidth = window.innerWidth || 0;
  const viewportHeight = window.innerHeight || 0;

  let clientTimezone = null;
  try {
    clientTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    // Ignore
  }

  const colorScheme = window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";

  return {
    refTag: params.get("ref") || null,
    utmSource: params.get("utm_source") || null,
    utmMedium: params.get("utm_medium") || null,
    utmCampaign: params.get("utm_campaign") || null,
    referrer: cleanClientReferrer(document.referrer),
    landingPath: `${window.location.pathname}${window.location.search}`,

    browser,
    os,
    deviceType,
    isMobile,
    screenWidth,
    viewportWidth,
    screenRes: `${physWidth}x${physHeight}`,
    viewportRes: `${viewportWidth}x${viewportHeight}`,
    dpr,

    language: navigator.language || null,
    languages: Array.isArray(navigator.languages) ? navigator.languages.join(", ") : null,
    clientTimezone,
    cpuCores: navigator.hardwareConcurrency || null,
    deviceMemory: navigator.deviceMemory || null,
    connectionType: navigator.connection?.effectiveType || null,
    colorScheme,
    webdriver: Boolean(navigator.webdriver),
  };
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

async function runStep3Fingerprint(step3) {
  if (!step3?.provider) return null;

  try {
    // Apple / Safari / iOS -> Fingerprint.com
    if (step3.provider === "fingerprint" && FINGERPRINT_PUBLIC_KEY) {
      const fpMod = await withTimeout(import("@fingerprint/agent"), FP_TIMEOUT_MS);
      const startFn = fpMod?.start || fpMod?.default?.start;
      if (!startFn) return null;

      const agent = await withTimeout(
        Promise.resolve(startFn({ apiKey: FINGERPRINT_PUBLIC_KEY, region: FINGERPRINT_REGION })),
        FP_TIMEOUT_MS
      );
      if (!agent?.get) return null;

      const result = await withTimeout(agent.get(), FP_TIMEOUT_MS);
      const id = result?.visitor_id || result?.visitorId;
      if (id) {
        return {
          fingerprintId: `fp_${id}`,
          fpProvider: "fingerprint",
          fpApiCalled: true,
          fpIsBot: false,
        };
      }
      return null;
    }

    // Windows / Android / Chrome -> ThumbmarkJS API
    if (step3.provider === "thumbmark" && THUMBMARK_API_KEY) {
      const tmMod = await withTimeout(import("@thumbmarkjs/thumbmarkjs"), FP_TIMEOUT_MS);
      const Thumbmark = tmMod?.Thumbmark || tmMod?.default?.Thumbmark;
      if (!Thumbmark) return null;

      const tm = new Thumbmark({ api_key: THUMBMARK_API_KEY, logging: false });
      const result = await withTimeout(tm.get(), FP_TIMEOUT_MS);
      if (result?.visitorId) {
        return {
          fingerprintId: `tm_${result.visitorId}`,
          fpProvider: "thumbmark",
          fpApiCalled: true,
          fpIsBot: Boolean(result?.info?.classification?.bot),
        };
      }
      return null;
    }
  } catch {
    // Adblocker / network failure -> fail gracefully and fall back to visitor_id
  }

  return null;
}

function loadSession() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSession(data) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(data));
  } catch {
    // Ignore in strict browsers
  }
}

export default function useVisitorLog() {
  useEffect(() => {
    // Skip logging on localhost dev server
    if (
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1"
    ) {
      return;
    }

    const client = collectClientMeta();
    const initialVisitorId = getVisitorId();
    const existing = loadSession();

    // Reuse session on refresh unless they arrived with a brand-new ?ref= tag
    const sameSession =
      existing &&
      existing.visitId &&
      (client.refTag === null || client.refTag === existing.refTag);

    let session = sameSession
      ? existing
      : {
          visitId: null,
          visitorId: initialVisitorId,
          visitorLogged: false,
          isBot: 0,
          knownVisitor: false,
          step3: null,
          refTag: client.refTag,
          startedAt: Date.now(),
          lastSentSec: 0,
        };

    let cancelled = false;
    let visitorTimer = null;

    const sendDuration = () => {
      if (!session.visitId && !session.visitorId) return;
      const totalSec = Math.max(0, Math.round((Date.now() - session.startedAt) / 1000));
      const deltaSec = Math.max(0, totalSec - (session.lastSentSec || 0));
      if (deltaSec <= 0) return;

      session.lastSentSec = totalSec;
      saveSession(session);

      const payload = JSON.stringify({
        action: "duration",
        visitId: session.visitId,
        visitorId: session.visitorId,
        durationSec: totalSec,
        deltaSec,
      });

      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/log", new Blob([payload], { type: "application/json" }));
      } else {
        fetch("/api/log", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true,
        }).catch(() => {});
      }
    };

    const scheduleVisitorLog = () => {
      if (session.visitorLogged || session.isBot === 1 || cancelled) return;

      visitorTimer = setTimeout(async () => {
        if (
          cancelled ||
          document.visibilityState === "hidden" ||
          session.visitorLogged ||
          session.isBot === 1
        ) {
          return;
        }

        // Only run Step 3 fingerprinting if Step 2 did NOT already recognize the visitor
        let fpData = null;
        if (!session.knownVisitor && session.step3) {
          fpData = await runStep3Fingerprint(session.step3);
          if (cancelled) return;
        }

        try {
          const res = await fetch("/api/log", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "visitor",
              visitId: session.visitId,
              visitorId: session.visitorId,
              fingerprintId: fpData?.fingerprintId || null,
              fpProvider: fpData?.fpProvider || null,
              fpApiCalled: Boolean(fpData?.fpApiCalled),
              fpIsBot: Boolean(fpData?.fpIsBot),
              client,
            }),
          });

          if (res.ok) {
            const data = await res.json();
            session.visitorLogged = true;
            if (data?.visitorId) {
              session.visitorId = data.visitorId;
              setStoredVisitorId(data.visitorId);
            }
            saveSession(session);
          }
        } catch {
          // Ignore network failures
        }
      }, VISITOR_DELAY_MS);
    };

    // 0s Instant Visit Log (only once per tab session)
    if (!sameSession) {
      fetch("/api/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "visit",
          visitorId: session.visitorId,
          client,
        }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled || !data) return;
          session.visitId = data.visitId ?? null;
          session.isBot = Number(data.isBot ?? 0);
          session.knownVisitor = Boolean(data.knownVisitor);
          session.step3 = data.step3 ?? null;
          if (data.visitorId) {
            session.visitorId = data.visitorId;
            setStoredVisitorId(data.visitorId);
          }
          saveSession(session);
          if (session.isBot === 0) {
            scheduleVisitorLog();
          }
        })
        .catch(() => {});
    } else if (!session.visitorLogged && session.isBot !== 1) {
      scheduleVisitorLog();
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        sendDuration();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", sendDuration);

    return () => {
      cancelled = true;
      if (visitorTimer) clearTimeout(visitorTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", sendDuration);
    };
  }, []);
}