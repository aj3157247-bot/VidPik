/**
 * Cloudflare Pages Advanced Mode Worker
 * Public, directly accessible Aparat videos only.
 * Static files are served through env.ASSETS.
 */
const API_BASE = "https://www.aparat.com/api/fa/v1/video/video/show/videohash/";
const ALLOWED_PAGE_HOSTS = new Set(["aparat.com", "www.aparat.com", "m.aparat.com"]);
const ALLOWED_MEDIA_HOST_RE = /(^|\.)(asset|cdn)\.aparat\.(com|ir)$/i;
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}
function getVideoId(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error("لینک معتبر نیست."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("فقط لینک HTTP/HTTPS پذیرفته می‌شود.");
  if (!ALLOWED_PAGE_HOSTS.has(url.hostname.toLowerCase())) throw new Error("لطفاً فقط لینک‌های دامنه aparat.com را وارد کن.");
  const parts = url.pathname.split("/").filter(Boolean);
  let id = "";
  if (parts[0] === "v" && parts[1]) id = parts[1];
  else if (parts[0] === "video" && parts[1] === "video" && parts[2] === "embed" && parts[3] === "videohash" && parts[4]) id = parts[4];
  else if (parts[0] === "shorts" && parts[1]) id = parts[1];
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(id)) throw new Error("فرمت لینک پشتیبانی نمی‌شود. لینک یک ویدیوی آپارات با قالب /v/شناسه وارد کن.");
  return id;
}
const MEDIA_HOST_SUFFIXES = ["aparat.com", "aparat.ir", "aparat.cloud", "aparatcdn.com", "aparatcdn.ir"];
const FETCH_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const HLS_RE = /\.m3u8(\?|#|$)/i;
function hostAllowed(host) {
  host = String(host || "").toLowerCase();
  return MEDIA_HOST_SUFFIXES.some(sfx => host === sfx || host.endsWith("." + sfx));
}
function safeMediaUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && hostAllowed(u.hostname);
  } catch { return false; }
}
function normalizeDownloads(attrs) {
  const candidates = [];
  const seen = new Set();
  const add = (raw, quality, type) => {
    if (typeof raw !== "string") return;
    raw = raw.trim().replace(/^http:\/\//i, "https://");
    if (!safeMediaUrl(raw) || seen.has(raw)) return;
    seen.add(raw);
    const kind = HLS_RE.test(raw) || /mpegurl/i.test(String(type || "")) ? "hls" : "file";
    let q = String(quality || "کیفیت موجود").slice(0, 80);
    if (/^\d{3,4}$/.test(q)) q += "p";
    if (q.toLowerCase() === "hls") q = "HLS (خودکار)";
    if (q === "کیفیت موجود") {
      const guess = raw.match(/(\d{3,4})p(?![a-z])/i);
      if (guess) q = guess[1] + "p";
    }
    candidates.push({ quality: q, url: raw, type: String(type || "").slice(0, 100), kind });
  };
  const walk = (value, fallback = "کیفیت موجود", depth = 0) => {
    if (depth > 6 || value == null) return;
    if (typeof value === "string") { add(value, fallback); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item, fallback, depth + 1); return; }
    if (typeof value !== "object") return;
    const quality = value.profile || value.quality || value.label || value.resolution || value.height || value.name || fallback;
    const type = value.type || value.mime_type || value.mimeType || "";
    for (const key of ["url", "src", "file", "link", "file_link", "download_url", "hls_link", "hlsLink", "hls_url", "hls", "m3u8", "mp4", "video_url"]) {
      if (typeof value[key] === "string") add(value[key], quality, type);
    }
    for (const key of ["urls", "files", "sources", "streams", "items", "links", "qualities"]) {
      if (value[key] != null) walk(value[key], quality, depth + 1);
    }
  };
  for (const key of ["file_link_all", "file_link", "download_link", "download_links", "multiSRC", "multi_src", "multiSrc", "sources", "streams", "qualities", "files", "hls_link", "hlsLink", "hls", "playlist"]) {
    if (attrs && attrs[key] != null) walk(attrs[key], attrs.profile || "کیفیت موجود");
  }
  return candidates.slice(0, 40);
}
function qualityNumber(q) {
  return Number((String(q).match(/\d{3,4}/) || [0])[0]);
}
function sortDownloads(list) {
  return list.sort((a, b) => {
    const diff = qualityNumber(b.quality) - qualityNumber(a.quality);
    if (diff) return diff;
    if (a.kind !== b.kind) return a.kind === "file" ? -1 : 1;
    return 0;
  });
}
async function fetchPlaylist(url) {
  const response = await fetch(url, {
    headers: {
      "accept": "*/*",
      "origin": "https://www.aparat.com",
      "referer": "https://www.aparat.com/",
      "user-agent": FETCH_UA
    },
    redirect: "follow"
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  const text = await response.text();
  if (!text.includes("#EXTM3U")) throw new Error("not-a-playlist");
  return { text, url: response.url || url };
}
// Expands an HLS master playlist into one entry per quality (e.g. 1080p / 720p / 480p).
async function expandHls(items) {
  const out = [];
  const masters = [];
  const seen = new Set();
  const push = item => { if (!seen.has(item.url)) { seen.add(item.url); out.push(item); } };
  for (const item of items) {
    if (item.kind !== "hls") { push(item); continue; }
    try {
      const { text, url } = await fetchPlaylist(item.url);
      if (!/#EXT-X-STREAM-INF/.test(text)) { push(item); masters.push(item); continue; }
      masters.push({ ...item, quality: "خودکار", url: item.url });
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
        let next = "";
        for (let j = i + 1; j < lines.length; j++) {
          const candidate = lines[j].trim();
          if (candidate && !candidate.startsWith("#")) { next = candidate; break; }
        }
        if (!next) continue;
        const res = line.match(/RESOLUTION=(\d+)x(\d+)/i) || [];
        const bw = Number((line.match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
        const h = Number(res[2] || 0);
        let abs = "";
        try { const u = new URL(next, url); if (u.protocol === "http:") u.protocol = "https:"; abs = u.href; } catch { continue; }
        if (!safeMediaUrl(abs)) continue;
        push({
          quality: (h ? h + "p" : (bw ? Math.round(bw / 1000) + "kbps" : "HLS")) + " · HLS",
          url: abs,
          type: "application/vnd.apple.mpegurl",
          kind: "hls"
        });
      }
    } catch (_) { push(item); masters.push(item); }
  }
  return { downloads: out, masters };
}
// Fallback when Aparat's JSON API refuses us: read media URLs out of the public page / embed player HTML.
async function scrapeAparat(id) {
  const pages = [
    "https://www.aparat.com/v/" + encodeURIComponent(id),
    "https://www.aparat.com/video/video/embed/videohash/" + encodeURIComponent(id) + "/vt/frame"
  ];
  const found = [];
  let title = "";
  for (const page of pages) {
    try {
      const response = await fetch(page, {
        headers: {
          "accept": "text/html,application/xhtml+xml,*/*;q=0.8",
          "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
          "referer": "https://www.aparat.com/",
          "user-agent": FETCH_UA
        },
        redirect: "follow"
      });
      if (!response.ok) continue;
      let html = await response.text();
      html = html.replace(/\\u002[Ff]/g, "/").replace(/\\\//g, "/").replace(/&amp;/g, "&");
      if (!title) {
        const m = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) || html.match(/<title>([^<]+)/i);
        if (m) title = m[1].replace(/\s*[|\-–]\s*آپارات.*$/, "").trim();
      }
      const re = /https?:\/\/[^"'\s<>\\]+?\.(?:m3u8|mp4)(?:\?[^"'\s<>\\]*)?/gi;
      for (const m of html.matchAll(re)) found.push(m[0]);
    } catch (_) {}
  }
  return { title, urls: [...new Set(found)] };
}
const MOBILE_UA = "Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Aparat answers some datacenter requests with 404/403 even for existing videos, so we try several endpoints and
// browser identities before giving up, and keep a log so /api/aparat-debug can show what really happened.
async function aparatFetchAttempts(id, log) {
  const enc = encodeURIComponent(id);
  const endpoints = [API_BASE + enc, "https://www.aparat.com/etc/api/video/videohash/" + enc];
  const variants = [
    { name: "desktop", ua: FETCH_UA, origin: true },
    { name: "mobile", ua: MOBILE_UA, origin: false }
  ];
  let metaOnly = null;
  for (const variant of variants) for (const endpoint of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const headers = { "accept": "application/json, text/plain, */*", "accept-language": "fa-IR,fa;q=0.9,en;q=0.8", "referer": "https://www.aparat.com/", "user-agent": variant.ua };
        if (variant.origin) headers.origin = "https://www.aparat.com";
        const response = await fetch(endpoint, { headers, redirect: "follow" });
        if (log) log.push({ endpoint: endpoint.replace(/videohash\/.*/, "videohash/…"), agent: variant.name, status: response.status });
        if (response.ok) {
          const body = await response.json().catch(() => null);
          const attrs = body?.data?.attributes || body?.data || body?.attributes || body?.video?.attributes || body?.video || null;
          if (attrs && typeof attrs === "object") { if (normalizeDownloads(attrs).length) return attrs; metaOnly = metaOnly || attrs; }
          break;
        }
        if (![403, 429, 500, 502, 503, 504].includes(response.status)) break;
        await sleep(250);
      } catch { if (log) log.push({ endpoint: endpoint.replace(/videohash\/.*/, "videohash/…"), agent: variant.name, error: "network" }); await sleep(200); }
    }
  }
  return metaOnly;
}
async function buildAparatResult(id, attrs, allowScrape) {
  const embedUrl = "https://www.aparat.com/video/video/embed/videohash/" + encodeURIComponent(id) + "/vt/frame";
  let downloads = attrs ? normalizeDownloads(attrs) : [];
  let scrapedTitle = "";
  if (!downloads.length && allowScrape) {
    const scraped = await scrapeAparat(id);
    scrapedTitle = scraped.title;
    downloads = normalizeDownloads({ sources: scraped.urls });
  }
  const expanded = await expandHls(downloads);
  downloads = sortDownloads(expanded.downloads);
  const mediaSources = []; const seenSrc = new Set();
  for (const item of [...expanded.masters, ...downloads]) { if (!seenSrc.has(item.url)) { seenSrc.add(item.url); mediaSources.push(item); } }
  const title = String((attrs && (attrs.title || attrs.name)) || scrapedTitle || "ویدیوی آپارات").slice(0, 300);
  const uploader = attrs ? (attrs.username || attrs.sender_name || attrs.owner?.name || attrs.uploader?.name || "") : "";
  const thumbnail = attrs ? (attrs.big_poster || attrs.small_poster || attrs.poster || attrs.thumbnail || "") : "";
  let safeThumbnail = "";
  try { const t = new URL(thumbnail); if (t.protocol === "https:" && hostAllowed(t.hostname)) safeThumbnail = t.href; } catch {}
  const unverified = !attrs && !downloads.length;
  return {
    title, uploader: String(uploader).slice(0, 150), thumbnail: safeThumbnail, downloads, mediaSources, downloadAllowed: downloads.length > 0, embedUrl, unverified,
    warning: downloads.length ? "" : (unverified ? "اطلاعات این ویدیو از سرور ما دریافت نشد؛ پخش‌کنندهٔ رسمی آپارات فعال است." : "پخش‌کنندهٔ رسمی در دسترس است، اما لینک دانلود مستقیم دریافت نشد.")
  };
}
async function resolveAparat(raw) {
  const id = getVideoId(raw);
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = cache ? new Request("https://vidpik-cache.invalid/aparat/" + encodeURIComponent(id)) : null;
  if (cache) { try { const hit = await cache.match(cacheKey); if (hit) return await hit.json(); } catch {} }
  const attrs = await aparatFetchAttempts(id, null);
  const result = await buildAparatResult(id, attrs, true);
  if (cache && result.downloads.length) { try { await cache.put(cacheKey, new Response(JSON.stringify(result), { headers: { "content-type": "application/json", "cache-control": "max-age=600" } })); } catch {} }
  return result;
}
// Returns "ok" | "missing" | "unknown". "unknown" means we could not verify, so callers must NOT hide the video.
const GENERIC_TITLE_RE = /^\s*آپارات\s*[-–|]\s*سرویس اشتراک ویدیو\s*$/;
async function checkVideo(id) {
  const headers = {
    "accept": "text/html,application/json;q=0.9,*/*;q=0.8",
    "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
    "referer": "https://www.aparat.com/",
    "user-agent": FETCH_UA
  };
  let pageSaysMissing = false;
  try {
    const r = await fetch("https://www.aparat.com/v/" + encodeURIComponent(id), { headers, redirect: "follow" });
    if (r.status === 404 || r.status === 410) pageSaysMissing = true;
    else if (r.ok) {
      const t = await r.text();
      if (/صفحه\s*مورد\s*نظر\s*شما\s*پیدا\s*نشد|خطای\s*(404|۴۰۴)/.test(t)) pageSaysMissing = true;
      else {
        const m = t.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i) || t.match(/<title>([^<]+)/i);
        if (m && !GENERIC_TITLE_RE.test(m[1])) return "ok";
      }
    }
  } catch (_) {}
  // The page alone is not trusted: a video is "missing" only when Aparat's API ALSO says so.
  try {
    const r = await fetch(API_BASE + encodeURIComponent(id), { headers, redirect: "follow" });
    if (r.ok) {
      const j = await r.json().catch(() => null);
      if (j && (j.data || j.video)) return "ok";
    } else if (r.status === 404 && pageSaysMissing) return "missing";
  } catch (_) {}
  return "unknown";
}
function rewritePlaylist(text, baseUrl) {
  const proxy = ref => {
    const u = new URL(ref, baseUrl);
    if (u.protocol === "http:") u.protocol = "https:";
    return "/api/stream?url=" + encodeURIComponent(u.href);
  };
  return text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    try {
      if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + proxy(u) + '"');
      return proxy(t);
    } catch { return line; }
  }).join("\n");
}

// ---- VidPik analytics + admin API (Cloudflare D1) ----
const encoder = new TextEncoder();
function b64url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
function fromB64url(value) {
  const s = value.replace(/-/g,"+").replace(/_/g,"/");
  const raw = atob(s + "=".repeat((4-s.length%4)%4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
async function hmac(secret, value) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign","verify"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}
async function issueAdminToken(env) {
  const payload = b64url(encoder.encode(JSON.stringify({role:"admin",exp:Date.now()+12*60*60*1000})));
  const sig = b64url(await hmac(env.VIDPIK_ADMIN_SECRET, payload));
  return payload + "." + sig;
}
async function validAdmin(request, env) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || !env.VIDPIK_ADMIN_SECRET) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  try {
    const expected = await hmac(env.VIDPIK_ADMIN_SECRET, parts[0]);
    const actual = fromB64url(parts[1]);
    if (expected.length !== actual.length) return false;
    let diff = 0; for (let i=0;i<expected.length;i++) diff |= expected[i]^actual[i];
    if (diff) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
    return payload.role === "admin" && payload.exp > Date.now();
  } catch { return false; }
}
function getDb(env) { return env.DB || env.VIDPIK_DB || null; }
async function recordEvent(env, type, request, extra={}) {
  const db = getDb(env); if (!db) return;
  try {
    const url = new URL(request.url);
    const ua = request.headers.get("user-agent") || "";
    const device = /mobile|android|iphone/i.test(ua) ? "موبایل" : /ipad|tablet/i.test(ua) ? "تبلت" : "دسکتاپ";
    const ref = request.headers.get("referer") || "";
    let refHost = "";
    try { refHost = ref ? new URL(ref).hostname.replace(/^www\./,"") : "مستقیم"; } catch {}
    const country = request.cf?.country || "نامشخص";
    const session = (request.headers.get("x-vidpik-session") || "").slice(0,80) || "anonymous";
    await db.prepare("INSERT INTO analytics_events (event_type,page,query_text,referrer,referrer_host,country,device,session_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(String(type).slice(0,40), String(extra.page||url.pathname).slice(0,200), String(type.startsWith("download_") && extra.downloadId ? JSON.stringify({id:String(extra.downloadId).slice(0,80),title:String(extra.title||"").slice(0,180),quality:String(extra.quality||"").slice(0,60),provider:String(extra.provider||"").slice(0,40)}) : (extra.query||"")).slice(0,400), ref.slice(0,500), refHost.slice(0,120), String(country).slice(0,8), device, session, new Date().toISOString()).run();
  } catch (e) { /* analytics must never interrupt the public product */ }
}
function adminCorsHeaders(request, env) {
  const origin = request.headers.get("origin") || "";
  const allowed = String(env.VIDPIK_ADMIN_ORIGIN || "https://vidpik-admin.pages.dev").replace(/\/$/, "");
  const headers = new Headers({
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Vidpik-Session",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Vidpik-Session",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  });
  if (origin === allowed) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}
function withAdminCors(response, request, env) {
  const headers = new Headers(response.headers);
  for (const [key, value] of adminCorsHeaders(request, env)) headers.set(key, value);
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
}

/* ===================== Admin API ===================== */
const AD_PLACEMENTS = ["start", "search_feed", "result", "downloads"];
const FEEDBACK_STATUSES = ["new", "answered", "archived"];
async function safeEqualText(env, a, b) {
  const [x, y] = await Promise.all([hmac(env.VIDPIK_ADMIN_SECRET, "pw:" + a), hmac(env.VIDPIK_ADMIN_SECRET, "pw:" + b)]);
  if (x.length !== y.length) return false;
  let diff = 0; for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
const isoAgo = ms => new Date(Date.now() - ms).toISOString();
const csvCell = v => { const t = String(v ?? "").replace(/\r?\n/g, " "); return /[",]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
function csvResponse(name, header, rows) {
  const body = "\ufeff" + [header.join(","), ...rows.map(r => header.map(h => csvCell(r[h])).join(","))].join("\n");
  return new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` } });
}
async function probeSite(label, target) {
  const t0 = Date.now(); const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(target, { headers: { "user-agent": FETCH_UA, "accept": "text/html,*/*" }, signal: ctl.signal, redirect: "follow" });
    try { await r.body?.cancel(); } catch {}
    return { key: label, ok: r.status < 500 && r.status !== 403, detail: "HTTP " + r.status + " · " + (Date.now() - t0) + " میلی‌ثانیه" };
  } catch { return { key: label, ok: false, detail: "پاسخی دریافت نشد" }; }
  finally { clearTimeout(timer); }
}
function tokenInfo(request) {
  try { const token = (request.headers.get("authorization") || "").slice(7); return JSON.parse(new TextDecoder().decode(fromB64url(token.split(".")[0]))); } catch { return {}; }
}
/* ===================== Sponsored apps (ads for other developers' apps) ===================== */
const SP_APK_MAX = 50 * 1024 * 1024;
let spTableReady = false;
let spCache = { at: 0, value: [] };
async function ensureSponsoredTable(env) {
  if (spTableReady) return;
  const db = getDb(env);
  if (!db) return;
  try {
    await db.prepare("CREATE TABLE IF NOT EXISTS sponsored_apps (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, developer TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', icon_url TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'store', store_url TEXT NOT NULL DEFAULT '', package_name TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', apk_key TEXT NOT NULL DEFAULT '', apk_size INTEGER NOT NULL DEFAULT 0, apk_sha256 TEXT NOT NULL DEFAULT '', apk_uploaded_at TEXT NOT NULL DEFAULT '', reviewed INTEGER NOT NULL DEFAULT 0, button_text TEXT NOT NULL DEFAULT 'همین حالا نصب کنید', price_per_click INTEGER NOT NULL DEFAULT 0, daily_click_cap INTEGER NOT NULL DEFAULT 0, placements TEXT NOT NULL DEFAULT '[]', start_day TEXT NOT NULL DEFAULT '', end_day TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
    spTableReady = true;
  } catch {}
}
function spPackageFromPlayUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:" || u.hostname !== "play.google.com" || !/^\/store\/apps\/details\/?$/.test(u.pathname)) return null;
    const id = u.searchParams.get("id") || "";
    return /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(id) ? id : null;
  } catch { return null; }
}
function spClean(b) {
  const t = (v, n) => String(v ?? "").trim().slice(0, n);
  const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "";
  const num = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
  const kind = b.kind === "apk" ? "apk" : "store";
  const c = { name: t(b.name, 60), developer: t(b.developer, 80), contact: t(b.contact, 120), description: t(b.description, 160), icon_url: t(b.icon_url, 500), kind, store_url: "", package_name: "", version: t(b.version, 30), reviewed: b.reviewed ? 1 : 0, button_text: t(b.button_text, 30) || "همین حالا نصب کنید", price_per_click: num(b.price_per_click, 10000000), daily_click_cap: num(b.daily_click_cap, 1000000), start_day: day(b.start_day), end_day: day(b.end_day), enabled: b.enabled ? 1 : 0 };
  if (!c.name) return { error: "نام اپلیکیشن را وارد کن." };
  if (c.icon_url) { try { const u = new URL(c.icon_url); if (!/^https?:$/.test(u.protocol)) throw 0; } catch { return { error: "آدرس آیکون باید با http:// یا https:// شروع شود." }; } }
  if (c.start_day && c.end_day && c.start_day > c.end_day) return { error: "تاریخ پایان قبل از تاریخ شروع است." };
  const pl = Array.isArray(b.placements) ? b.placements.filter(p => AD_PLACEMENTS.includes(p)) : [];
  c.placements = JSON.stringify(pl.length ? pl : AD_PLACEMENTS);
  if (kind === "store") {
    const pkg = spPackageFromPlayUrl(b.store_url);
    if (pkg) { c.package_name = pkg; c.store_url = "https://play.google.com/store/apps/details?id=" + encodeURIComponent(pkg); }
    else if (String(b.store_url || "").trim() || c.enabled) return { error: "لینک باید از گوگل پلی باشد؛ مثل https://play.google.com/store/apps/details?id=com.example.app" };
  }
  return { value: c };
}
function spHasBytes(u8, text) {
  const n = text.length, first = text.charCodeAt(0);
  outer: for (let i = 0, end = u8.length - n; i <= end; i++) {
    if (u8[i] !== first) continue;
    for (let j = 1; j < n; j++) if (u8[i + j] !== text.charCodeAt(j)) continue outer;
    return true;
  }
  return false;
}
function spCheckApk(u8) {
  if (!(u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04)) return "این فایل APK معتبر نیست (ساختار ZIP ندارد).";
  if (!spHasBytes(u8.subarray(Math.max(0, u8.length - 3000000)), "AndroidManifest.xml")) return "این فایل شبیه APK اندروید نیست (AndroidManifest.xml پیدا نشد).";
  return "";
}
const SP_ASSET_MAX = 25 * 1024 * 1024;
const SP_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,78}\.apk$/i;
async function spAssetFetch(env, origin, file) {
  if (!env.ASSETS) return null;
  try {
    const r = await env.ASSETS.fetch(new Request(origin + "/sponsored/" + encodeURIComponent(file)));
    if (!r.ok || /text\/html/i.test(r.headers.get("content-type") || "")) return null;   // Pages answers unknown paths with index.html
    return r;
  } catch { return null; }
}
async function spActiveRows(db, onlyId) {
  const today = new Date().toISOString().slice(0, 10);
  const r = onlyId ? await db.prepare("SELECT * FROM sponsored_apps WHERE id=? AND enabled=1").bind(onlyId).all() : await db.prepare("SELECT * FROM sponsored_apps WHERE enabled=1 ORDER BY id DESC").all();
  return (r.results || []).filter(x => (!x.start_day || x.start_day <= today) && (!x.end_day || x.end_day >= today) && (x.kind === "apk" ? (x.apk_key && Number(x.reviewed) === 1) : !!x.store_url));
}
async function spCappedIds(db, rows) {
  const capped = new Set();
  if (!rows.some(r => r.daily_click_cap > 0)) return capped;
  const dayStart = new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";
  const res = await db.prepare("SELECT query_text q, COUNT(*) n FROM analytics_events WHERE event_type='ad_click' AND query_text LIKE 'sp:%' AND created_at>=? GROUP BY query_text").bind(dayStart).all();
  const m = {}; for (const x of res.results || []) m[x.q] = x.n;
  for (const r of rows) if (r.daily_click_cap > 0 && (m["sp:" + r.id] || 0) >= r.daily_click_cap) capped.add(r.id);
  return capped;
}
async function sponsoredPublic(env, db) {
  if (Date.now() - spCache.at < 30000) return spCache.value;
  await ensureSponsoredTable(env);
  const rows = await spActiveRows(db);
  const capped = await spCappedIds(db, rows);
  const value = rows.filter(r => !capped.has(r.id)).map(r => {
    let placements = AD_PLACEMENTS; try { const p = JSON.parse(r.placements); if (Array.isArray(p) && p.length) placements = p.filter(x => AD_PLACEMENTS.includes(x)); } catch {}
    return { id: r.id, name: r.name, developer: r.developer, description: r.description, icon: r.icon_url, kind: r.kind, button: r.button_text, placements, size: r.kind === "apk" ? r.apk_size : 0, version: r.version, weight: Math.max(1, r.price_per_click) };
  });
  spCache = { at: Date.now(), value };
  return value;
}
async function sponsoredGo(request, env, url, id) {
  const db = getDb(env);
  if (!db) return Response.redirect(url.origin + "/", 302);
  await ensureSponsoredTable(env);
  const rows = await spActiveRows(db, id);
  const r = rows[0];
  if (!r) return Response.redirect(url.origin + "/", 302);
  const isGet = request.method === "GET";
  if (isGet && !/bot|crawler|spider|preview|facebookexternalhit|headless/i.test(request.headers.get("user-agent") || "")) {
    try {
      const place = String(url.searchParams.get("p") || "").slice(0, 30);
      const sidRaw = String(url.searchParams.get("s") || "");
      let sid = /^[A-Za-z0-9_-]{8,80}$/.test(sidRaw) ? sidRaw : "";
      if (!sid) { const ip = request.headers.get("cf-connecting-ip") || ""; sid = "ip-" + (env.VIDPIK_ADMIN_SECRET ? b64url((await hmac(env.VIDPIK_ADMIN_SECRET, "go:" + ip)).slice(0, 9)) : "x"); }
      const key = "sp:" + r.id;
      const dup = await db.prepare("SELECT 1 x FROM analytics_events WHERE event_type='ad_click' AND query_text=? AND session_id=? AND created_at>=? LIMIT 1").bind(key, sid, isoAgo(30 * 60000)).first();
      const capped = r.daily_click_cap > 0 ? (await spCappedIds(db, [r])).has(r.id) : false;
      if (!dup && !capped) {
        const h = new Headers(request.headers); h.set("x-vidpik-session", sid);
        await recordEvent(env, "ad_click", new Request(request.url, { headers: h }), { query: key, page: place || "unknown" });
      }
    } catch {}
  }
  const base = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "x-content-type-options": "nosniff" };
  if (r.kind === "store") return new Response(null, { status: 302, headers: { ...base, location: r.store_url, "referrer-policy": "no-referrer" } });
  const isAsset = String(r.apk_key).startsWith("asset:");
  const bucket = env.VIDPIK_MEDIA;
  if (!isAsset && !bucket) return new Response("فضای ذخیره‌سازی فایل در دسترس نیست.", { status: 503, headers: { ...base, "content-type": "text/plain; charset=utf-8" } });
  const fname = ((String(r.name).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)) || ("app-" + r.id)) + ".apk";
  const headers = { ...base, "content-type": "application/vnd.android.package-archive", "content-disposition": 'attachment; filename="' + fname + '"' };
  if (isAsset) {
    const ar = await spAssetFetch(env, url.origin, String(r.apk_key).slice(6));
    if (!ar) return new Response("فایل نصبی پیدا نشد.", { status: 404, headers: { ...base, "content-type": "text/plain; charset=utf-8" } });
    const len = ar.headers.get("content-length") || String(r.apk_size || "");
    return new Response(isGet ? ar.body : null, { status: 200, headers: len ? { ...headers, "content-length": len } : headers });
  }
  if (!isGet) { const head = await bucket.head(r.apk_key); if (!head) return new Response(null, { status: 404, headers: base }); return new Response(null, { status: 200, headers: { ...headers, "content-length": String(head.size) } }); }
  const obj = await bucket.get(r.apk_key);
  if (!obj) return new Response("فایل نصبی پیدا نشد.", { status: 404, headers: { ...base, "content-type": "text/plain; charset=utf-8" } });
  return new Response(obj.body, { status: 200, headers: { ...headers, "content-length": String(obj.size) } });
}

async function adminApi(request, env, url) {
  const db = getDb(env);
  const path = url.pathname, method = request.method;
  if (path === "/api/admin/login" && method === "POST") {
    if (!env.VIDPIK_ADMIN_PASSWORD || !env.VIDPIK_ADMIN_SECRET) return json({ error: "تنظیمات رمز و کلید مدیر در Cloudflare کامل نشده است." }, 503);
    let body = {}; try { body = await request.json(); } catch {}
    const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "";
    const ipKey = b64url((await hmac(env.VIDPIK_ADMIN_SECRET, "ip:" + ip)).slice(0, 9));
    if (db) {
      try {
        const row = await db.prepare("SELECT COUNT(*) n FROM analytics_events WHERE event_type='admin_login_failed' AND query_text=? AND created_at>=?").bind(ipKey, isoAgo(15 * 60000)).first();
        if ((row?.n || 0) >= 8) return json({ error: "تلاش‌های ناموفق زیاد بود؛ ۱۵ دقیقه بعد دوباره امتحان کن." }, 429);
      } catch {}
    }
    const given = String(body.password || "");
    if (given.length > 200 || !(await safeEqualText(env, given, String(env.VIDPIK_ADMIN_PASSWORD)))) {
      await recordEvent(env, "admin_login_failed", request, { query: ipKey });
      return json({ error: "رمز عبور نادرست است." }, 401);
    }
    await recordEvent(env, "admin_login", request, { query: ipKey });
    return json({ token: await issueAdminToken(env), expiresIn: 43200 });
  }
  if (!(await validAdmin(request, env))) return json({ error: "نشست مدیر معتبر نیست؛ دوباره وارد شو." }, 401);
  if (path === "/api/admin/me" && method === "GET") { const info = tokenInfo(request); return json({ ok: true, expiresAt: info.exp || 0 }); }

  if (path === "/api/admin/upload-image" && method === "POST") {
    const bucket = env.VIDPIK_MEDIA;
    if (!bucket) return json({ error: "فضای ذخیره‌سازی R2 وصل نیست؛ binding با نام VIDPIK_MEDIA لازم است." }, 503);
    let form; try { form = await request.formData(); } catch { return json({ error: "فرم آپلود معتبر نیست." }, 400); }
    const file = form.get("file");
    if (!file || typeof file.arrayBuffer !== "function") return json({ error: "تصویری انتخاب نشده است." }, 400);
    const types = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
    if (!types[file.type] || file.size > 5 * 1024 * 1024) return json({ error: "فقط تصویر JPG، PNG، WebP یا GIF تا ۵ مگابایت مجاز است." }, 400);
    const key = `ads/${Date.now()}-${crypto.randomUUID()}.${types[file.type]}`;
    await bucket.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type, cacheControl: "public, max-age=31536000, immutable" } });
    const base = String(env.VIDPIK_MEDIA_PUBLIC_URL || "").replace(/\/$/, "");
    if (!base) return json({ error: "متغیر VIDPIK_MEDIA_PUBLIC_URL برای دامنه عمومی R2 تنظیم نشده است." }, 503);
    return json({ ok: true, url: base + "/" + key });
  }
  if (!db) return json({ error: "پایگاه داده D1 وصل نیست. دیتابیس را بساز و binding با نام DB اضافه کن." }, 503);

  const P0 = (sql, ...a) => db.prepare(sql).bind(...a);
  const audit = what => recordEvent(env, "admin_action", request, { query: String(what).slice(0, 160) });

  /* ---- realtime ---- */
  if (path === "/api/admin/live" && method === "GET") {
    const res = await db.batch([
      P0("SELECT COUNT(DISTINCT session_id) n FROM analytics_events WHERE created_at>=? AND event_type NOT LIKE 'admin_%'", isoAgo(5 * 60000)),
      P0("SELECT COUNT(*) n FROM analytics_events WHERE created_at>=? AND event_type NOT LIKE 'admin_%'", isoAgo(60000)),
      P0("SELECT event_type,query_text,country,device,created_at FROM analytics_events WHERE event_type NOT LIKE 'admin_%' ORDER BY id DESC LIMIT 12"),
      P0("SELECT substr(created_at,1,16) m, COUNT(*) n FROM analytics_events WHERE created_at>=? AND event_type NOT LIKE 'admin_%' GROUP BY m ORDER BY m", isoAgo(30 * 60000))
    ]);
    return json({ online: Number(res[0].results?.[0]?.n) || 0, perMinute: Number(res[1].results?.[0]?.n) || 0, recent: res[2].results || [], series: res[3].results || [], now: new Date().toISOString() });
  }
  if (path === "/api/admin/audit" && method === "GET") {
    const rows = await db.prepare("SELECT event_type,query_text,country,device,created_at FROM analytics_events WHERE event_type IN ('admin_login','admin_login_failed','admin_action') ORDER BY id DESC LIMIT 40").all();
    return json({ items: rows.results || [] });
  }
  /* ---- app promo (the "install VidPik" card) ---- */
  if (path === "/api/admin/app-promo" && method === "GET") { return json(await readAppPromo(db)); }
  if (path === "/api/admin/app-promo" && method === "PUT") {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
    const value = JSON.stringify(cleanPromo(body));
    await db.prepare("INSERT INTO site_settings(setting_key,setting_value,updated_at) VALUES(?,?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at").bind("app_promo", value, new Date().toISOString()).run();
    await audit("app_promo_save:" + (body.enabled ? "on" : "off"));
    return json({ ok: true });
  }
  /* ---- site announcement ---- */
  if (path === "/api/admin/announcement" && method === "GET") {
    const row = await db.prepare("SELECT setting_value FROM site_settings WHERE setting_key='announcement'").first();
    let a = {}; try { a = JSON.parse(row?.setting_value || "{}"); } catch {}
    return json({ enabled: !!a.enabled, text: a.text || "", link: a.link || "", linkText: a.linkText || "", tone: a.tone || "info", id: a.id || "" });
  }
  if (path === "/api/admin/announcement" && method === "PUT") {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
    const link = String(body.link || "").trim();
    if (link) { try { const u = new URL(link); if (u.protocol !== "https:" && u.protocol !== "http:") throw 0; } catch { return json({ error: "لینک اعلان باید با http:// یا https:// شروع شود." }, 400); } }
    const tone = ["info", "success", "warn"].includes(body.tone) ? body.tone : "info";
    const text = String(body.text || "").trim().slice(0, 300);
    if (body.enabled && !text) return json({ error: "برای فعال‌کردن اعلان، متن آن را بنویس." }, 400);
    const value = JSON.stringify({ enabled: !!body.enabled, text, link, linkText: String(body.linkText || "").trim().slice(0, 30), tone, id: Date.now().toString(36) });
    await db.prepare("INSERT INTO site_settings(setting_key,setting_value,updated_at) VALUES(?,?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at").bind("announcement", value, new Date().toISOString()).run();
    await audit("announcement_save:" + (body.enabled ? "on" : "off"));
    return json({ ok: true });
  }

  /* ---- statistics ---- */
  if (path === "/api/admin/stats" && method === "GET") {
    const range = Math.max(1, Math.min(90, Number(url.searchParams.get("range") || 7)));
    const since = isoAgo(range * 86400000), prevSince = isoAgo(2 * range * 86400000);
    const P = (sql, ...a) => db.prepare(sql).bind(...a);
    const totalsSql = "SELECT COUNT(*) total, COUNT(DISTINCT CASE WHEN event_type NOT LIKE 'admin_%' THEN session_id END) visitors, SUM(event_type='page_view') views, SUM(event_type='search') searches, SUM(event_type='resolve') resolves, SUM(event_type IN ('download_started','download')) downloads, SUM(event_type='download_complete') downloadCompleted, SUM(event_type='download_failed') downloadFailed, SUM(event_type='download_cancelled') downloadCancelled, SUM(event_type='download_paused') downloadPaused, SUM(event_type='apk_download') apkDownloads, SUM(event_type='ad_impression') adImpressions, SUM(event_type='ad_click') adClicks FROM analytics_events WHERE created_at>=?";
    const res = await db.batch([
      P(totalsSql, since),
      P(totalsSql + " AND created_at<?", prevSince, since),
      P("SELECT substr(created_at,1,10) day, COUNT(DISTINCT session_id) visitors, SUM(event_type='page_view') views, SUM(event_type='search') searches, SUM(event_type='resolve') resolves, SUM(event_type IN ('download_started','download')) downloadStarted, SUM(event_type='download_complete') downloadCompleted, SUM(event_type='download_failed') downloadFailed, SUM(event_type='apk_download') apk FROM analytics_events WHERE created_at>=? AND event_type NOT LIKE 'admin_%' GROUP BY day ORDER BY day", since),
      P("SELECT page,COUNT(*) views FROM analytics_events WHERE event_type='page_view' AND created_at>=? GROUP BY page ORDER BY views DESC LIMIT 8", since),
      P("SELECT referrer_host source,COUNT(*) visits FROM analytics_events WHERE created_at>=? AND event_type='page_view' GROUP BY source ORDER BY visits DESC LIMIT 8", since),
      P("SELECT country,COUNT(*) visits FROM analytics_events WHERE created_at>=? AND event_type='page_view' GROUP BY country ORDER BY visits DESC LIMIT 8", since),
      P("SELECT device,COUNT(*) visits FROM analytics_events WHERE created_at>=? AND event_type='page_view' GROUP BY device ORDER BY visits DESC", since),
      P("SELECT query_text query,COUNT(*) searches,MAX(created_at) lastSeen FROM analytics_events WHERE event_type='search' AND created_at>=? AND TRIM(query_text)<>'' GROUP BY query_text ORDER BY searches DESC,lastSeen DESC LIMIT 20", since),
      P("SELECT query_text query,country,device,created_at FROM analytics_events WHERE event_type='search' AND created_at>=? ORDER BY id DESC LIMIT 30", since),
      P("SELECT query_text provider,COUNT(*) n FROM analytics_events WHERE event_type='resolve' AND created_at>=? AND TRIM(query_text)<>'' GROUP BY query_text ORDER BY n DESC", since),
      P("SELECT event_type,query_text,session_id,created_at FROM analytics_events WHERE event_type LIKE 'download_%' AND created_at>=? ORDER BY id DESC LIMIT 3000", since),
      P("SELECT strftime('%H', created_at, '+210 minutes') hour, COUNT(*) n FROM analytics_events WHERE event_type='page_view' AND created_at>=? GROUP BY hour ORDER BY hour", since),
      P("SELECT event_type,page,query_text,referrer_host,country,device,created_at FROM analytics_events WHERE event_type NOT LIKE 'admin_%' ORDER BY id DESC LIMIT 25"),
      P("SELECT query_text ad_id,page placement,SUM(event_type='ad_impression') impressions,SUM(event_type='ad_click') clicks,COUNT(DISTINCT CASE WHEN event_type='ad_impression' THEN session_id END) unique_viewers,MAX(created_at) last_seen FROM analytics_events WHERE event_type IN ('ad_impression','ad_click') AND created_at>=? AND TRIM(query_text)<>'' GROUP BY query_text,page ORDER BY impressions DESC,clicks DESC", since),
      P("SELECT COUNT(DISTINCT CASE WHEN event_type='page_view' THEN session_id END) visit, COUNT(DISTINCT CASE WHEN event_type IN ('search','browse') THEN session_id END) searched, COUNT(DISTINCT CASE WHEN event_type='resolve' THEN session_id END) resolved, COUNT(DISTINCT CASE WHEN event_type IN ('download_started','download') THEN session_id END) started, COUNT(DISTINCT CASE WHEN event_type='download_complete' THEN session_id END) completed FROM analytics_events WHERE created_at>=? AND event_type NOT LIKE 'admin_%'", since),
      P("SELECT event_type,query_text,COUNT(*) n FROM analytics_events WHERE event_type IN ('resolve_failed','resolve_empty') AND created_at>=? GROUP BY event_type,query_text ORDER BY n DESC LIMIT 14", since),
      P("SELECT substr(query_text,instr(query_text,':')+1) cat,COUNT(*) n FROM analytics_events WHERE event_type='browse' AND created_at>=? GROUP BY cat ORDER BY n DESC LIMIT 12", since)
    ]);
    const R = i => res[i]?.results || [];
    const num = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, Number(v) || 0]));
    const totals = num(R(0)[0]), prev = num(R(1)[0]);
    const states = new Map(); const dlStarts = [];
    for (const row of R(10)) {
      let meta = {}; try { meta = JSON.parse(row.query_text || "{}"); } catch {}
      const id = meta.id ? row.session_id + ":" + meta.id : row.session_id + ":" + row.query_text;
      if (!states.has(id)) states.set(id, { ...row, meta });
      if (row.event_type === "download_started" || row.event_type === "download") dlStarts.push(meta && typeof meta === "object" ? meta : {});
    }
    const activeCutoff = Date.now() - 6 * 3600 * 1000;
    const downloadActive = [...states.values()].filter(x => ["download_started", "download_resumed"].includes(x.event_type) && Date.parse(x.created_at) >= activeCutoff).length;
    const tally = (list, keyFn, limit) => { const m = new Map(); for (const x of list) { const k = keyFn(x); if (!k) continue; m.set(k, (m.get(k) || 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([name, n]) => ({ name, n })); };
    const topDownloads = tally(dlStarts, x => x.title ? (x.title + (x.provider ? " ‹" + x.provider + "›" : "")) : "", 10);
    const qualities = tally(dlStarts, x => x.quality || "", 8);
    const downloadProviders = tally(dlStarts, x => x.provider || "", 6);
    const adStats = R(13).map(x => ({ ...x, impressions: Number(x.impressions) || 0, clicks: Number(x.clicks) || 0, ctr: Number(x.impressions) > 0 ? Math.round(Number(x.clicks) / Number(x.impressions) * 10000) / 100 : 0 }));
    return json({
      range, ...totals, downloads: totals.downloads || 0, prev, downloadActive, downloadIncomplete: (totals.downloadCancelled || 0) + (totals.downloadFailed || 0),
      daily: R(2), topPages: R(3), sources: R(4), countries: R(5), devices: R(6), topSearches: R(7), latestSearches: R(8), providers: R(9),
      hours: R(11), recent: R(12), adStats, topDownloads, qualities, downloadProviders,
      funnel: num(R(14)[0]), failures: R(15), browse: R(16)
    });
  }

  /* ---- searches / events ---- */
  if (path === "/api/admin/searches" && method === "GET") {
    const limit = 50;
    const offset = Math.max(0, Math.min(10000000, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0));
    const term = String(url.searchParams.get("q") || "").trim().slice(0, 180);
    const where = "event_type='search' AND TRIM(query_text)<>''" + (term ? " AND query_text LIKE ? ESCAPE '\\'" : "");
    const args = term ? ["%" + term.replace(/[\\%_]/g, "\\$&") + "%"] : [];
    const totalRow = await db.prepare("SELECT COUNT(*) total FROM analytics_events WHERE " + where).bind(...args).first();
    const rows = await db.prepare("SELECT id,query_text query,country,device,created_at,referrer_host FROM analytics_events WHERE " + where + " ORDER BY id DESC LIMIT ? OFFSET ?").bind(...args, limit, offset).all();
    return json({ searches: rows.results || [], total: totalRow?.total || 0, offset, limit, hasMore: offset + limit < (totalRow?.total || 0) });
  }
  if (path === "/api/admin/events" && method === "GET") {
    const limit = 50;
    const offset = Math.max(0, Math.min(10000000, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0));
    const type = String(url.searchParams.get("type") || "").replace(/[^a-z_]/g, "").slice(0, 40);
    const term = String(url.searchParams.get("q") || "").trim().slice(0, 120);
    const conds = []; const args = [];
    if (type) { conds.push("event_type=?"); args.push(type); }
    if (term) { conds.push("(query_text LIKE ? ESCAPE '\\' OR page LIKE ? ESCAPE '\\')"); const like = "%" + term.replace(/[\\%_]/g, "\\$&") + "%"; args.push(like, like); }
    const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
    const totalRow = await db.prepare("SELECT COUNT(*) total FROM analytics_events " + where).bind(...args).first();
    const rows = await db.prepare("SELECT id,event_type,page,query_text,referrer_host,country,device,created_at FROM analytics_events " + where + " ORDER BY id DESC LIMIT ? OFFSET ?").bind(...args, limit, offset).all();
    const types = await db.prepare("SELECT event_type,COUNT(*) n FROM analytics_events GROUP BY event_type ORDER BY n DESC").all();
    return json({ events: rows.results || [], total: totalRow?.total || 0, offset, limit, hasMore: offset + limit < (totalRow?.total || 0), types: types.results || [] });
  }

  /* ---- feedback inbox ---- */
  if (path === "/api/admin/feedback" && method === "GET") {
    const status = FEEDBACK_STATUSES.includes(url.searchParams.get("status")) ? url.searchParams.get("status") : "";
    const term = String(url.searchParams.get("q") || "").trim().slice(0, 120);
    const limit = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get("limit") || "50", 10) || 50));
    const offset = Math.max(0, Math.min(100000, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0));
    const conds = []; const args = [];
    if (status) { conds.push("status=?"); args.push(status); }
    if (term) { conds.push("(message LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR contact LIKE ? ESCAPE '\\')"); const like = "%" + term.replace(/[\\%_]/g, "\\$&") + "%"; args.push(like, like, like); }
    const where = conds.length ? "WHERE " + conds.join(" AND ") : "";
    const rows = await db.prepare("SELECT id,session_id,type,name,contact,message,reply,status,created_at,replied_at FROM feedback_messages " + where + " ORDER BY id DESC LIMIT ? OFFSET ?").bind(...args, limit, offset).all();
    const total = await db.prepare("SELECT COUNT(*) n FROM feedback_messages " + where).bind(...args).first();
    const counts = await db.prepare("SELECT status,COUNT(*) n FROM feedback_messages GROUP BY status").all();
    const c = { new: 0, answered: 0, archived: 0 }; for (const r of counts.results || []) if (r.status in c) c[r.status] = Number(r.n) || 0;
    return json({ items: rows.results || [], total: total?.n || 0, offset, limit, hasMore: offset + limit < (total?.n || 0), counts: { ...c, all: c.new + c.answered + c.archived } });
  }
  if (path === "/api/admin/feedback/reply" && method === "POST") {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های پاسخ معتبر نیست." }, 400); }
    const id = Number(body.id), reply = String(body.reply || "").trim();
    if (!Number.isSafeInteger(id) || id < 1 || reply.length < 1 || reply.length > 2000) return json({ error: "شناسه پیام یا متن پاسخ معتبر نیست." }, 400);
    const result = await db.prepare("UPDATE feedback_messages SET reply=?,status='answered',replied_at=? WHERE id=?").bind(reply, new Date().toISOString(), id).run();
    if (!result.meta?.changes) return json({ error: "پیام پیدا نشد." }, 404);
    await audit("feedback_reply:" + id);
    return json({ ok: true });
  }
  if (path === "/api/admin/feedback/status" && method === "POST") {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
    const id = Number(body.id), status = String(body.status || "");
    if (!Number.isSafeInteger(id) || id < 1 || !FEEDBACK_STATUSES.includes(status)) return json({ error: "شناسه یا وضعیت معتبر نیست." }, 400);
    const result = await db.prepare("UPDATE feedback_messages SET status=? WHERE id=?").bind(status, id).run();
    if (!result.meta?.changes) return json({ error: "پیام پیدا نشد." }, 404);
    return json({ ok: true });
  }
  if (path === "/api/admin/feedback/delete" && method === "POST") {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
    const id = Number(body.id);
    if (!Number.isSafeInteger(id) || id < 1) return json({ error: "شناسه پیام معتبر نیست." }, 400);
    const result = await db.prepare("DELETE FROM feedback_messages WHERE id=?").bind(id).run();
    if (!result.meta?.changes) return json({ error: "پیام پیدا نشد." }, 404);
    await audit("feedback_delete:" + id);
    return json({ ok: true });
  }

  /* ---- ads ---- */
  if (path === "/api/admin/ads" && method === "GET") {
    const rows = await db.prepare("SELECT setting_key,setting_value FROM site_settings WHERE setting_key LIKE 'ad_%'").all();
    const out = {}; for (const r of rows.results || []) { try { out[r.setting_key.slice(3)] = JSON.parse(r.setting_value); } catch {} }
    return json(out);
  }
  if (path === "/api/admin/ads" && method === "PUT") {
    let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
    const item = body.home || {};
    const validWebUrl = value => { if (!value) return true; try { const u = new URL(value); return u.protocol === "https:" || u.protocol === "http:"; } catch { return false; } };
    const link = String(item.url || "").trim(), image = String(item.image || "").trim();
    if (!validWebUrl(link) || !validWebUrl(image)) return json({ error: "آدرس لینک و تصویر باید با http:// یا https:// شروع شود." }, 400);
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "";
    const placements = Array.isArray(item.placements) ? item.placements.filter(p => AD_PLACEMENTS.includes(p)) : AD_PLACEMENTS;
    const value = JSON.stringify({ title: String(item.title || "").slice(0, 120), text: String(item.text || "").slice(0, 1000), url: link, image, button: String(item.button || "مشاهده تبلیغ").slice(0, 40), start: day(item.start), end: day(item.end), enabled: !!item.enabled, placements });
    await db.prepare("INSERT INTO site_settings(setting_key,setting_value,updated_at) VALUES(?,?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at").bind("ad_home", value, new Date().toISOString()).run();
    await audit("ads_save:" + (item.enabled ? "on" : "off") + ":" + placements.join("+"));
    return json({ ok: true });
  }

  /* ---- sponsored apps (other developers' apps) ---- */
  if (path.startsWith("/api/admin/sponsored")) {
    await ensureSponsoredTable(env);
    if (path === "/api/admin/sponsored" && method === "GET") {
      const range = Math.max(1, Math.min(365, Number(url.searchParams.get("range") || 30)));
      const since = isoAgo(range * 86400000);
      const rows = (await db.prepare("SELECT * FROM sponsored_apps ORDER BY id DESC").all()).results || [];
      const st = await db.prepare("SELECT query_text q, SUM(event_type='ad_impression') i, SUM(event_type='ad_click') c FROM analytics_events WHERE event_type IN ('ad_impression','ad_click') AND query_text LIKE 'sp:%' AND created_at>=? GROUP BY query_text").bind(since).all();
      const map = {}; for (const x of st.results || []) map[String(x.q)] = x;
      const items = rows.map(r => { const { apk_key, ...rest } = r; const x = map["sp:" + r.id] || {}; const i = x.i || 0, c = x.c || 0; return { ...rest, has_apk: !!apk_key, apk_key_name: String(apk_key || "").startsWith("asset:") ? String(apk_key).slice(6) : "", impressions: i, clicks: c, ctr: i ? Math.round(c / i * 10000) / 100 : 0, amount: c * (r.price_per_click || 0) }; });
      return json({ items, range, r2: Boolean(env.VIDPIK_MEDIA), maxApkMb: SP_APK_MAX / 1048576 });
    }
    if (path === "/api/admin/sponsored" && method === "POST") {
      let body = {}; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
      const cl = spClean(body); if (cl.error) return json({ error: cl.error }, 400);
      const c = cl.value, now = new Date().toISOString(); let id = Number(body.id) || 0;
      if (id) {
        const ex = await db.prepare("SELECT id FROM sponsored_apps WHERE id=?").bind(id).first();
        if (!ex) return json({ error: "این اپلیکیشن پیدا نشد." }, 404);
        await db.prepare("UPDATE sponsored_apps SET name=?,developer=?,contact=?,description=?,icon_url=?,kind=?,store_url=?,package_name=?,version=?,reviewed=?,button_text=?,price_per_click=?,daily_click_cap=?,placements=?,start_day=?,end_day=?,enabled=?,updated_at=? WHERE id=?")
          .bind(c.name, c.developer, c.contact, c.description, c.icon_url, c.kind, c.store_url, c.package_name, c.version, c.reviewed, c.button_text, c.price_per_click, c.daily_click_cap, c.placements, c.start_day, c.end_day, c.enabled, now, id).run();
      } else {
        const r = await db.prepare("INSERT INTO sponsored_apps(name,developer,contact,description,icon_url,kind,store_url,package_name,version,reviewed,button_text,price_per_click,daily_click_cap,placements,start_day,end_day,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(c.name, c.developer, c.contact, c.description, c.icon_url, c.kind, c.store_url, c.package_name, c.version, c.reviewed, c.button_text, c.price_per_click, c.daily_click_cap, c.placements, c.start_day, c.end_day, c.enabled, now, now).run();
        id = r.meta?.last_row_id || 0;
      }
      spCache.at = 0;
      await audit("sponsored_save:" + id + ":" + (c.enabled ? "on" : "off"));
      return json({ ok: true, id });
    }
    if (path === "/api/admin/sponsored/delete" && method === "POST") {
      let body = {}; try { body = await request.json(); } catch {}
      const id = Number(body.id) || 0;
      const row = await db.prepare("SELECT id,apk_key FROM sponsored_apps WHERE id=?").bind(id).first();
      if (!row) return json({ error: "این اپلیکیشن پیدا نشد." }, 404);
      if (row.apk_key && !row.apk_key.startsWith("asset:") && env.VIDPIK_MEDIA) { try { await env.VIDPIK_MEDIA.delete(row.apk_key); } catch {} }
      await db.prepare("DELETE FROM sponsored_apps WHERE id=?").bind(id).run();
      spCache.at = 0;
      await audit("sponsored_delete:" + id);
      return json({ ok: true });
    }
    if (path === "/api/admin/sponsored/apk" && method === "PUT") {
      const bucket = env.VIDPIK_MEDIA;
      if (!bucket) return json({ error: "برای ذخیرهٔ فایل APK باید باکت R2 با نام VIDPIK_MEDIA وصل باشد." }, 503);
      const id = Number(url.searchParams.get("id")) || 0;
      const row = await db.prepare("SELECT id,apk_key FROM sponsored_apps WHERE id=?").bind(id).first();
      if (!row) return json({ error: "اول اپلیکیشن را ذخیره کن، بعد فایل را آپلود کن." }, 404);
      const declared = Number(request.headers.get("content-length") || 0);
      if (declared > SP_APK_MAX) return json({ error: "حجم فایل بیشتر از " + (SP_APK_MAX / 1048576) + " مگابایت است." }, 413);
      const buf = await request.arrayBuffer();
      if (!buf.byteLength) return json({ error: "فایلی دریافت نشد." }, 400);
      if (buf.byteLength > SP_APK_MAX) return json({ error: "حجم فایل بیشتر از " + (SP_APK_MAX / 1048576) + " مگابایت است." }, 413);
      const apkErr = spCheckApk(new Uint8Array(buf));
      if (apkErr) return json({ error: apkErr }, 400);
      const digest = await crypto.subtle.digest("SHA-256", buf);
      const sha = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
      const key = "sponsored/" + id + "-" + Date.now() + ".apk";
      await bucket.put(key, buf, { httpMetadata: { contentType: "application/vnd.android.package-archive" } });
      if (row.apk_key && !row.apk_key.startsWith("asset:")) { try { await bucket.delete(row.apk_key); } catch {} }
      const now = new Date().toISOString();
      await db.prepare("UPDATE sponsored_apps SET apk_key=?,apk_size=?,apk_sha256=?,apk_uploaded_at=?,reviewed=0,updated_at=? WHERE id=?").bind(key, buf.byteLength, sha, now, now, id).run();
      spCache.at = 0;
      await audit("sponsored_apk:" + id + ":" + buf.byteLength);
      return json({ ok: true, size: buf.byteLength, sha256: sha });
    }
    if (path === "/api/admin/sponsored/apk-asset" && method === "POST") {
      let body = {}; try { body = await request.json(); } catch {}
      const id = Number(body.id) || 0, file = String(body.file || "").trim();
      if (!SP_ASSET_NAME.test(file)) return json({ error: "نام فایل باید فقط حروف انگلیسی، عدد، نقطه و خط‌تیره باشد و به .apk ختم شود؛ مثل myapp.apk" }, 400);
      const row = await db.prepare("SELECT id,apk_key FROM sponsored_apps WHERE id=?").bind(id).first();
      if (!row) return json({ error: "اول اپلیکیشن را ذخیره کن." }, 404);
      const r = await spAssetFetch(env, url.origin, file);
      if (!r) return json({ error: "فایل پیدا نشد. مطمئن شو فایل را داخل پوشهٔ sponsored در GitHub گذاشته‌ای و بعد از آن Deploy تمام شده است." }, 404);
      const buf = await r.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > SP_ASSET_MAX) return json({ error: "حجم فایل باید کمتر از ۲۵ مگابایت باشد." }, 413);
      const apkErr = spCheckApk(new Uint8Array(buf));
      if (apkErr) return json({ error: apkErr }, 400);
      const digest = await crypto.subtle.digest("SHA-256", buf);
      const sha = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
      if (row.apk_key && !row.apk_key.startsWith("asset:") && env.VIDPIK_MEDIA) { try { await env.VIDPIK_MEDIA.delete(row.apk_key); } catch {} }
      const now = new Date().toISOString();
      await db.prepare("UPDATE sponsored_apps SET apk_key=?,apk_size=?,apk_sha256=?,apk_uploaded_at=?,reviewed=0,updated_at=? WHERE id=?").bind("asset:" + file, buf.byteLength, sha, now, now, id).run();
      spCache.at = 0;
      await audit("sponsored_apk:" + id + ":" + buf.byteLength);
      return json({ ok: true, size: buf.byteLength, sha256: sha });
    }
    return json({ error: "مسیر نامعتبر است." }, 404);
  }

  /* ---- export / maintenance / system ---- */
  if (path === "/api/admin/export" && method === "GET") {
    const kind = String(url.searchParams.get("kind") || "");
    const since = isoAgo(Math.max(1, Math.min(365, Number(url.searchParams.get("range") || 30))) * 86400000);
    const stamp = new Date().toISOString().slice(0, 10);
    if (kind === "searches") { const r = await db.prepare("SELECT created_at,query_text query,country,device,referrer_host FROM analytics_events WHERE event_type='search' AND created_at>=? ORDER BY id DESC LIMIT 20000").bind(since).all(); return csvResponse(`vidpik-searches-${stamp}.csv`, ["created_at", "query", "country", "device", "referrer_host"], r.results || []); }
    if (kind === "events") { const r = await db.prepare("SELECT created_at,event_type,page,query_text,country,device,referrer_host FROM analytics_events WHERE created_at>=? AND event_type NOT LIKE 'admin_%' ORDER BY id DESC LIMIT 20000").bind(since).all(); return csvResponse(`vidpik-events-${stamp}.csv`, ["created_at", "event_type", "page", "query_text", "country", "device", "referrer_host"], r.results || []); }
    if (kind === "feedback") { const r = await db.prepare("SELECT created_at,type,name,contact,message,reply,status,replied_at FROM feedback_messages ORDER BY id DESC LIMIT 20000").all(); return csvResponse(`vidpik-feedback-${stamp}.csv`, ["created_at", "type", "name", "contact", "message", "reply", "status", "replied_at"], r.results || []); }
    return json({ error: "نوع خروجی معتبر نیست." }, 400);
  }
  if (path === "/api/admin/purge" && method === "POST") {
    let body = {}; try { body = await request.json(); } catch {}
    const days = Number(body.days);
    if (!Number.isFinite(days) || days < 7 || days > 3650) return json({ error: "بازهٔ نگه‌داری باید حداقل ۷ روز باشد." }, 400);
    const result = await db.prepare("DELETE FROM analytics_events WHERE created_at<?").bind(isoAgo(days * 86400000)).run();
    await audit("purge:" + days + "d:" + (result.meta?.changes || 0));
    return json({ ok: true, deleted: result.meta?.changes || 0 });
  }
  if (path === "/api/admin/system" && method === "GET") {
    const checks = [];
    const add = (key, ok, detail, level) => checks.push({ key, ok, detail, level: level || (ok ? "ok" : "bad") });
    let counts = {};
    try {
      const t = await db.prepare("SELECT COUNT(*) n, MIN(created_at) oldest, MAX(created_at) newest FROM analytics_events").first();
      const f = await db.prepare("SELECT COUNT(*) n FROM feedback_messages").first();
      const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('analytics_events','site_settings','feedback_messages')").all();
      counts = { events: t?.n || 0, oldest: t?.oldest || "", newest: t?.newest || "", feedback: f?.n || 0, tables: (tables.results || []).length };
      add("db", true, "متصل است · " + counts.events + " رویداد ثبت شده");
      add("schema", counts.tables === 3, counts.tables === 3 ? "هر سه جدول موجود است" : "فقط " + counts.tables + " از ۳ جدول موجود است؛ schema.sql را اجرا کن");
    } catch (e) { add("db", false, "خواندن دیتابیس ناموفق بود"); }
    add("password", Boolean(env.VIDPIK_ADMIN_PASSWORD), env.VIDPIK_ADMIN_PASSWORD ? "تنظیم شده است" : "VIDPIK_ADMIN_PASSWORD تنظیم نشده");
    const secretLen = String(env.VIDPIK_ADMIN_SECRET || "").length;
    add("secret", secretLen >= 32, secretLen >= 32 ? "قوی است (" + secretLen + " نویسه)" : (secretLen ? "کوتاه است؛ حداقل ۳۲ نویسه توصیه می‌شود" : "VIDPIK_ADMIN_SECRET تنظیم نشده"), secretLen >= 32 ? "ok" : (secretLen ? "warn" : "bad"));
    add("r2", Boolean(env.VIDPIK_MEDIA && env.VIDPIK_MEDIA_PUBLIC_URL), env.VIDPIK_MEDIA ? (env.VIDPIK_MEDIA_PUBLIC_URL ? "آپلود تصویر تبلیغ آماده است" : "VIDPIK_MEDIA_PUBLIC_URL تنظیم نشده") : "برای آپلود تصویر، باکت R2 با نام VIDPIK_MEDIA لازم است (اختیاری)", env.VIDPIK_MEDIA && env.VIDPIK_MEDIA_PUBLIC_URL ? "ok" : "warn");
    const searchApi = env.SERPAPI_KEY ? "SerpAPI" : (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) ? "Google CSE" : "";
    add("search_api", Boolean(searchApi), searchApi ? searchApi + " فعال است" : "کلید جست‌وجوی گوگل نیست؛ جست‌وجوی نماشا از خود سایت انجام می‌شود (اختیاری)", searchApi ? "ok" : "warn");
    const apk = await apkInfo(env, url.origin);
    add("apk", apk.available, apk.available ? "فایل app/VidPik.apk موجود است (" + Math.round(apk.size / 1024) + " کیلوبایت)" : "فایل app/VidPik.apk روی سایت پیدا نشد", apk.available ? "ok" : "warn");
    const extra = extraProviders(env);
    if (extra.length) add("extra_sites", true, "سایت‌های اضافه: " + extra.map(p => p.name).join("، "));
    const [aparat, namasha] = await Promise.all([probeSite("aparat", "https://www.aparat.com/"), probeSite("namasha", "https://www.namasha.com/")]);
    add("aparat", aparat.ok, "آپارات · " + aparat.detail, aparat.ok ? "ok" : "warn");
    add("namasha", namasha.ok, "نماشا · " + namasha.detail, namasha.ok ? "ok" : "warn");
    return json({ checks, counts, runtime: { colo: request.cf?.colo || "", country: request.cf?.country || "", now: new Date().toISOString() } });
  }
  return json({ error: "مسیر مدیریت پیدا نشد." }, 404);
}

/* ===================== Multi-source providers (Aparat, Namasha, extra sites) ===================== */
const PROVIDERS = {
  aparat:  { id: "aparat",  name: "آپارات", hosts: ["aparat.com", "www.aparat.com", "m.aparat.com"], referer: "https://www.aparat.com/" },
  namasha: { id: "namasha", name: "نماشا",  hosts: ["namasha.com", "www.namasha.com", "m.namasha.com"], referer: "https://www.namasha.com/" }
};
// Owner-defined extra sites, e.g. VIDPIK_EXTRA_SITES="example.ir:نام سایت, other.com:دیگر"
function extraProviders(env) {
  const list = [];
  for (const part of String(env?.VIDPIK_EXTRA_SITES || "").split(",")) {
    const [hostRaw, ...nameParts] = part.split(":");
    const host = String(hostRaw || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) continue;
    const bare = host.replace(/^www\./, "");
    list.push({ id: "x-" + bare.replace(/[^a-z0-9]/g, "-"), name: (nameParts.join(":").trim() || bare).slice(0, 40), hosts: [bare, "www." + bare, "m." + bare], referer: "https://" + (host.startsWith("www.") ? host : "www." + bare) + "/", generic: true });
  }
  return list;
}
function detectProvider(raw, env) {
  let host = "";
  try { const u = new URL(raw); if (u.protocol !== "https:" && u.protocol !== "http:") return null; host = u.hostname.toLowerCase(); } catch { return null; }
  for (const p of [...Object.values(PROVIDERS), ...extraProviders(env)]) if (p.hosts.includes(host)) return p;
  return null;
}

/* ---- Signed media links: lets us proxy files from CDNs we cannot predict, while clients can never forge a URL ---- */
const MEDIA_TOKEN_PATH = "/api/m/";
function publicHttps(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.includes(":") || /^[\d.]+$/.test(h)) return false;
    return h.includes(".");
  } catch { return false; }
}
async function signMediaUrl(env, origin, upstream, referer) {
  if (!env?.VIDPIK_ADMIN_SECRET || !publicHttps(upstream)) return null;
  const payload = b64url(encoder.encode(JSON.stringify({ u: upstream, r: referer || "", e: Math.floor(Date.now() / 1000) + 6 * 3600 })));
  const sig = b64url((await hmac("media:" + env.VIDPIK_ADMIN_SECRET, payload)).slice(0, 24));
  return origin + MEDIA_TOKEN_PATH + payload + "." + sig;
}
async function openMediaToken(env, raw, origin) {
  if (!env?.VIDPIK_ADMIN_SECRET) return null;
  try {
    const u = new URL(raw);
    if (u.origin !== origin || !u.pathname.startsWith(MEDIA_TOKEN_PATH)) return null;
    const parts = u.pathname.slice(MEDIA_TOKEN_PATH.length).split(".");
    if (parts.length !== 2) return null;
    const expected = (await hmac("media:" + env.VIDPIK_ADMIN_SECRET, parts[0])).slice(0, 24);
    const actual = fromB64url(parts[1]);
    if (expected.length !== actual.length) return null;
    let diff = 0; for (let i = 0; i < expected.length; i++) diff |= expected[i] ^ actual[i];
    if (diff) return null;
    const data = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
    if (!data || typeof data.u !== "string" || data.e < Math.floor(Date.now() / 1000) || !publicHttps(data.u)) return null;
    return { url: data.u, referer: String(data.r || "") };
  } catch { return null; }
}
// Resolves a client-supplied media URL to {url, referer, trusted}. Aparat CDN hosts stay on the static allow-list;
// everything else must be a link this Worker signed itself.
async function mediaTarget(raw, env, origin) {
  if (safeMediaUrl(raw)) return { url: raw, referer: "https://www.aparat.com/", trusted: false };
  const opened = await openMediaToken(env, raw, origin);
  if (opened) return { url: opened.url, referer: opened.referer || "", trusted: true };
  return null;
}
function upstreamIdentity(target) {
  const referer = target?.referer || "https://www.aparat.com/";
  let origin = "https://www.aparat.com";
  try { origin = new URL(referer).origin; } catch {}
  return { "origin": origin, "referer": referer };
}
function targetOk(target, finalUrl) { return target.trusted ? publicHttps(finalUrl) : safeMediaUrl(finalUrl); }

/* ---- Generic page extractor (pure function, unit-tested) ---- */
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
function latinDigits(s) {
  return String(s || "").replace(/[۰-۹]/g, d => String(PERSIAN_DIGITS.indexOf(d))).replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/٫/g, ".").replace(/٬/g, ",");
}
function decodeEntities(s) {
  return String(s || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(Number(n), 0x10ffff))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)));
}
function parseSizeBytes(text) {
  const m = latinDigits(text).match(/([\d]+(?:[.,]\d+)?)\s*(گیگابایت|مگابایت|کیلوبایت|GB|MB|KB)/i);
  if (!m) return 0;
  const n = parseFloat(m[1].replace(",", "."));
  const unit = m[2].toLowerCase();
  const mult = (unit === "گیگابایت" || unit === "gb") ? 1073741824 : (unit === "مگابایت" || unit === "mb") ? 1048576 : 1024;
  return Math.round(n * mult);
}
function metaContent(html, key) {
  const re1 = new RegExp("<meta[^>]+(?:property|name)=[\"']" + key + "[\"'][^>]*content=[\"']([^\"']*)", "i");
  const re2 = new RegExp("<meta[^>]+content=[\"']([^\"']*)[\"'][^>]*(?:property|name)=[\"']" + key + "[\"']", "i");
  const m = html.match(re1) || html.match(re2);
  return m ? decodeEntities(m[1]).trim() : "";
}
function hostHintFor(provider) { return String((provider.hosts[0] || "").replace(/^www\./, "").split(".")[0] || ""); }
function extractPageVideos(html, pageUrl, hostHint = "") {
  const out = { title: "", description: "", thumbnail: "", uploader: "", items: [] };
  const seen = new Map();
  const add = (href, quality, via, sizeBytes) => {
    if (!href) return;
    let abs;
    try { abs = new URL(decodeEntities(href).trim().replace(/\\\//g, "/"), pageUrl).href; } catch { return; }
    abs = abs.replace(/^http:\/\//i, "https://");
    if (!publicHttps(abs)) return;
    if (/\.(m3u8|mpd)(\?|#|$)/i.test(abs)) return;            // segmented streams are intentionally not supported
    if (/\.(jpe?g|png|gif|webp|svg|vtt|srt|css|js)(\?|#|$)/i.test(abs)) return;
    const guess = abs.match(/(\d{3,4})p(?![a-z])/i);
    const q = quality || (guess ? guess[1] + "p" : "کیفیت موجود");
    const prev = seen.get(abs);
    if (prev) { if (prev.quality === "کیفیت موجود" && q !== "کیفیت موجود") prev.quality = q; if (!prev.sizeBytes && sizeBytes) prev.sizeBytes = sizeBytes; return; }
    const item = { url: abs, quality: q, via, sizeBytes: sizeBytes || 0 };
    seen.set(abs, item); out.items.push(item);
  };
  // 1) Labelled download anchors, e.g. "دانلود کیفیت 720p ۲.۰۸ مگابایت" (most reliable, structured by the site itself)
  for (const m of html.matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const href = (m[1].match(/href\s*=\s*"([^"]*)"/i) || m[1].match(/href\s*=\s*'([^']*)'/i) || [])[1];
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) continue;
    const text = latinDigits(decodeEntities(m[2].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim());
    const q = text.match(/(\d{3,4})\s*p\b/i);
    // Accept only anchors that the site itself labels as downloads (or that live on the provider's own domain),
    // so links typed into user descriptions/comments can never become download options.
    const hasWord = /(دانلود|download)/i.test(text);
    let hostOk = false;
    try { hostOk = Boolean(hostHint) && new URL(decodeEntities(href), pageUrl).hostname.toLowerCase().includes(hostHint); } catch {}
    if (q && (hasWord || hostOk)) add(href, q[1] + "p", "anchor", parseSizeBytes(text));
  }
  // 2) Structured data and players
  const norm = html.replace(/\\u002[Ff]/g, "/").replace(/\\\//g, "/");
  for (const key of ["og:video:secure_url", "og:video:url", "og:video", "twitter:player:stream"]) { const v = metaContent(norm, key); if (v && !/\.html?(\?|$)/i.test(v)) add(v, "", "meta"); }
  for (const m of norm.matchAll(/"contentUrl"\s*:\s*"([^"]+)"/gi)) add(m[1], "", "jsonld");
  for (const m of norm.matchAll(/<(?:source|video)\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) add(m[1], (m[0].match(/(?:label|res|title|size)\s*=\s*["'](\d{3,4})p?["']/i) || [])[1] ? (m[0].match(/(?:label|res|title|size)\s*=\s*["'](\d{3,4})p?["']/i)[1] + "p") : "", "source");
  // 3) Last resort: any direct .mp4 URL in the page
  const knownHosts = new Set(out.items.map(i => { try { return new URL(i.url).hostname.toLowerCase(); } catch { return ""; } }));
  for (const m of norm.matchAll(/https?:\/\/[^"'\s<>\\]+?\.mp4(?:\?[^"'\s<>\\]*)?/gi)) {
    let h = ""; try { h = new URL(m[0]).hostname.toLowerCase(); } catch {}
    if (h && (knownHosts.has(h) || (hostHint && h.includes(hostHint)))) add(m[0], "", "scan");
  }
  // metadata
  const ogTitle = metaContent(html, "og:title");
  const tTag = (html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || "";
  out.title = decodeEntities(ogTitle || tTag).replace(/\s*[|\-–—]\s*(نماشا|آپارات|namasha|aparat)[^|]*$/i, "").trim();
  out.description = metaContent(html, "og:description") || metaContent(html, "description");
  out.thumbnail = metaContent(html, "og:image") || metaContent(html, "twitter:image");
  const ch = out.description.match(/از\s+کانال\s+(.+?)\s*$/);
  out.uploader = ch ? ch[1].slice(0, 120) : "";
  out.items.sort((a, b) => (Number((b.quality.match(/\d{3,4}/) || [0])[0])) - (Number((a.quality.match(/\d{3,4}/) || [0])[0])));
  return out;
}
const PAGE_HEADERS = (referer) => ({
  "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
  "referer": referer || "https://www.google.com/",
  "user-agent": FETCH_UA
});
function pageIdFor(provider, raw) {
  const u = new URL(raw);
  const parts = u.pathname.split("/").filter(Boolean);
  if (provider.id === "namasha") {
    const id = (parts[0] === "v" || parts[0] === "embed") ? parts[1] : "";
    if (!/^[A-Za-z0-9_-]{4,24}$/.test(id || "")) throw new Error("فرمت لینک نماشا پشتیبانی نمی‌شود. لینک صفحهٔ ویدیو با قالب namasha.com/v/شناسه را وارد کن.");
    return { id, pageUrl: "https://www.namasha.com/v/" + encodeURIComponent(id) };
  }
  return { id: "", pageUrl: u.href };
}
async function probeMedia(url, referer) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 7000);
  try {
    const r = await fetch(url, { method: "GET", headers: { ...upstreamIdentity({ referer }), "accept": "video/*,*/*;q=0.8", "user-agent": FETCH_UA, "range": "bytes=0-0" }, redirect: "follow", signal: ctl.signal });
    try { await r.body?.cancel(); } catch {}
    if (!publicHttps(r.url || url)) return { ok: false };
    if (!r.ok && r.status !== 206) return { ok: false, status: r.status };
    const type = (r.headers.get("content-type") || "").toLowerCase();
    if (type.includes("text/html") || type.includes("application/json") || /mpegurl/.test(type)) return { ok: false, status: r.status, type };
    const m = (r.headers.get("content-range") || "").match(/\/(\d+)\s*$/);
    const size = m ? Number(m[1]) : (r.status === 206 ? 0 : Number(r.headers.get("content-length")) || 0);
    return { ok: true, status: r.status, rangeOk: r.status === 206, size, type };
  } catch { return null; }          // timeout / network error: unknown, keep the candidate
  finally { clearTimeout(timer); }
}
const GENERIC_Q = "کیفیت موجود";
function qNum(q) { return Number((String(q).match(/\d{3,4}/) || [0])[0]); }
// Collapses duplicate files (same byte size), keeps one download link per quality and picks the best files for in-page playback.
function groupCandidates(cands, probes) {
  const groups = []; const bySize = new Map();
  cands.forEach((c, i) => {
    const pr = probes[i];
    if (pr && pr.ok === false) return;
    const size = (pr && pr.size) || c.sizeBytes || 0;
    let g = size ? bySize.get(size) : null;
    if (!g) { g = { size, quality: GENERIC_Q, dlUrl: "", playUrl: "", anyUrl: c.url, rangeOk: false, probed: Boolean(pr) }; groups.push(g); if (size) bySize.set(size, g); }
    if (c.quality !== GENERIC_Q && g.quality === GENERIC_Q) g.quality = c.quality;
    if (c.via === "anchor" && !g.dlUrl) g.dlUrl = c.url;
    if (["source", "meta", "jsonld"].includes(c.via) && !g.playUrl) g.playUrl = c.url;
    if (pr && pr.rangeOk) g.rangeOk = true;
  });
  const labeled = groups.filter(g => g.quality !== GENERIC_Q);
  const downloads = (labeled.length ? labeled : groups).sort((a, b) => qNum(b.quality) - qNum(a.quality));
  const score = g => (g.rangeOk ? 0 : 1000) + (g.playUrl ? 0 : 60) + (g.quality === GENERIC_Q ? 120 : Math.abs(qNum(g.quality) - 360));
  const playback = [...groups].sort((a, b) => score(a) - score(b));
  return { downloads, playback };
}
async function resolveFromPage(raw, provider, env, origin) {
  if (!env?.VIDPIK_ADMIN_SECRET) throw new Error("برای منبع‌های جدید باید متغیر VIDPIK_ADMIN_SECRET در تنظیمات Cloudflare تعریف شده باشد.");
  const { pageUrl } = pageIdFor(provider, raw);
  let response;
  try { response = await fetch(pageUrl, { headers: PAGE_HEADERS(provider.referer), redirect: "follow" }); }
  catch { throw new Error("اتصال به " + provider.name + " برقرار نشد. چند لحظه بعد دوباره تلاش کن."); }
  if (response.status === 404 || response.status === 410) return { missing: true, provider };
  if (!response.ok) throw new Error(provider.name + " پاسخ نداد (HTTP " + response.status + "). ممکن است دسترسی سرور ما محدود شده باشد.");
  const finalHost = new URL(response.url || pageUrl).hostname.toLowerCase();
  if (!provider.hosts.includes(finalHost)) throw new Error("صفحه به دامنهٔ دیگری هدایت شد؛ ادامه داده نشد.");
  const html = await response.text();
  const page = extractPageVideos(html, response.url || pageUrl, hostHintFor(provider));
  const cands = page.items.slice(0, 14);
  const probes = await Promise.all(cands.map(c => probeMedia(c.url, provider.referer)));
  const grouped = groupCandidates(cands, probes);
  const mk = async (g, url) => {
    const token = await signMediaUrl(env, origin, url, provider.referer);
    return token ? { quality: g.quality, url: token, type: "video/mp4", kind: "file", sizeHint: g.size || 0, rangeOk: g.rangeOk } : null;
  };
  const downloads = (await Promise.all(grouped.downloads.map(g => mk(g, g.dlUrl || g.anyUrl)))).filter(Boolean);
  const mediaSources = (await Promise.all(grouped.playback.map(g => mk(g, g.playUrl || g.dlUrl || g.anyUrl)))).filter(Boolean);
  let thumbnail = "";
  try { const t = new URL(page.thumbnail, response.url || pageUrl); if (t.protocol === "https:" || t.protocol === "http:") { t.protocol = "https:"; thumbnail = t.href; } } catch {}
  let related = [];
  if (provider.id === "namasha") { try { const selfId = pageIdFor(provider, raw).id; related = parseNamashaListing(html, response.url || pageUrl).filter(i => !i.url.endsWith("/" + selfId)).slice(0, 18); } catch {} }
  return {
    provider: { id: provider.id, name: provider.name },
    related,
    title: (page.title || "ویدیوی " + provider.name).slice(0, 300),
    uploader: page.uploader,
    thumbnail,
    downloads,
    mediaSources,
    downloadAllowed: downloads.length > 0,
    embedUrl: "",
    warning: downloads.length ? "" : "لینک دانلود مستقیم در صفحهٔ " + provider.name + " پیدا نشد (ممکن است ویدیو دانلودناپذیر باشد)."
  };
}
// Search for Namasha: Google/SerpAPI (if configured) first, then a best-effort scrape of the site's own search page.
// ---- Namasha listings: tag pages (namasha.com/tag/<tag>), search, related videos ----
const NAMASHA_CATS = {
  all:      { name: "تازه‌ها و پیشنهادها", tags: ["film", "movies", "movie"] },
  foreign:  { name: "سینمایی خارجی", tags: ["فیلم-سینمایی-خارجی", "فیلم-خارجی"] },
  iran:     { name: "سینمایی ایرانی", tags: ["فیلم-سینمایی-ایرانی", "فیلم-ایرانی"] },
  series:   { name: "سریال", tags: ["سریال", "series"] },
  anim:     { name: "انیمیشن", tags: ["انیمیشن", "animation"] },
  doc:      { name: "مستند", tags: ["مستند", "documentary"] },
  funny:    { name: "طنز", tags: ["طنز", "کلیپ-طنز"] },
  edu:      { name: "آموزشی", tags: ["آموزشی", "آموزش"] },
  music:    { name: "موسیقی", tags: ["موسیقی", "music"] },
  kids:     { name: "کودک", tags: ["کودک", "کارتون"] },
  sport:    { name: "ورزشی", tags: ["ورزشی", "ورزش"] },
  short:    { name: "فیلم کوتاه", tags: ["فیلم-کوتاه", "short-film"] },
  trailer:  { name: "تیزر و تریلر", tags: ["تریلر", "تیزر", "trailer"] }
};
const TIME_AGO_RE = /(?:\d+\s*)?(?:سال|ماه|هفته|روز|ساعت|دقیقه)\s*پیش|پارسال|امروز|دیروز/g;
const DURATION_RE = /(?:^|\s)((?:\d{1,2}:)?\d{1,2}:\d{2})(?=\s|$)/;
function cleanListingTitle(raw) {
  let t = latinDigits(decodeEntities(String(raw || "").replace(/<[^>]*>/g, " "))).replace(/\s+/g, " ").trim();
  t = t.replace(DURATION_RE, " ").replace(TIME_AGO_RE, " ").replace(/\s+/g, " ").trim();
  return t.slice(0, 200);
}
function safeHttpsUrl(raw, base) {
  try { const t = new URL(decodeEntities(String(raw || "")).trim(), base); if (t.protocol !== "https:" && t.protocol !== "http:") return ""; t.protocol = "https:"; return t.href; } catch { return ""; }
}
// Aggregates every anchor that points to /v/<id> so image-only and title-only anchors of one card merge into one item.
function parseNamashaListing(html, baseUrl) {
  const byId = new Map();
  for (const m of html.matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const href = (m[1].match(/href\s*=\s*"([^"]*)"/i) || m[1].match(/href\s*=\s*'([^']*)'/i) || [])[1];
    if (!href) continue;
    let u; try { u = new URL(decodeEntities(href), baseUrl); } catch { continue; }
    const idm = u.pathname.match(/^\/v\/([A-Za-z0-9_-]{4,24})(?:\/|$)/);
    if (!idm || !/(^|\.)namasha\.com$/i.test(u.hostname)) continue;
    const id = idm[1]; const inner = m[2];
    const rec = byId.get(id) || { id, title: "", thumbnail: "", duration: "", order: byId.size };
    const img = (inner.match(/<img\b[^>]*?(?:data-src|data-original|src)\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
    if (img && !rec.thumbnail && !/^data:/i.test(img)) rec.thumbnail = safeHttpsUrl(img, baseUrl);
    const dm = latinDigits(inner.replace(/<[^>]*>/g, " ")).match(DURATION_RE);
    if (dm && !rec.duration) rec.duration = dm[1];
    const heading = (inner.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i) || [])[1];
    const attrTitle = (m[1].match(/title\s*=\s*"([^"]*)"/i) || [])[1];
    const alt = (inner.match(/<img\b[^>]*?alt\s*=\s*["']([^"']*)["']/i) || [])[1];
    const cands = [heading, attrTitle, alt, inner].map(cleanListingTitle).filter(x => x.length > 1);
    for (const c of cands) { if (c.length > rec.title.length && c.length <= 200) { rec.title = c; break; } }
    byId.set(id, rec);
  }
  return [...byId.values()].filter(r => r.title).sort((a, b) => a.order - b.order).map(r => ({
    title: r.title, url: "https://www.namasha.com/v/" + r.id, thumbnail: r.thumbnail, duration: r.duration, snippet: "", uploader: "نماشا", source: "نماشا", provider: "namasha"
  }));
}
const listingCache = new Map();
async function fetchNamashaListing(target) {
  const hit = listingCache.get(target);
  if (hit && Date.now() - hit.at < 600000) return hit.items;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(target, { headers: PAGE_HEADERS("https://www.namasha.com/"), redirect: "follow", signal: ctl.signal });
    if (!r.ok || !/(^|\.)namasha\.com$/i.test(new URL(r.url || target).hostname)) return [];
    const items = parseNamashaListing(await r.text(), r.url || target);
    if (items.length) { listingCache.set(target, { at: Date.now(), items }); if (listingCache.size > 80) listingCache.delete(listingCache.keys().next().value); }
    return items;
  } catch { return []; } finally { clearTimeout(timer); }
}
const tagUrl = (tag, page) => "https://www.namasha.com/tag/" + encodeURIComponent(String(tag).trim().replace(/\s+/g, "-")) + (page > 1 ? "?page=" + page : "");
function mergeItems(...lists) { const seen = new Set(); const out = []; for (const list of lists) for (const i of list || []) if (i && i.url && !seen.has(i.url)) { seen.add(i.url); out.push(i); } return out; }
async function browseNamasha(cat, page) {
  const def = NAMASHA_CATS[cat]; if (!def) return null;
  const lists = await Promise.all(def.tags.map(t => fetchNamashaListing(tagUrl(t, page))));
  const items = mergeItems(...lists).slice(0, 48);
  return { items, hasMore: items.length >= 12 && page < 8, name: def.name };
}
async function searchNamasha(q, page, env) {
  let items = []; let hasMore = false;
  const fromGoogle = (list) => (Array.isArray(list) ? list : []).map(item => {
    let u; try { u = new URL(String(item.link || item.url || "")); } catch { return null; }
    const idm = u.pathname.match(/^\/v\/([A-Za-z0-9_-]{4,24})(?:\/|$)/);
    if (!idm || !/(^|\.)namasha\.com$/i.test(u.hostname)) return null;
    const thumbnail = safeHttpsUrl(item.thumbnail || item.pagemap?.cse_thumbnail?.[0]?.src || item.pagemap?.cse_image?.[0]?.src || "", "https://www.namasha.com/");
    return { title: cleanListingTitle(String(item.title || "ویدیوی نماشا").replace(/\s*[-–|]\s*نماشا\s*$/, "")) || "ویدیوی نماشا", url: "https://www.namasha.com/v/" + idm[1], thumbnail, duration: "", snippet: String(item.snippet || "").slice(0, 400), uploader: "نماشا", source: "نماشا", provider: "namasha" };
  }).filter(Boolean);
  const tasks = [];
  if (env.SERPAPI_KEY) tasks.push((async () => {
    const out = [];
    for (const start of [(page - 1) * 20, (page - 1) * 20 + 10]) {
      const e = new URL("https://serpapi.com/search.json");
      e.searchParams.set("engine", "google"); e.searchParams.set("q", "site:namasha.com/v " + q); e.searchParams.set("num", "10"); e.searchParams.set("start", String(start)); e.searchParams.set("api_key", env.SERPAPI_KEY);
      try { const r = await fetch(e.toString(), { headers: { accept: "application/json" } }); const b = await r.json().catch(() => null); if (r.ok && Array.isArray(b?.organic_results)) out.push(...fromGoogle(b.organic_results)); } catch {}
    }
    return out;
  })());
  else if (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) tasks.push((async () => {
    const out = [];
    for (const start of [(page - 1) * 20 + 1, (page - 1) * 20 + 11]) {
      const e = new URL("https://www.googleapis.com/customsearch/v1");
      e.searchParams.set("key", env.GOOGLE_API_KEY); e.searchParams.set("cx", env.GOOGLE_CSE_ID); e.searchParams.set("q", "site:namasha.com/v " + q); e.searchParams.set("num", "10"); e.searchParams.set("start", String(start));
      try { const r = await fetch(e.toString(), { headers: { accept: "application/json" } }); const b = await r.json().catch(() => null); if (r.ok && Array.isArray(b?.items)) out.push(...fromGoogle(b.items)); } catch {}
    }
    return out;
  })());
  tasks.push((async () => { const e = new URL("https://www.namasha.com/search"); e.searchParams.set("q", q); if (page > 1) e.searchParams.set("page", String(page)); return fetchNamashaListing(e.toString()); })());
  const words = [...new Set(q.split(/\s+/).map(w => w.trim()).filter(w => w.length > 2))].slice(0, 3);
  const tags = [...new Set([q.trim(), ...(words.length > 1 ? words : [])])].slice(0, 4);
  for (const t of tags) tasks.push(fetchNamashaListing(tagUrl(t, page)));
  const results = await Promise.all(tasks.map(t => t.catch(() => [])));
  items = mergeItems(...results).slice(0, 48);
  hasMore = items.length >= 12 && page < 8;
  return { items, hasMore };
}


/* ===================== Brand assets: served by the Worker itself ===================== */
// The app icon, manifest and favicons live here (not only as static files) so the home-screen icon can never
// disappear when a deployment is uploaded without the icons/ folder.
const VP_ICON_B64 = {
  k512: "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",
  k192: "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",
  m512: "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",
  m192: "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",
  a180: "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",
  i48: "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",
  i32: "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAADAFBMVEVxVuprR894Z+uDeOqMhep8c+jq6P4AAABuVdn08/78qUvY1PZxTuFZPLzMxvJ0Ztnh3fpkPrxqRbttVe2Abu3/ejv8ekn6h0v/ljtqVeyOZ6//x5Z6eOXBu/D/iDv/k0T/qDv2yadcQ8VxR85zSMtuRshqV+trUu1tUu9vU+6TXqqxaZWyepiteqeupOz8tEf/07b/28FYP8N3TNR4TMtsRMdmTeZkT+ptWu5ubuZybuJ6cdx0ceR2dOJ/e+aae7GKfN+ah9CWkeyrn+u8tfDUurTLtsYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADiQaMLAAABAHRSTlP+/v///v3/AP////////////780P//////sf//yv///////xeVuRMrT43///////////8vQNYUeGkee/9We7///////////wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAALGUNLwAAAXJJREFUeNp10+d6gjAUBuATDsgSRERZ1r3r7N67vf9LahJWou3Hv3zvcwgjoNM8v6gsiKjRKDzQiu9YB7p+31XzYEZyARDPGHjSVFUWSilgQUFXlQGKINbhAXn1IQisACygi+o/IzhogYbHvTQBKMDjHgNRCABdOzNKIE4oBWq2aW6VAAOx5yAT+EiBaavSDhjQils3GDBrW1mIwDV5XAQhSiUoqGXXpyGASjTcWhHkok4vCgqhVcA2WAghGWCEPX0OPO/nNe8JMUCpYjDg2cOdZVkbkkcCZ6z/3g0sK+pv/gSeZ79bg0GaRr2wAIIwvuyzRkLnp2k/DJMCVMJ4U8kosaLh4TBsd1YlKAwA27lhRdF+3253iAgge/P82db9Xo/2544E8jBxsQ7DTtkT+tNJgC45frLynRLE0gi+NnLKmkzh9qSXMoGb8h7028ml3/TJGPR5NeAINJv+JTu8s2UJ6nI/HfPTrevzZet0xPXkinW/ChEb6tNM7IYAAAAASUVORK5CYII="
};
const VP_ICON_ROUTES = {
  "/icons/vidpik-v3-512.png": "k512", "/icons/vidpik-512.png": "k512",
  "/icons/vidpik-v3-192.png": "k192", "/icons/vidpik-192.png": "k192",
  "/icons/vidpik-v3-maskable-512.png": "m512", "/icons/vidpik-v3-maskable-192.png": "m192",
  "/apple-touch-icon.png": "a180", "/apple-touch-icon-precomposed.png": "a180",
  "/icons/vidpik-v3-48.png": "i48", "/favicon.ico": "i48", "/icons/vidpik-v3-32.png": "i32"
};
const VP_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
 <defs><clipPath id="rr"><rect width="512" height="512" rx="118"/></clipPath>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3b3bd6"/><stop offset=".52" stop-color="#6b52ee"/><stop offset="1" stop-color="#a766ff"/></linearGradient>
  <radialGradient id="hi" cx=".22" cy=".14" r=".75"><stop offset="0" stop-color="#fff" stop-opacity=".42"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
  <radialGradient id="lo" cx=".9" cy=".95" r=".7"><stop offset="0" stop-color="#1a0f66" stop-opacity=".45"/><stop offset="1" stop-color="#1a0f66" stop-opacity="0"/></radialGradient>
  <linearGradient id="play" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#dcd8ff"/></linearGradient>
  <linearGradient id="acc" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffc83a"/><stop offset="1" stop-color="#ff5a3c"/></linearGradient>
  <filter id="sh" x="-40%" y="-40%" width="180%" height="180%"><feDropShadow dx="0" dy="12" stdDeviation="14" flood-color="#150b60" flood-opacity=".5"/></filter>
 </defs><g clip-path="url(#rr)">
 <rect width="512" height="512" fill="url(#bg)"/>
 <rect width="512" height="512" fill="url(#hi)"/>
 <rect width="512" height="512" fill="url(#lo)"/>
 <circle cx="256" cy="256" r="196" fill="none" stroke="#fff" stroke-opacity=".10" stroke-width="3"/>
 <circle cx="256" cy="256" r="152" fill="none" stroke="#fff" stroke-opacity=".08" stroke-width="3"/>
 <g filter="url(#sh)">
  <path d="M203 148 Q203 122 226 136 L354 222 Q376 238 354 254 L226 342 Q203 356 203 330 Z" fill="url(#play)" transform="translate(-6 -2)"/>
 </g>
 <g filter="url(#sh)"><circle cx="336" cy="336" r="68" fill="url(#acc)"/></g>
 <circle cx="336" cy="336" r="68" fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="5"/>
 <path d="M336 307v50m-23-19 23 23 23-23" fill="none" stroke="#fff" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"/>
</g></svg>`;
const VP_MANIFEST = {
  id: "/",
  name: "VidPik — جست‌وجو، تماشا و دانلود",
  short_name: "VidPik",
  description: "جست‌وجو، تماشای آنلاین و دانلود ویدیو از آپارات و نماشا",
  lang: "fa", dir: "rtl", start_url: "/", scope: "/", display: "standalone", orientation: "portrait",
  background_color: "#f7f8fc", theme_color: "#f7f8fc",
  categories: ["entertainment", "multimedia", "utilities"],
  icons: [
    { src: "/icons/vidpik-v3-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icons/vidpik-v3-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icons/vidpik-v3-maskable-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
    { src: "/icons/vidpik-v3-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }
  ],
  shortcuts: [
    { name: "جست‌وجو", short_name: "جست‌وجو", url: "/?tab=search", icons: [{ src: "/icons/vidpik-v3-192.png", sizes: "192x192", type: "image/png" }] },
    { name: "دانلودها", short_name: "دانلودها", url: "/?tab=downloads", icons: [{ src: "/icons/vidpik-v3-192.png", sizes: "192x192", type: "image/png" }] }
  ]
};
/* ===================== App download (APK) ===================== */
const APK_ASSET = "/app/VidPik.apk";
let apkInfoCache = null;
async function apkAsset(env, origin) {
  if (!env?.ASSETS) return null;
  try {
    const r = await env.ASSETS.fetch(new Request(origin + APK_ASSET));
    if (!r.ok || /text\/html/i.test(r.headers.get("content-type") || "")) return null;   // Pages answers unknown paths with index.html
    return r;
  } catch { return null; }
}
async function apkInfo(env, origin) {
  if (apkInfoCache && Date.now() - apkInfoCache.at < (apkInfoCache.value.available ? 600000 : 20000)) return apkInfoCache.value;
  let value = { available: false };
  const r = await apkAsset(env, origin);
  if (r) {
    const buf = await r.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buf);
    value = { available: true, size: buf.byteLength, sha256: [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("") };
  }
  apkInfoCache = { at: Date.now(), value };
  return value;
}

const APP_PROMO_DEFAULT = { enabled: true, title: "اپلیکیشن ویدپیک را نصب کن", text: "سریع‌تر و راحت‌تر؛ بدون مرورگر، با یک لمس به فیلم‌ها و دانلودهایت برس.", button: "نصب کنید" };
function cleanPromo(input) {
  const t = v => String(v ?? "").trim();
  return { enabled: !!input.enabled, title: t(input.title).slice(0, 80) || APP_PROMO_DEFAULT.title, text: t(input.text).slice(0, 200) || APP_PROMO_DEFAULT.text, button: t(input.button).slice(0, 24) || APP_PROMO_DEFAULT.button };
}
async function readAppPromo(db) {
  if (!db) return { ...APP_PROMO_DEFAULT };
  try { const row = await db.prepare("SELECT setting_value FROM site_settings WHERE setting_key='app_promo'").first(); if (row) return cleanPromo({ ...APP_PROMO_DEFAULT, ...JSON.parse(row.setting_value) }); } catch {}
  return { ...APP_PROMO_DEFAULT };
}
const vpIconCache = new Map();
function brandAsset(pathname) {
  const key = VP_ICON_ROUTES[pathname];
  if (key) {
    if (!vpIconCache.has(key)) vpIconCache.set(key, Uint8Array.from(atob(VP_ICON_B64[key]), c => c.charCodeAt(0)));
    return new Response(vpIconCache.get(key), { headers: { "content-type": "image/png", "cache-control": "public, max-age=604800" } });
  }
  if (pathname === "/manifest.webmanifest") return new Response(JSON.stringify(VP_MANIFEST), { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" } });
  if (pathname === "/favicon.svg") return new Response(VP_FAVICON_SVG, { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" } });
  return null;
}

const vidpikWorker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" || request.method === "HEAD") { const brand = brandAsset(url.pathname); if (brand) return request.method === "HEAD" ? new Response(null, brand) : brand; }
    if ((url.pathname === "/admin" || url.pathname === "/admin.html") && request.method === "GET") return Response.redirect(url.origin + "/admin/", 301);
    if ((url.pathname === "/admin/" || url.pathname === "/admin/index.html") && (request.method === "GET" || request.method === "HEAD") && env.ASSETS) {
      const page = await env.ASSETS.fetch(new Request(url.origin + "/admin/"));
      const h = new Headers(page.headers);
      h.set("x-robots-tag", "noindex, nofollow"); h.set("cache-control", "no-store"); h.set("x-frame-options", "DENY"); h.set("referrer-policy", "no-referrer"); h.set("x-content-type-options", "nosniff");
      h.set("content-security-policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      return new Response(request.method === "HEAD" ? null : page.body, { status: page.status, headers: h });
    }
    if (url.pathname === "/api/app-promo" && request.method === "GET") { return json({ promo: await readAppPromo(getDb(env)) }); }
    if (url.pathname === "/api/announcement" && request.method === "GET") {
      let ann = null; const adb = getDb(env);
      if (adb) { try { const row = await adb.prepare("SELECT setting_value FROM site_settings WHERE setting_key='announcement'").first(); if (row) { const a = JSON.parse(row.setting_value); if (a.enabled && a.text) ann = { id: a.id || "", text: a.text, link: a.link || "", linkText: a.linkText || "", tone: a.tone || "info" }; } } catch {} }
      return json({ announcement: ann });
    }
    if (url.pathname === "/api/app-info" && request.method === "GET") { return json({ ...(await apkInfo(env, url.origin)), file: "/download/VidPik.apk" }); }
    if (url.pathname.startsWith("/sponsored/")) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-robots-tag": "noindex" } });
    if (url.pathname === "/download/VidPik.apk" && (request.method === "GET" || request.method === "HEAD")) {
      const asset = await apkAsset(env, url.origin);
      if (!asset) return new Response("فایل نصبی هنوز روی سایت قرار داده نشده است.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      if (request.method === "GET") await recordEvent(env, "apk_download", request, { page: "/download/VidPik.apk" });
      const headers = { "content-type": "application/vnd.android.package-archive", "content-disposition": 'attachment; filename="VidPik.apk"', "cache-control": "public, max-age=600", "x-content-type-options": "nosniff" };
      const len = asset.headers.get("content-length"); if (len) headers["content-length"] = len;
      return new Response(request.method === "HEAD" ? null : asset.body, { status: 200, headers });
    }
    // Search-engine endpoints. Only stable, public pages belong in the sitemap.
    if (url.pathname === "/sitemap.xml") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { "allow": "GET, HEAD" } });
      }
      const origin = url.origin;
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
        `<url><loc>${origin}/</loc></url>` +
        `</urlset>`;
      return new Response(request.method === "HEAD" ? null : xml, {
        status: 200,
        headers: {
          "content-type": "application/xml; charset=utf-8",
          "cache-control": "public, max-age=3600, s-maxage=3600",
          "x-content-type-options": "nosniff"
        }
      });
    }
    if (url.pathname === "/robots.txt") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { "allow": "GET, HEAD" } });
      }
      const body = `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /go/\n\nSitemap: ${url.origin}/sitemap.xml\n`;
      return new Response(request.method === "HEAD" ? null : body, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=3600, s-maxage=3600",
          "x-content-type-options": "nosniff"
        }
      });
    }

    if (url.pathname === "/api/feedback" && request.method === "POST") {
      const db=getDb(env); if(!db) return json({error:"سامانه پیام‌ها هنوز به پایگاه داده متصل نشده است."},503);
      let body={}; try { body=await request.json(); } catch { return json({error:"پیام ارسالی معتبر نیست."},400); }
      const session=String(request.headers.get("x-vidpik-session")||"").trim().slice(0,80);
      const type=String(body.type||"نظر").trim().slice(0,40), name=String(body.name||"").trim().slice(0,60), contact=String(body.contact||"").trim().slice(0,120), message=String(body.message||"").trim();
      if(!/^[A-Za-z0-9_-]{8,80}$/.test(session)) return json({error:"شناسه نشست معتبر نیست؛ صفحه را تازه‌سازی کن."},400);
      if(!["نظر","پیشنهاد","گزارش مشکل","پشتیبانی"].includes(type) || message.length<4 || message.length>2000) return json({error:"نوع یا متن پیام معتبر نیست؛ پیام باید بین ۴ تا ۲۰۰۰ حرف باشد."},400);
      await db.prepare("INSERT INTO feedback_messages(session_id,type,name,contact,message,status,created_at) VALUES(?,?,?,?,?,'new',?)").bind(session,type,name,contact,message,new Date().toISOString()).run();
      return json({ok:true});
    }
    if (url.pathname === "/api/feedback" && request.method === "GET") {
      const db=getDb(env); if(!db) return json({error:"سامانه پیام‌ها هنوز آماده نیست."},503);
      const session=String(url.searchParams.get("session")||"").trim().slice(0,80);
      if(!/^[A-Za-z0-9_-]{8,80}$/.test(session)) return json({error:"شناسه نشست معتبر نیست."},400);
      const rows=await db.prepare("SELECT id,type,message,reply,status,created_at,replied_at FROM feedback_messages WHERE session_id=? ORDER BY id DESC LIMIT 50").bind(session).all();
      return json({items:rows.results||[]});
    }
    if (url.pathname === "/api/sponsored" && request.method === "GET") {
      const sdb = getDb(env);
      if (!sdb) return json({ apps: [] });
      try { return json({ apps: await sponsoredPublic(env, sdb) }); } catch { return json({ apps: [] }); }
    }
    const goMatch = url.pathname.match(/^\/go\/(\d{1,9})$/);
    if (goMatch && (request.method === "GET" || request.method === "HEAD")) return sponsoredGo(request, env, url, Number(goMatch[1]));
    if (url.pathname === "/api/ads" && request.method === "GET") {
      const db=getDb(env);
      if (!db) return json({ads:{}});
      try {
        const rows=await db.prepare("SELECT setting_key,setting_value FROM site_settings WHERE setting_key LIKE 'ad_%'").all();
        const ads={}; const today=new Date().toISOString().slice(0,10);
        for (const row of rows.results||[]) {
          try {
            const key=row.setting_key.slice(3), item=JSON.parse(row.setting_value);
            if (key === "home" && item.enabled && (!item.start || item.start<=today) && (!item.end || item.end>=today)) ads.home={...item,placements:Array.isArray(item.placements)?item.placements:AD_PLACEMENTS};
          } catch {}
        }
        return json({ads});
      } catch { return json({ads:{}}); }
    }
    if (url.pathname.startsWith("/api/admin/")) {
      if (request.method === "OPTIONS") return new Response(null, {status:204, headers:adminCorsHeaders(request,env)});
      const response = await adminApi(request, env, url);
      return withAdminCors(response, request, env);
    }
    if (url.pathname === "/api/track" && request.method === "POST") {
      let body={}; try { body=await request.json(); } catch {}
      const type=String(body.type||"").slice(0,40);
      if (!["page_view","search","resolve","download","download_started","download_complete","download_failed","download_cancelled","download_paused","download_resumed","ad_click","ad_impression"].includes(type)) return json({error:"رویداد نامعتبر است."},400);
      const dlExtra = type.startsWith("download_") ? { downloadId: String(body.downloadId || "").slice(0,80) || undefined, title: body.title, quality: body.quality, provider: body.provider } : {};
      await recordEvent(env,type,request,{query:body.query||body.adId||"",page:body.page||"/",...dlExtra});
      return json({ok:true});
    }
    if (url.pathname === "/api/health") {
      const response = json({ ok: true, service: "public-aparat-link-resolver" });
      return withAdminCors(response, request, env);
    }
    if (url.pathname === "/api/search") {
      if (request.method !== "GET") return json({ error: "فقط GET پذیرفته می‌شود." }, 405);
      const q = (url.searchParams.get("q") || "").trim().slice(0, 180);
      const page = Math.max(1, Math.min(20, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
      if (!q) return json({ error: "عبارت جست‌وجو را وارد کن." }, 400);
      if (page === 1) await recordEvent(env,"search",request,{query:q});
      if ((url.searchParams.get("src") || "").toLowerCase() === "namasha") {
        try {
          const found = await searchNamasha(q, page, env);
          return json({ items: found.items, page, hasMore: found.hasMore, next: "", provider: "نماشا" });
        } catch { return json({ error: "جست‌وجوی نماشا فعلاً پاسخ نداد. لینک مستقیم را در بخش «لینک ویدیو» وارد کن." }, 502); }
      }
      const hostOf = value => { try { return new URL(value).hostname.replace(/^www\./i, ""); } catch { return "وب"; } };
      // Only return real Aparat video pages. General Google results are not playable videos.
      const normalize = (list) => (Array.isArray(list) ? list : []).map(item => {
        const link = String(item.link || item.url || "");
        let parsed;
        try { parsed = new URL(link); } catch { return null; }
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        const validHost = host === "aparat.com" || host.endsWith(".aparat.com") || host === "aparat.ir" || host.endsWith(".aparat.ir");
        const videoPath = /^\/v\/[a-zA-Z0-9_-]{3,40}(?:\/|$)/.test(parsed.pathname);
        if (parsed.protocol !== "https:" || !validHost || !videoPath) return null;
        let thumbnail = String(item.thumbnail || item.image || item.pagemap?.cse_thumbnail?.[0]?.src || item.pagemap?.cse_image?.[0]?.src || "");
        try { const imageUrl = new URL(thumbnail); if (imageUrl.protocol !== "https:") thumbnail = ""; else thumbnail = imageUrl.href; } catch { thumbnail = ""; }
        return {
          title: String(item.title || "ویدیوی آپارات").slice(0, 300),
          url: parsed.href,
          thumbnail,
          snippet: String(item.snippet || item.description || "").slice(0, 500),
          uploader: host,
          source: "آپارات",
          isAparat: true, provider: "aparat"
        };
      }).filter(Boolean);
      try {
        // First-party Aparat search: relevance-ranked videos and channels, no Google site: restriction.
        // Aparat's public web client currently exposes a mixed-search endpoint; only video records
        // are returned to VidPik because channel pages are not directly playable downloads.
        const nextToken = (url.searchParams.get("next") || "").slice(0, 2000);
        const aparatEndpoint = new URL("https://www.aparat.com/api/v0/search/mix/" + encodeURIComponent(q));
        if (nextToken) {
          aparatEndpoint.searchParams.set("nextq", nextToken);
          aparatEndpoint.searchParams.set("isnextpage", "true");
        }
        const aparatResponse = await fetch(aparatEndpoint.toString(), {
          headers: {
            "accept": "*/*",
            "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
            "origin": "https://www.aparat.com",
            "referer": "https://www.aparat.com/",
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "same-origin"
          },
          cf: { cacheTtl: 30, cacheEverything: false }
        });
        const aparatBody = await aparatResponse.json().catch(() => null);
        if (aparatResponse.ok && aparatBody && !aparatBody.error) {
          // Collect every video object in the response; Aparat changes the mix nesting periodically.
          const seen = new Set();
          const videoNodes = [];
          const visited = new WeakSet();
          const walk = (node, depth = 0) => {
            if (!node || typeof node !== "object" || depth > 12 || visited.has(node)) return;
            visited.add(node);
            if (Array.isArray(node)) { for (const child of node) walk(child, depth + 1); return; }
            const type = String(node.type || node.kind || "").toLowerCase();
            const candidate = node.data && typeof node.data === "object" ? node.data : node;
            const uid = String(candidate.uid || candidate.video_hash || candidate.videohash || candidate.hash_id || "");
            if ((type === "video" || (uid && (candidate.title || candidate.sender_name))) &&
                /^[a-zA-Z0-9_-]{3,40}$/.test(uid)) videoNodes.push(candidate);
            for (const [key, value] of Object.entries(node)) {
              if (key !== "link" && key !== "links") walk(value, depth + 1);
            }
          };
          walk(aparatBody);
          const items = videoNodes.map(v => {
            const uid = String(v.uid || v.video_hash || v.videohash || v.hash_id);
            if (seen.has(uid)) return null;
            seen.add(uid);
            const candidates = [v.small_poster, v.medium_poster, v.big_poster, v.poster, v.thumbnail, v.image, v.pic];
            const thumbnail = candidates.find(x => typeof x === "string" && /^https:\/\//i.test(x)) || "";
            return {
              title: String(v.title || v.name || "ویدیوی آپارات").slice(0, 300),
              url: "https://www.aparat.com/v/" + uid,
              thumbnail,
              snippet: String(v.description || v.meta_description || "").slice(0, 500),
              uploader: String(v.sender_name || v.username || v.owner?.name || "آپارات").slice(0, 100),
              source: "جستجوی مستقیم آپارات",
              isAparat: true, provider: "aparat"
            };
          }).filter(Boolean);
          let next = "";
          const findNext = (node, depth = 0) => {
            if (!node || typeof node !== "object" || depth > 10 || next) return;
            if (Array.isArray(node)) { for (const child of node) findNext(child, depth + 1); return; }
            const raw = node.link?.next || node.links?.next || node.next;
            if (typeof raw === "string" && raw) {
              try { next = new URL(raw, "https://www.aparat.com").searchParams.get("nextq") || ""; } catch {}
            }
            for (const value of Object.values(node)) findNext(value, depth + 1);
          };
          findNext(aparatBody);
          // Merge indexed Aparat video pages as a second discovery source when configured.
          // This helps surface uploads that the current Aparat mixed-search response omits.
          let secondaryHasMore = false;
          try {
            let secondary = [];
            if (env.SERPAPI_KEY) {
              const endpoint = new URL("https://serpapi.com/search.json");
              endpoint.searchParams.set("engine", "google");
              endpoint.searchParams.set("q", "site:aparat.com/v " + q);
              endpoint.searchParams.set("num", "10");
              endpoint.searchParams.set("start", String((page - 1) * 10));
              endpoint.searchParams.set("api_key", env.SERPAPI_KEY);
              const response = await fetch(endpoint.toString(), { headers: { "accept": "application/json" } });
              const body = await response.json().catch(() => null);
              if (response.ok && Array.isArray(body?.organic_results)) {
                secondary = normalize(body.organic_results);
                secondaryHasMore = Boolean(body.serpapi_pagination?.next);
              }
            } else if (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) {
              const endpoint = new URL("https://www.googleapis.com/customsearch/v1");
              endpoint.searchParams.set("key", env.GOOGLE_API_KEY);
              endpoint.searchParams.set("cx", env.GOOGLE_CSE_ID);
              endpoint.searchParams.set("q", "site:aparat.com/v " + q);
              endpoint.searchParams.set("num", "10");
              endpoint.searchParams.set("start", String((page - 1) * 10 + 1));
              const response = await fetch(endpoint.toString(), { headers: { "accept": "application/json" } });
              const body = await response.json().catch(() => null);
              if (response.ok && Array.isArray(body?.items)) {
                secondary = normalize(body.items);
                secondaryHasMore = Boolean(body.queries?.nextPage?.length);
              }
            }
            const known = new Set(items.map(item => item.url));
            for (const item of secondary) if (!known.has(item.url)) { known.add(item.url); items.push(item); }
          } catch (_) { /* primary Aparat results remain usable if indexing provider is unavailable */ }
          return json({ items, page, hasMore: Boolean(next) || secondaryHasMore, next, provider: "آپارات + جستجوی تکمیلی" });
        }
        // If Aparat's unofficial endpoint is temporarily unavailable, keep the existing search providers.
        if (env.SERPAPI_KEY) {
          const endpoint = new URL("https://serpapi.com/search.json");
          endpoint.searchParams.set("engine", "google");
          endpoint.searchParams.set("q", "site:aparat.com/v " + q);
          endpoint.searchParams.set("num", "10");
          endpoint.searchParams.set("start", String((page - 1) * 10));
          endpoint.searchParams.set("api_key", env.SERPAPI_KEY);
          const upstream = await fetch(endpoint.toString(), { headers: { "accept": "application/json" } });
          const body = await upstream.json().catch(() => null);
          if (upstream.ok && body && Array.isArray(body.organic_results)) {
            const items = normalize(body.organic_results);
            return json({ items, page, hasMore: Boolean(body.serpapi_pagination?.next), next: "", provider: "جستجوی پشتیبان گوگل" });
          }
        }
        if (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) {
          const endpoint = new URL("https://www.googleapis.com/customsearch/v1");
          endpoint.searchParams.set("key", env.GOOGLE_API_KEY);
          endpoint.searchParams.set("cx", env.GOOGLE_CSE_ID);
          endpoint.searchParams.set("q", "site:aparat.com/v " + q);
          endpoint.searchParams.set("num", "10");
          endpoint.searchParams.set("start", String((page - 1) * 10 + 1));
          const upstream = await fetch(endpoint.toString(), { headers: { "accept": "application/json" } });
          const body = await upstream.json().catch(() => null);
          if (upstream.ok && body && Array.isArray(body.items)) {
            const items = normalize(body.items.map(x => ({ ...x, thumbnail: x.pagemap?.cse_thumbnail?.[0]?.src || x.pagemap?.cse_image?.[0]?.src || "" })));
            return json({ items, page, hasMore: Boolean(body.queries?.nextPage?.length), next: "", provider: "جستجوی پشتیبان گوگل" });
          }
        }
        return json({ error: "جستجوی آپارات فعلاً پاسخ نداد. چند لحظه بعد دوباره تلاش کن." }, 502);
      } catch (error) {
        return json({ error: "ارتباط با جستجوی آپارات ناموفق بود. اتصال اینترنت را بررسی کن و دوباره تلاش کن." }, 502);
      }
    }
    // Diagnostics: shows what Aparat returns to this Worker (status codes, content type, short body preview).
    if (url.pathname === "/api/debug") {
      let id = "";
      try { id = getVideoId(url.searchParams.get("url") || ""); } catch (e) { return json({ error: e.message }, 400); }
      const targets = [
        API_BASE + id,
        "https://www.aparat.com/etc/api/video/videohash/" + id,
        "https://www.aparat.com/v/" + id,
        "https://www.aparat.com/video/video/embed/videohash/" + id + "/vt/frame"
      ];
      const report = [];
      for (const target of targets) {
        const row = { url: target };
        try {
          const r = await fetch(target, { headers: { "accept": "application/json, text/html;q=0.9, */*;q=0.8", "accept-language": "fa-IR,fa;q=0.9,en;q=0.8", "origin": "https://www.aparat.com", "referer": "https://www.aparat.com/", "user-agent": FETCH_UA }, redirect: "follow" });
          const text = await r.text();
          row.status = r.status;
          row.contentType = r.headers.get("content-type") || "";
          row.length = text.length;
          row.preview = text.slice(0, 300);
          row.mediaUrls = [...new Set((text.replace(/\\u002[Ff]/g, "/").replace(/\\\//g, "/").match(/https?:\/\/[^"'\s<>\\]+?\.(?:m3u8|mp4)[^"'\s<>\\]*/gi)) || [])].slice(0, 5);
          try { const j = JSON.parse(text); const a = j?.data?.attributes || j?.data || j?.video || {}; row.attributeKeys = Object.keys(a).slice(0, 60); row.canDownload = a.can_download; } catch (_) {}
        } catch (e) { row.error = String(e && e.message || e); }
        report.push(row);
      }
      return json({ id, colo: request.cf?.colo || "", country: request.cf?.country || "", report });
    }
    if (url.pathname === "/api/check") {
      const ids = (url.searchParams.get("ids") || "").split(",").map(x => x.trim()).filter(x => /^[A-Za-z0-9_-]{3,32}$/.test(x)).slice(0, 8);
      const entries = await Promise.all(ids.map(async id => [id, await checkVideo(id)]));
      return json({ results: Object.fromEntries(entries) });
    }
    if (url.pathname === "/api/browse" && request.method === "GET") {
      if ((url.searchParams.get("src") || "") !== "namasha") return json({ error: "این منبع دسته‌بندی ندارد." }, 400);
      const cat = String(url.searchParams.get("cat") || "all");
      const page = Math.max(1, Math.min(8, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1));
      if (page === 1) await recordEvent(env, "browse", request, { query: "namasha:" + cat });
      const out = await browseNamasha(cat, page);
      if (!out) return json({ error: "دستهٔ نامعتبر است." }, 400);
      return json({ items: out.items, page, hasMore: out.hasMore, provider: "نماشا", category: out.name, next: "" });
    }
    if (url.pathname === "/api/resolve") {
      if (request.method !== "GET") return json({ error: "فقط درخواست GET پذیرفته می‌شود." }, 405);
      const raw = url.searchParams.get("url");
      if (!raw || raw.length > 2048) return json({ error: "لینک ویدیو را وارد کن." }, 400);
      const provider = detectProvider(raw, env);
      if (!provider) return json({ error: "این سایت پشتیبانی نمی‌شود. فعلاً لینک ویدیوهای آپارات و نماشا را وارد کن." }, 400);
      await recordEvent(env, "resolve", request, { query: provider.id });
      try {
        if (provider.id === "aparat") {
          const result = await resolveAparat(raw);
          if (result.unverified) await recordEvent(env, "resolve_failed", request, { query: "aparat: اطلاعات ویدیو از سرور دریافت نشد" });
          else if (!result.downloads.length) await recordEvent(env, "resolve_empty", request, { query: "aparat: لینک دانلود پیدا نشد" });
          return json({ ...result, provider: { id: "aparat", name: "آپارات" } });
        }
        const result = await resolveFromPage(raw, provider, env, url.origin);
        if (result.missing) { await recordEvent(env, "resolve_failed", request, { query: provider.id + ": ویدیو پیدا نشد" }); return json({ error: "این ویدیو در " + provider.name + " پیدا نشد؛ ممکن است حذف شده یا لینک اشتباه باشد.", missing: true }, 404); }
        if (!result.downloads || !result.downloads.length) await recordEvent(env, "resolve_empty", request, { query: provider.id + ": لینک دانلود پیدا نشد" });
        return json(result);
      } catch (error) {
        const msg = error instanceof Error ? error.message : "خطای نامشخص.";
        await recordEvent(env, "resolve_failed", request, { query: provider.id + ": " + msg.slice(0, 120) });
        return json({ error: msg }, 400);
      }
    }
    // Diagnostics for non-Aparat sources: what the Worker receives and which media links it can extract.
    if (url.pathname === "/api/aparat-normalize" && request.method === "POST") {
      if (Number(request.headers.get("content-length") || 0) > 300000) return json({ error: "اطلاعات خیلی بزرگ است." }, 413);
      let body; try { body = await request.json(); } catch { return json({ error: "داده‌های ارسالی معتبر نیست." }, 400); }
      const id = String(body?.id || "");
      if (!/^[A-Za-z0-9_-]{3,32}$/.test(id)) return json({ error: "شناسهٔ ویدیو معتبر نیست." }, 400);
      const attrs = body?.attrs;
      if (!attrs || typeof attrs !== "object" || JSON.stringify(attrs).length > 250000) return json({ error: "اطلاعات ویدیو معتبر نیست." }, 400);
      const result = await buildAparatResult(id, attrs, false);
      if (!result.downloads.length) return json({ error: "لینک قابل‌استفاده‌ای در اطلاعات پیدا نشد." }, 422);
      return json({ ...result, provider: { id: "aparat", name: "آپارات" }, viaBrowser: true });
    }
    if (url.pathname === "/api/aparat-debug" && request.method === "GET") {
      const id = String(url.searchParams.get("id") || "");
      if (!/^[A-Za-z0-9_-]{3,32}$/.test(id)) return json({ error: "شناسهٔ ویدیو (بخش بعد از /v/) را بده: ?id=xxxx" }, 400);
      const log = []; const attrs = await aparatFetchAttempts(id, log);
      return json({ id, attempts: log, gotMetadata: Boolean(attrs), downloadsFound: attrs ? normalizeDownloads(attrs).length : 0, colo: request.cf?.colo || "", country: request.cf?.country || "" });
    }
    if (url.pathname === "/api/provider-debug") {
      const raw = url.searchParams.get("url") || "";
      const provider = detectProvider(raw, env);
      if (!provider || provider.id === "aparat") return json({ error: "یک لینک ویدیوی نماشا (یا سایت اضافه‌شده) بده." }, 400);
      let pageUrl; try { pageUrl = pageIdFor(provider, raw).pageUrl; } catch (e) { return json({ error: e.message }, 400); }
      try {
        const r = await fetch(pageUrl, { headers: PAGE_HEADERS(provider.referer), redirect: "follow" });
        const html = await r.text();
        const page = extractPageVideos(html, r.url || pageUrl, hostHintFor(provider));
        return json({
          provider: provider.id, pageUrl, status: r.status, finalUrl: r.url, contentType: r.headers.get("content-type") || "", length: html.length,
          hasSecret: Boolean(env.VIDPIK_ADMIN_SECRET), title: page.title, uploader: page.uploader, thumbnail: page.thumbnail,
          candidates: page.items.slice(0, 12).map(i => ({ quality: i.quality, via: i.via, host: new URL(i.url).hostname, sizeBytes: i.sizeBytes, sample: i.url.slice(0, 160) })),
          preview: html.slice(0, 300), colo: request.cf?.colo || "", country: request.cf?.country || ""
        });
      } catch (e) { return json({ error: String(e && e.message || e) }, 502); }
    }
    // Inline media proxy for the internal player; forwards byte ranges for seeking.
    if (url.pathname === "/api/stream") {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "فقط GET و HEAD پذیرفته می‌شود." }, 405);
      const rawParam = url.searchParams.get("url");
      const target = rawParam && rawParam.length <= 4096 ? await mediaTarget(rawParam, env, url.origin) : null;
      if (!target) return json({ error: "لینک فایل ویدیویی معتبر نیست." }, 400);
      const raw = target.url;
      try {
        const upstream = await fetch(raw, {
          method: request.method,
          headers: {
            "accept": "video/*, application/vnd.apple.mpegurl, application/octet-stream;q=0.9, */*;q=0.8",
            ...upstreamIdentity(target),
            "user-agent": FETCH_UA,
            ...(request.headers.has("range") && !HLS_RE.test(raw) ? { "range": request.headers.get("range") } : {})
          },
          redirect: "follow"
        });
        if (!targetOk(target, upstream.url || raw)) return json({ error: "منبع پخش به دامنه تأییدنشده هدایت شد." }, 502);
        if (!upstream.ok && upstream.status !== 206) return json({ error: "دریافت جریان ویدیو ناموفق بود (HTTP " + upstream.status + ")." }, 502);
        const contentType = (upstream.headers.get("content-type") || "application/octet-stream").toLowerCase();
        if (contentType.includes("text/html") || contentType.includes("application/json")) return json({ error: "منبع به‌جای ویدیو، صفحه وب برگرداند." }, 502);
        if ((/mpegurl/.test(contentType) || HLS_RE.test(upstream.url || raw)) && target.trusted) return json({ error: "پخش قطعه‌ای (HLS) برای این منبع پشتیبانی نمی‌شود." }, 415);
        if (/mpegurl/.test(contentType) || HLS_RE.test(upstream.url || raw)) {
          const playlist = await upstream.text();
          if (playlist.includes("#EXTM3U")) {
            return new Response(request.method === "HEAD" ? null : rewritePlaylist(playlist, upstream.url || raw), {
              status: 200,
              headers: {
                "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff"
              }
            });
          }
          return json({ error: "لیست پخش معتبر نبود." }, 502);
        }
        const rangeSupported = upstream.status === 206 || /bytes/i.test(upstream.headers.get("accept-ranges") || "");
        const headers = new Headers({
          "content-type": /^video\//.test(contentType) ? contentType : "video/mp4",
          "content-disposition": "inline",
          "cache-control": "no-store, no-transform",
          "x-content-type-options": "nosniff",
          "accept-ranges": rangeSupported ? "bytes" : "none"
        });
        for (const name of ["content-length", "content-range"]) {
          const value = upstream.headers.get(name);
          if (value) headers.set(name, value);
        }
        return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
      } catch {
        return json({ error: "ارتباط با منبع پخش ویدیو ناموفق بود." }, 502);
      }
    }
    // Shared helpers for the download endpoints (block-scoped inside fetch()).
    const dlExt = type => /webm/i.test(type) ? "webm" : /quicktime/i.test(type) ? "mov" : "mp4";
    const dlSafeName = raw => String(raw || "VidPik-video").replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "VidPik-video";
    const dlUpstreamHeaders = (range, target) => ({
      "accept": "video/*, application/octet-stream;q=0.9, */*;q=0.8",
      ...upstreamIdentity(target),
      "user-agent": FETCH_UA,
      ...(range ? { "range": range } : {})
    });

    // One quick retry for flaky upstream CDNs (network errors or 5xx) so downloads fail less often.
    const dlFetchRetry = async (target, init) => {
      try {
        const first = await fetch(target, init);
        if (first.status < 500) return first;
        try { await first.body?.cancel(); } catch {}
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 350));
      return fetch(target, init);
    };

    // Preflight for native downloads: confirms the link is a real single file (not HLS, not an HTML page)
    // and reports its size BEFORE the phone's download manager is asked to save anything.
    if (url.pathname === "/api/info") {
      if (request.method !== "GET") return json({ ok: false, error: "فقط GET پذیرفته می‌شود." }, 405);
      const rawParam = url.searchParams.get("url");
      const target = rawParam && rawParam.length <= 4096 ? await mediaTarget(rawParam, env, url.origin) : null;
      if (!target) return json({ ok: false, error: "لینک مستقیم و معتبر فایل ویدیویی لازم است." }, 400);
      const raw = target.url;
      if (HLS_RE.test(raw)) return json({ ok: false, hls: true, error: "این کیفیت به‌صورت بخش‌بخش (HLS) است و فایل یکپارچه ندارد. کیفیت دیگری را امتحان کن." }, 415);
      try {
        const upstream = await dlFetchRetry(raw, { method: "GET", headers: dlUpstreamHeaders("bytes=0-0", target), redirect: "follow" });
        try { await upstream.body?.cancel(); } catch {}
        if (!targetOk(target, upstream.url || raw)) return json({ ok: false, error: "سرور فایل به دامنهٔ تأییدنشده هدایت شد." }, 502);
        if (!upstream.ok && upstream.status !== 206) return json({ ok: false, error: "دریافت فایل ناموفق بود (HTTP " + upstream.status + ")." }, 502);
        const type = (upstream.headers.get("content-type") || "").toLowerCase();
        if (/mpegurl/.test(type)) return json({ ok: false, hls: true, error: "این کیفیت فایل یکپارچه ندارد. کیفیت دیگری را امتحان کن." }, 415);
        if (type.includes("text/html") || type.includes("application/json")) return json({ ok: false, error: "منبع به‌جای فایل ویدیو، صفحهٔ وب برگرداند؛ این کیفیت قابل دانلود نیست." }, 502);
        const contentRange = upstream.headers.get("content-range") || "";
        const match = contentRange.match(/\/(\d+)\s*$/);
        const size = match ? Number(match[1]) : (upstream.status === 206 ? 0 : Number(upstream.headers.get("content-length")) || 0);
        return json({ ok: true, size, rangeOk: upstream.status === 206, type: type || "video/mp4", extension: dlExt(type), fileName: dlSafeName(url.searchParams.get("name")) });
      } catch {
        return json({ ok: false, error: "اتصال با منبع فایل برقرار نشد. دوباره تلاش کن." }, 502);
      }
    }

    // Download only verified public Aparat media URLs; never return the app's HTML page as a download.
    // dl=1 = phone/browser download: always the complete file (never a partial Range response),
    // with a real file name and an honest Content-Length so the download manager can show progress.
    if (url.pathname === "/api/download") {
      if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "فقط درخواست GET و HEAD پذیرفته می‌شود." }, 405);
      const rawParam = url.searchParams.get("url");
      const target = rawParam && rawParam.length <= 4096 ? await mediaTarget(rawParam, env, url.origin) : null;
      if (!target) {
        return json({ error: "لینک مستقیم و معتبر فایل ویدیویی لازم است." }, 400);
      }
      const raw = target.url;
      if (HLS_RE.test(raw)) return json({ error: "این کیفیت فایل یکپارچه ندارد (HLS). کیفیت دیگری را امتحان کن." }, 415);
      const nativeSave = url.searchParams.get("dl") === "1";
      const fileName = dlSafeName(url.searchParams.get("name") || ("VidPik-" + (url.searchParams.get("quality") || "video")));
      // A resume of an interrupted download is not a new download.
      const range = request.headers.get("range") || "";
      if (!range) await recordEvent(env, "download", request);
      try {
        const upstream = await dlFetchRetry(raw, {
          method: request.method,
          headers: dlUpstreamHeaders(range, target),
          redirect: "follow"
        });
        if (!targetOk(target, upstream.url || raw)) {
          return json({ error: "سرور فایل به دامنهٔ تأییدنشده هدایت شد؛ دانلود متوقف شد." }, 502);
        }
        if (!upstream.ok && upstream.status !== 206) {
          return json({ error: "دریافت فایل ویدیو ناموفق بود (HTTP " + upstream.status + ")." }, 502);
        }
        if (nativeSave && upstream.status === 206 && !range) {
          try { await upstream.body?.cancel(); } catch {}
          return json({ error: "منبع فقط یک بخش از فایل را برگرداند؛ دانلود کامل ممکن نشد. دوباره تلاش کن." }, 502);
        }
        const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
        if (contentType.includes("text/html") || contentType.includes("application/json")) {
          return json({ error: "سایت منبع به‌جای فایل ویدیو، صفحهٔ وب برگرداند. این کیفیت قابل دانلود نیست." }, 502);
        }
        if (/mpegurl/.test(contentType)) return json({ error: "این کیفیت فایل یکپارچه ندارد (HLS)." }, 415);
        const ext = dlExt(contentType);
        const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
        const headers = new Headers({
          "content-type": contentType || "application/octet-stream",
          "content-disposition": `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(fileName)}.${ext}`,
          "cache-control": "no-store, no-transform",
          "x-content-type-options": "nosniff",
          "accept-ranges": upstream.status === 206 ? "bytes" : (upstream.headers.get("accept-ranges") || "none")
        });
        for (const name of ["content-length", "content-range"]) {
          const value = upstream.headers.get(name);
          if (value) headers.set(name, value);
        }
        // Android's download manager only resumes a broken download if the response has a stable ETag.
        const total = upstream.status === 206
          ? (upstream.headers.get("content-range") || "").match(/\/(\d+)\s*$/)?.[1]
          : upstream.headers.get("content-length");
        if (total) headers.set("etag", `"vp-${total}"`);
        return new Response(request.method === "HEAD" ? null : upstream.body, {
          status: upstream.status,
          headers
        });
      } catch (error) {
        return json({ error: "اتصال برای دریافت فایل ویدیو ناموفق بود. دوباره تلاش کن." }, 502);
      }
    }
    // Required for Cloudflare Pages Advanced Mode: serve static assets.
    if (env.ASSETS && typeof env.ASSETS.fetch === "function") return env.ASSETS.fetch(request);
    return new Response("Not Found", { status: 404 });
  }
};

// Safety net: any unexpected error on /api/* becomes a clean JSON reply instead of Cloudflare's HTML error page,
// and the feedback table is created automatically so the message form works even if the SQL migration was never run.
let feedbackTableReady = false;
async function ensureFeedbackTable(env) {
  if (feedbackTableReady) return;
  const db = getDb(env);
  if (!db) return;
  try {
    await db.batch([
      db.prepare("CREATE TABLE IF NOT EXISTS feedback_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'نظر', name TEXT NOT NULL DEFAULT '', contact TEXT NOT NULL DEFAULT '', message TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL, replied_at TEXT)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_feedback_session ON feedback_messages(session_id, id)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback_messages(status, id)")
    ]);
    feedbackTableReady = true;
  } catch {}
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    const isApi = path.startsWith("/api/");
    try {
      if (isApi) await ensureFeedbackTable(env);
      return await vidpikWorker.fetch(request, env, ctx);
    } catch (error) {
      if (isApi) return json({ error: "خطای موقت سرور؛ چند لحظه بعد دوباره تلاش کن." }, 500);
      throw error;
    }
  }
};
