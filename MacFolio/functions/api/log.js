import {
  n,
  VISITOR_COOKIE_NAME,
  MONTHLY_API_CAP,
  currentMonthKey,
  isAppleOrSafari,
  cleanReferrer,
  getCookie,
  buildVisitorCookie,
  formatDuration,
  extractCfMeta,
  detectBot,
  resolveVisitorId,
  sendDiscordWebhook,
} from "../_lib/analytics.js";

const JSON_HEADERS = { "Content-Type": "application/json" };

function jsonWithOptionalCookie(data, status = 200, cookieHeader = null) {
  const headers = new Headers(JSON_HEADERS);
  if (cookieHeader) {
    headers.set("Set-Cookie", cookieHeader);
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export async function onRequestGet({ env }) {
  try {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM visitors WHERE is_bot = 0"
    ).first();

    return new Response(
      JSON.stringify({ uniqueVisitors: Number(row?.count ?? 0) }),
      { status: 200, headers: JSON_HEADERS }
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ uniqueVisitors: 0, error: String(err?.message || err) }),
      { status: 500, headers: JSON_HEADERS }
    );
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  let body;
  try {
    const raw = await request.text();
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "Invalid JSON" }), {
      status: 400,
      headers: JSON_HEADERS,
    });
  }

  const action = body.action || "visit";
  const now = new Date().toISOString();
  const cookieVisitorId = getCookie(request, VISITOR_COOKIE_NAME);

  // ------------------------------------------------------------------
  // 1. DURATION UPDATE (beacon on tab hide / close)
  // ------------------------------------------------------------------
  if (action === "duration") {
    const visitId = Number(body.visitId);
    const durationSec = Math.max(0, Math.min(86400, Math.round(Number(body.durationSec) || 0)));
    const deltaSec = Math.max(0, Math.min(86400, Math.round(Number(body.deltaSec) || 0)));
    const visitorId =
      cookieVisitorId ||
      (typeof body.visitorId === "string" ? body.visitorId : null);

    try {
      const queries = [];

      if (Number.isInteger(visitId) && visitId > 0) {
        queries.push(
          env.DB.prepare(
            "UPDATE visits SET duration_sec = MAX(duration_sec, ?) WHERE id = ?"
          ).bind(durationSec, visitId)
        );
      }

      if (visitorId && deltaSec > 0) {
        queries.push(
          env.DB.prepare(
            "UPDATE visitors SET total_duration_sec = total_duration_sec + ?, last_seen = ? WHERE visitor_id = ?"
          ).bind(deltaSec, now, visitorId)
        );
      }

      if (queries.length > 0) {
        await env.DB.batch(queries);
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err?.message || err) }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  // Extract Cloudflare + client details
  const cfMeta = extractCfMeta(request);
  const client = body.client || {};
  const referrer = cleanReferrer(client.referrer);
  const { isBot, botReason } = detectBot(cfMeta, client);
  const { visitorId, idSource } = await resolveVisitorId(
    body.visitorId,
    cfMeta,
    client,
    cookieVisitorId
  );
  const location =
    [cfMeta.city, cfMeta.region, cfMeta.country].filter(Boolean).join(", ") || "Unknown";

  // ------------------------------------------------------------------
  // 2. INSTANT 0s VISIT LOG -> `visits` table + Discord `#visits`
  //    Also decides Step 2 (known) vs Step 3 (provider + quota check)
  // ------------------------------------------------------------------
  if (action === "visit") {
    try {
      const result = await env.DB.prepare(`
        INSERT INTO visits (
          visitor_id, id_source, visited_at, duration_sec, is_bot, bot_reason,
          ref_tag, utm_source, utm_medium, utm_campaign, referrer, landing_path,
          ip, isp_org, asn, continent, country, region, city, postal_code,
          latitude, longitude, cf_timezone, cf_colo, http_protocol, tls_version,
          browser, os, device_type, is_mobile, screen_res, viewport_res, dpr,
          language, languages, client_timezone, cpu_cores, device_memory,
          connection_type, color_scheme, user_agent
        ) VALUES (
          ?, ?, ?, 0, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?
        )
      `)
        .bind(
          visitorId, idSource, now, isBot, n(botReason),
          n(client.refTag), n(client.utmSource), n(client.utmMedium), n(client.utmCampaign), n(referrer), n(client.landingPath),
          n(cfMeta.ip), n(cfMeta.isp_org), n(cfMeta.asn), n(cfMeta.continent), n(cfMeta.country), n(cfMeta.region), n(cfMeta.city), n(cfMeta.postal_code),
          n(cfMeta.latitude), n(cfMeta.longitude), n(cfMeta.cf_timezone), n(cfMeta.cf_colo), n(cfMeta.http_protocol), n(cfMeta.tls_version),
          n(client.browser), n(client.os), n(client.deviceType), client.isMobile ? 1 : 0, n(client.screenRes), n(client.viewportRes), n(client.dpr),
          n(client.language), n(client.languages), n(client.clientTimezone), n(client.cpuCores), n(client.deviceMemory),
          n(client.connectionType), n(client.colorScheme), n(cfMeta.user_agent)
        )
        .run();

      const visitId = result?.meta?.last_row_id ?? null;

      const visitLines = [
        `📍 **Location:** ${location}`,
        `🌍 **IP:** \`${cfMeta.ip || "Unknown"}\``,
        `🌐 **ISP:** ${cfMeta.isp_org || "Unknown"}${cfMeta.asn ? ` (AS${cfMeta.asn})` : ""}`,
        `💻 **Device:** ${client.browser || "?"} on ${client.os || "?"} (${client.deviceType || "desktop"})`,
        `🖥 **Screen:** ${client.screenRes || "?"} | **Mode:** ${client.colorScheme || "?"}`,
        client.landingPath ? `📄 **Path:** \`${client.landingPath}\`` : null,
        client.refTag ? `🏷 **Ref Tag:** \`${client.refTag}\`` : null,
        referrer ? `🔗 **Referrer:** ${referrer}` : null,
        isBot ? `🤖 **Bot Reason:** \`${botReason}\`` : null,
      ].filter(Boolean);

      context.waitUntil(
        sendDiscordWebhook(env.DISCORD_WEBHOOK_VISITS, {
          title: isBot ? `🤖 Raw Visit #${visitId ?? "?"} (Bot)` : `🟢 Raw Visit #${visitId ?? "?"}`,
          description: visitLines.join("\n"),
          color: isBot ? 0x64748b : 0x22c55e,
          footer: { text: `ID: ${visitorId} (${idSource})` },
          timestamp: now,
        })
      );

      // Step 1: Drop bots immediately (0 Step 3 API calls, never touch `visitors`)
      if (isBot === 1) {
        return jsonWithOptionalCookie({
          ok: true,
          visitId,
          visitorId,
          idSource,
          isBot: 1,
          knownVisitor: false,
          step3: null,
        });
      }

      // Step 2: Check if visitor_id (cookie or localStorage) already exists in `visitors`
      let existing = null;
      const candidates = [cookieVisitorId, body.visitorId].filter(
        (v, idx, arr) => typeof v === "string" && v.length >= 8 && arr.indexOf(v) === idx
      );

      for (const candidate of candidates) {
        const row = await env.DB.prepare(
          "SELECT visitor_id FROM visitors WHERE visitor_id = ? AND is_bot = 0 LIMIT 1"
        )
          .bind(candidate)
          .first();
        if (row) {
          existing = row;
          break;
        }
      }

      if (existing) {
        return jsonWithOptionalCookie({
          ok: true,
          visitId,
          visitorId: existing.visitor_id,
          idSource: cookieVisitorId === existing.visitor_id ? "cookie" : idSource,
          isBot: 0,
          knownVisitor: true,
          step3: null,
        });
      }

      // Step 3 eligibility: Check monthly API quota for the matched device tier
      const provider = isAppleOrSafari(client) ? "fingerprint" : "thumbmark";
      const month = currentMonthKey();
      const quotaRow = await env.DB.prepare(
        "SELECT used_count FROM api_quota WHERE month = ? AND provider = ?"
      )
        .bind(month, provider)
        .first();

      const used = Number(quotaRow?.used_count ?? 0);
      const step3 = used < MONTHLY_API_CAP ? { provider } : null;

      return jsonWithOptionalCookie({
        ok: true,
        visitId,
        visitorId,
        idSource,
        isBot: 0,
        knownVisitor: false,
        step3,
      });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err?.message || err) }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  // ------------------------------------------------------------------
  // 3. DELAYED (2.5s) UNIQUE HUMAN VISITOR UPSERT -> `visitors` + `#visitors`
  //    Bots NEVER enter `visitors`.
  // ------------------------------------------------------------------
  if (action === "visitor") {
    try {
      const visitId = Number(body.visitId) || null;
      const fingerprintId =
        typeof body.fingerprintId === "string" && body.fingerprintId.length >= 6 && body.fingerprintId.length <= 120
          ? body.fingerprintId
          : null;
      const fpProvider =
        body.fpProvider === "fingerprint" || body.fpProvider === "thumbmark"
          ? body.fpProvider
          : null;
      const fpApiCalled = body.fpApiCalled === true;
      const fpIsBot = body.fpIsBot === true;

      // Track Step 3 monthly API call count whenever a provider was invoked
      if (fpApiCalled && fpProvider) {
        await env.DB.prepare(`
          INSERT INTO api_quota (month, provider, used_count)
          VALUES (?, ?, 1)
          ON CONFLICT(month, provider) DO UPDATE SET used_count = api_quota.used_count + 1
        `)
          .bind(currentMonthKey(), fpProvider)
          .run();
      }

      // Never insert bots into `visitors` (Step 1 static check or Step 3 Thumbmark bot signal)
      if (isBot === 1 || fpIsBot) {
        if (fpIsBot && visitId) {
          await env.DB.prepare(
            "UPDATE visits SET is_bot = 1, bot_reason = COALESCE(bot_reason, 'thumbmark_bot') WHERE id = ?"
          )
            .bind(visitId)
            .run();
        }
        return jsonWithOptionalCookie({
          ok: true,
          visitorId,
          isBot: 1,
          skippedVisitorsTable: true,
        });
      }

      // Step 2: Check cookie / localStorage visitor_id in `visitors`
      let existing = null;
      let matchMethod = null;
      const candidates = [cookieVisitorId, body.visitorId, visitorId].filter(
        (v, idx, arr) => typeof v === "string" && v.length >= 8 && arr.indexOf(v) === idx
      );

      for (const candidate of candidates) {
        const row = await env.DB.prepare(
          "SELECT id, visitor_id, unique_visitor_no, visit_count, total_duration_sec, gmail_email, fingerprint_id FROM visitors WHERE visitor_id = ? AND is_bot = 0 LIMIT 1"
        )
          .bind(candidate)
          .first();
        if (row) {
          existing = row;
          matchMethod = candidate === cookieVisitorId ? "cookie" : "localStorage";
          break;
        }
      }

      // Step 3: If Step 2 missed, try matching by `fingerprint_id`
      if (!existing && fingerprintId) {
        const fpMatch = await env.DB.prepare(
          "SELECT id, visitor_id, unique_visitor_no, visit_count, total_duration_sec, gmail_email, fingerprint_id FROM visitors WHERE fingerprint_id = ? AND is_bot = 0 LIMIT 1"
        )
          .bind(fingerprintId)
          .first();

        if (fpMatch) {
          existing = fpMatch;
          matchMethod = fpProvider === "fingerprint" ? "Fingerprint" : "ThumbmarkJS";
        }
      }

      const isReturning = Boolean(existing);
      const canonicalVisitorId = existing ? existing.visitor_id : visitorId;
      const finalIdSource = existing ? matchMethod : idSource;
      const newVisitCount = isReturning ? Number(existing.visit_count || 0) + 1 : 1;

      // If Step 3 matched an older visitor_id, re-link the 0s raw visit row to the canonical visitor_id
      if (existing && visitId && existing.visitor_id !== visitorId) {
        await env.DB.prepare(
          "UPDATE visits SET visitor_id = ?, id_source = ? WHERE id = ?"
        )
          .bind(canonicalVisitorId, finalIdSource, visitId)
          .run();
      }

      // Assign permanent sequential Unique Visitor No. for new human visitors
      let uniqueVisitorNo = existing?.unique_visitor_no ?? null;
      if (uniqueVisitorNo === null) {
        const maxRow = await env.DB.prepare(
          "SELECT COALESCE(MAX(unique_visitor_no), 0) AS maxNo FROM visitors WHERE is_bot = 0"
        ).first();
        uniqueVisitorNo = Number(maxRow?.maxNo ?? 0) + 1;
      }

      // Fetch previous visit duration (excluding current visit row)
      let prevVisitSec = 0;
      if (isReturning) {
        const prevVisit = visitId
          ? await env.DB.prepare(
              "SELECT duration_sec FROM visits WHERE visitor_id = ? AND id != ? ORDER BY id DESC LIMIT 1"
            )
              .bind(canonicalVisitorId, visitId)
              .first()
          : await env.DB.prepare(
              "SELECT duration_sec FROM visits WHERE visitor_id = ? ORDER BY id DESC LIMIT 1 OFFSET 1"
            )
              .bind(canonicalVisitorId)
              .first();
        prevVisitSec = Number(prevVisit?.duration_sec ?? 0);
      }

      const totalDurationSec = Number(existing?.total_duration_sec ?? 0);

      await env.DB.prepare(`
        INSERT INTO visitors (
          visitor_id, unique_visitor_no, fingerprint_id, fp_provider,
          id_source, is_bot, bot_reason, visit_count, total_duration_sec,
          first_seen, last_seen,
          first_ref_tag, last_ref_tag, first_referrer, last_referrer, last_landing_path,
          first_ip, last_ip, isp_org, asn, continent, country, region, city, postal_code,
          latitude, longitude, cf_timezone,
          browser, os, device_type, is_mobile, screen_res, viewport_res, dpr,
          language, languages, client_timezone, cpu_cores, device_memory,
          connection_type, color_scheme, user_agent
        ) VALUES (
          ?, ?, ?, ?,
          ?, 0, NULL, 1, 0,
          ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?
        )
        ON CONFLICT(visitor_id) DO UPDATE SET
          unique_visitor_no = COALESCE(visitors.unique_visitor_no, excluded.unique_visitor_no),
          fingerprint_id = COALESCE(visitors.fingerprint_id, excluded.fingerprint_id),
          fp_provider = COALESCE(visitors.fp_provider, excluded.fp_provider),
          visit_count = visitors.visit_count + 1,
          last_seen = excluded.last_seen,
          last_ref_tag = COALESCE(excluded.last_ref_tag, visitors.last_ref_tag),
          last_referrer = COALESCE(excluded.last_referrer, visitors.last_referrer),
          last_landing_path = excluded.last_landing_path,
          last_ip = excluded.last_ip,
          isp_org = COALESCE(excluded.isp_org, visitors.isp_org),
          asn = COALESCE(excluded.asn, visitors.asn),
          country = COALESCE(excluded.country, visitors.country),
          region = COALESCE(excluded.region, visitors.region),
          city = COALESCE(excluded.city, visitors.city),
          postal_code = COALESCE(excluded.postal_code, visitors.postal_code),
          browser = COALESCE(excluded.browser, visitors.browser),
          os = COALESCE(excluded.os, visitors.os),
          device_type = COALESCE(excluded.device_type, visitors.device_type),
          is_mobile = excluded.is_mobile,
          screen_res = COALESCE(excluded.screen_res, visitors.screen_res),
          viewport_res = COALESCE(excluded.viewport_res, visitors.viewport_res),
          dpr = COALESCE(excluded.dpr, visitors.dpr),
          connection_type = COALESCE(excluded.connection_type, visitors.connection_type),
          color_scheme = COALESCE(excluded.color_scheme, visitors.color_scheme),
          user_agent = COALESCE(excluded.user_agent, visitors.user_agent)
      `)
        .bind(
          canonicalVisitorId, uniqueVisitorNo, n(fingerprintId), n(fpProvider),
          finalIdSource,
          now, now,
          n(client.refTag), n(client.refTag), n(referrer), n(referrer), n(client.landingPath),
          n(cfMeta.ip), n(cfMeta.ip), n(cfMeta.isp_org), n(cfMeta.asn), n(cfMeta.continent), n(cfMeta.country), n(cfMeta.region), n(cfMeta.city), n(cfMeta.postal_code),
          n(cfMeta.latitude), n(cfMeta.longitude), n(cfMeta.cf_timezone),
          n(client.browser), n(client.os), n(client.deviceType), client.isMobile ? 1 : 0, n(client.screenRes), n(client.viewportRes), n(client.dpr),
          n(client.language), n(client.languages), n(client.clientTimezone), n(client.cpuCores), n(client.deviceMemory),
          n(client.connectionType), n(client.colorScheme), n(cfMeta.user_agent)
        )
        .run();

      const matchedViaStep3 =
        isReturning && (matchMethod === "Fingerprint" || matchMethod === "ThumbmarkJS");

      const lines = [
        `🆔 **Unique Visitor No:** ${uniqueVisitorNo}`,
        matchedViaStep3 ? `🔍 **Matched Via:** ${matchMethod} (Incognito / New Session)` : null,
        existing?.gmail_email ? `📧 **Known Gmail:** \`${existing.gmail_email}\`` : null,
        `📍 **Location:** ${location}`,
        `🌍 **IP:** \`${cfMeta.ip || "Unknown"}\``,
        `🌐 **ISP:** ${cfMeta.isp_org || "Unknown"}${cfMeta.asn ? ` (AS${cfMeta.asn})` : ""}`,
        `💻 **Device:** ${client.browser || "?"} on ${client.os || "?"} (${client.deviceType || "desktop"})`,
        `🖥 **Screen:** ${client.screenRes || "?"} | **Mode:** ${client.colorScheme || "?"}`,
        client.refTag ? `🏷 **Ref Tag:** \`${client.refTag}\`` : null,
        referrer ? `🔗 **Referrer:** ${referrer}` : null,
        isReturning ? `⏱ **Prev Time Spent:** ${formatDuration(prevVisitSec)}` : null,
        isReturning ? `⏳ **Total Time Spent:** ${formatDuration(totalDurationSec)}` : null,
      ].filter(Boolean);

      context.waitUntil(
        sendDiscordWebhook(env.DISCORD_WEBHOOK_VISITORS, {
          title: isReturning
            ? `🔁 Returning Visitor (Visit #${newVisitCount})`
            : `🟢 New Unique Visitor`,
          description: lines.join("\n"),
          color: isReturning ? 0x3b82f6 : 0x22c55e,
          footer: { text: `ID: ${canonicalVisitorId} (${finalIdSource})` },
          timestamp: now,
        })
      );

      return jsonWithOptionalCookie(
        {
          ok: true,
          visitorId: canonicalVisitorId,
          uniqueVisitorNo,
          isReturning,
          visitCount: newVisitCount,
          isBot: 0,
        },
        200,
        buildVisitorCookie(canonicalVisitorId)
      );
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: String(err?.message || err) }), {
        status: 500,
        headers: JSON_HEADERS,
      });
    }
  }

  return new Response(JSON.stringify({ ok: false, error: "Unknown action" }), {
    status: 400,
    headers: JSON_HEADERS,
  });
}