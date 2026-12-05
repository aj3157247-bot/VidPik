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
async function resolveAparat(raw) {
  const id = getVideoId(raw);
  const endpoints = [
    API_BASE + encodeURIComponent(id),
    "https://www.aparat.com/etc/api/video/videohash/" + encodeURIComponent(id)
  ];
  let attrs = null;
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        headers: {
          "accept": "application/json, text/plain, */*",
          "accept-language": "fa-IR,fa;q=0.9,en;q=0.8",
          "origin": "https://www.aparat.com",
          "referer": "https://www.aparat.com/",
          "user-agent": FETCH_UA
        },
        redirect: "follow"
      });
      if (!response.ok) continue;
      const body = await response.json().catch(() => null);
      attrs = body?.data?.attributes || body?.data || body?.attributes ||
        body?.video?.attributes || body?.video || null;
      if (attrs && typeof attrs === "object") {
        // Skip responses that carry metadata but no usable media; the next endpoint may have it.
        if (normalizeDownloads(attrs).length) break;
      } else { attrs = null; }
    } catch (_) {}
  }
  const embedUrl = "https://www.aparat.com/video/video/embed/videohash/" +
    encodeURIComponent(id) + "/vt/frame";

  let downloads = attrs ? normalizeDownloads(attrs) : [];
  let scrapedTitle = "";
  if (!downloads.length) {
    const scraped = await scrapeAparat(id);
    scrapedTitle = scraped.title;
    downloads = normalizeDownloads({ sources: scraped.urls });
  }
  const expanded = await expandHls(downloads);
  downloads = sortDownloads(expanded.downloads);
  const mediaSources = [];
  const seenSrc = new Set();
  for (const item of [...expanded.masters, ...downloads]) {
    if (!seenSrc.has(item.url)) { seenSrc.add(item.url); mediaSources.push(item); }
  }

  const title = String((attrs && (attrs.title || attrs.name)) || scrapedTitle || "ویدیوی آپارات").slice(0, 300);
  const uploader = attrs ? (attrs.username || attrs.sender_name || attrs.owner?.name || attrs.uploader?.name || "") : "";
  const thumbnail = attrs ? (attrs.big_poster || attrs.small_poster || attrs.poster || attrs.thumbnail || "") : "";
  let safeThumbnail = "";
  try {
    const t = new URL(thumbnail);
    if (t.protocol === "https:" && hostAllowed(t.hostname)) safeThumbnail = t.href;
  } catch {}
  if (!attrs && !downloads.length && await checkVideo(id) === "missing") return { missing: true };
  return {
    title,
    uploader: String(uploader).slice(0, 150),
    thumbnail: safeThumbnail,
    downloads,
    mediaSources,
    downloadAllowed: downloads.length > 0,
    embedUrl,
    warning: downloads.length ? "" : "پخش‌کنندهٔ رسمی در دسترس است، اما لینک دانلود مستقیم دریافت نشد."
  };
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
      .bind(String(type).slice(0,40), String(extra.page||url.pathname).slice(0,200), String(type.startsWith("download_") && extra.downloadId ? JSON.stringify({id:String(extra.downloadId).slice(0,80),title:String(extra.title||"").slice(0,180),quality:String(extra.quality||"").slice(0,60)}) : (extra.query||"")).slice(0,400), ref.slice(0,500), refHost.slice(0,120), String(country).slice(0,8), device, session, new Date().toISOString()).run();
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

async function adminApi(request, env, url) {
  const db = getDb(env);
  if (url.pathname === "/api/admin/login" && request.method === "POST") {
    if (!env.VIDPIK_ADMIN_PASSWORD || !env.VIDPIK_ADMIN_SECRET) return json({error:"تنظیمات رمز و کلید مدیر در Cloudflare کامل نشده است."},503);
    let body={}; try { body=await request.json(); } catch {}
    if (String(body.password||"").length > 200 || body.password !== env.VIDPIK_ADMIN_PASSWORD) {
      await recordEvent(env,"admin_login_failed",request);
      return json({error:"رمز عبور نادرست است."},401);
    }
    await recordEvent(env,"admin_login",request);
    return json({token:await issueAdminToken(env),expiresIn:43200});
  }
  if (!(await validAdmin(request,env))) return json({error:"نشست مدیر معتبر نیست؛ دوباره وارد شو."},401);
  if (!db) return json({error:"پایگاه داده D1 وصل نیست. طبق فایل ADMIN-SETUP-FA.txt دیتابیس را بساز و binding با نام DB اضافه کن."},503);
  if (url.pathname === "/api/admin/feedback" && request.method === "GET") {
    const rows = await db.prepare("SELECT id,session_id,type,name,contact,message,reply,status,created_at,replied_at FROM feedback_messages ORDER BY id DESC LIMIT 300").all();
    return json({items:rows.results||[]});
  }
  if (url.pathname === "/api/admin/feedback/reply" && request.method === "POST") {
    let body={}; try { body=await request.json(); } catch { return json({error:"داده‌های پاسخ معتبر نیست."},400); }
    const id=Number(body.id), reply=String(body.reply||"").trim();
    if (!Number.isSafeInteger(id) || id<1 || reply.length<1 || reply.length>2000) return json({error:"شناسه پیام یا متن پاسخ معتبر نیست."},400);
    const result=await db.prepare("UPDATE feedback_messages SET reply=?,status='answered',replied_at=? WHERE id=?").bind(reply,new Date().toISOString(),id).run();
    if (!result.meta?.changes) return json({error:"پیام پیدا نشد."},404);
    return json({ok:true});
  }
  if (url.pathname === "/api/admin/upload-image" && request.method === "POST") {
    const bucket=env.VIDPIK_MEDIA;
    if(!bucket) return json({error:"فضای ذخیره‌سازی R2 وصل نیست؛ binding با نام VIDPIK_MEDIA لازم است."},503);
    let form; try{form=await request.formData()}catch{return json({error:"فرم آپلود معتبر نیست."},400)}
    const file=form.get("file");
    if(!file || typeof file.arrayBuffer!=="function") return json({error:"تصویری انتخاب نشده است."},400);
    const types={"image/jpeg":"jpg","image/png":"png","image/webp":"webp","image/gif":"gif"};
    if(!types[file.type] || file.size>5*1024*1024) return json({error:"فقط تصویر JPG، PNG، WebP یا GIF تا ۵ مگابایت مجاز است."},400);
    const key=`ads/${Date.now()}-${crypto.randomUUID()}.${types[file.type]}`;
    await bucket.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:file.type,cacheControl:"public, max-age=31536000, immutable"}});
    const base=String(env.VIDPIK_MEDIA_PUBLIC_URL||"").replace(/\/$/,"");
    if(!base) return json({error:"متغیر VIDPIK_MEDIA_PUBLIC_URL برای دامنه عمومی R2 تنظیم نشده است."},503);
    return json({ok:true,url:base+"/"+key});
  }
  if (url.pathname === "/api/admin/stats" && request.method === "GET") {
    const range = Math.max(1,Math.min(90,Number(url.searchParams.get("range")||7)));
    const since = new Date(Date.now()-range*86400000).toISOString();
    const one = async (sql,...args) => (await db.prepare(sql).bind(...args).first()) || {};
    const count = async type => (await one("SELECT COUNT(*) n FROM analytics_events WHERE event_type=? AND created_at>=?",type,since)).n||0;
    const total = await one("SELECT COUNT(*) total, COUNT(DISTINCT session_id) visitors FROM analytics_events WHERE created_at >= ?",since);
    const daily = await db.prepare("SELECT substr(created_at,1,10) day, SUM(event_type='page_view') views, SUM(event_type='search') searches, SUM(event_type='resolve') resolves, SUM(event_type='download_started') downloadStarted, SUM(event_type='download_complete') downloadCompleted, SUM(event_type='download_paused') downloadPaused, SUM(event_type='download_cancelled') downloadCancelled, SUM(event_type='download_failed') downloadFailed FROM analytics_events WHERE created_at>=? GROUP BY day ORDER BY day").bind(since).all();
    const topPages = await db.prepare("SELECT page,COUNT(*) views FROM analytics_events WHERE event_type='page_view' AND created_at>=? GROUP BY page ORDER BY views DESC LIMIT 8").bind(since).all();
    const sources = await db.prepare("SELECT referrer_host source,COUNT(*) visits FROM analytics_events WHERE created_at>=? GROUP BY source ORDER BY visits DESC LIMIT 8").bind(since).all();
    const countries = await db.prepare("SELECT country,COUNT(*) visits FROM analytics_events WHERE created_at>=? GROUP BY country ORDER BY visits DESC LIMIT 8").bind(since).all();
    const devices = await db.prepare("SELECT device,COUNT(*) visits FROM analytics_events WHERE created_at>=? GROUP BY device ORDER BY visits DESC").bind(since).all();
    const topSearches = await db.prepare("SELECT query_text query,COUNT(*) searches,MAX(created_at) lastSeen FROM analytics_events WHERE event_type='search' AND created_at>=? AND TRIM(query_text)<>'' GROUP BY query_text ORDER BY searches DESC,lastSeen DESC LIMIT 30").bind(since).all();
    const latestSearches = await db.prepare("SELECT query_text query,country,device,created_at FROM analytics_events WHERE event_type='search' AND created_at>=? ORDER BY id DESC LIMIT 50").bind(since).all();
    const latestDownloads = await db.prepare("SELECT event_type,query_text,session_id,created_at FROM analytics_events WHERE event_type LIKE 'download_%' AND created_at>=? ORDER BY id DESC LIMIT 2000").bind(since).all();
    const activeById = new Map();
    for (const row of latestDownloads.results||[]) {
      let meta={}; try{meta=JSON.parse(row.query_text||"{}")}catch{}
      const id=meta.id ? row.session_id+":"+meta.id : row.session_id+":"+row.query_text;
      if(!activeById.has(id)) activeById.set(id,{...row,meta});
    }
    const states=[...activeById.values()];
    const activeCutoff=Date.now()-6*60*60*1000;
    const downloadActive=states.filter(x=>["download_started","download_resumed"].includes(x.event_type) && Date.parse(x.created_at)>=activeCutoff).length;
    const downloadPaused=states.filter(x=>x.event_type==="download_paused").length;
    const downloadCompleted=await count("download_complete");
    const downloadCancelled=await count("download_cancelled");
    const downloadFailed=await count("download_failed");
    const recent = await db.prepare("SELECT event_type,page,query_text,referrer_host,country,device,created_at FROM analytics_events ORDER BY id DESC LIMIT 30").all();
    const adRows = await db.prepare("SELECT query_text ad_id,page placement,SUM(event_type='ad_impression') impressions,SUM(event_type='ad_click') clicks,COUNT(DISTINCT CASE WHEN event_type='ad_impression' THEN session_id END) unique_viewers,MAX(created_at) last_seen FROM analytics_events WHERE event_type IN ('ad_impression','ad_click') AND created_at>=? AND TRIM(query_text)<>'' GROUP BY query_text,page ORDER BY impressions DESC,clicks DESC").bind(since).all();
    const adStats = (adRows.results||[]).map(x=>({...x,ctr:Number(x.impressions)>0?Math.round(Number(x.clicks)/Number(x.impressions)*10000)/100:0}));
    return json({range,adStats,total:total.total||0,visitors:total.visitors||0,views:await count("page_view"),searches:await count("search"),resolves:await count("resolve"),downloads:(await one("SELECT COUNT(*) n FROM analytics_events WHERE event_type IN ('download_started','download') AND created_at>=?",since)).n||0,downloadCompleted,downloadPaused,downloadActive,downloadCancelled,downloadFailed,downloadIncomplete:downloadCancelled+downloadFailed,daily:daily.results||[],topPages:topPages.results||[],sources:sources.results||[],countries:countries.results||[],devices:devices.results||[],topSearches:topSearches.results||[],latestSearches:latestSearches.results||[],recent:recent.results||[]});
  }
  if (url.pathname === "/api/admin/ads" && request.method === "GET") {
    const rows = await db.prepare("SELECT setting_key,setting_value FROM site_settings WHERE setting_key LIKE 'ad_%'").all();
    const out={}; for (const r of rows.results||[]) { try { out[r.setting_key.slice(3)]=JSON.parse(r.setting_value); } catch {} }
    return json(out);
  }
  if (url.pathname === "/api/admin/ads" && request.method === "PUT") {
    let body={}; try { body=await request.json(); } catch { return json({error:"داده‌های ارسالی معتبر نیست."},400); }
    const allowed=["home"];
    const stmts=[];
    for (const key of allowed) {
      const item=body[key]||{};
      const link=String(item.url||"").trim();
      const image=String(item.image||"").trim();
      const validWebUrl=value=>{ if(!value)return true; try { const u=new URL(value); return u.protocol==="https:"||u.protocol==="http:"; } catch { return false; } };
      if (!validWebUrl(link) || !validWebUrl(image)) return json({error:"آدرس لینک و تصویر باید با http:// یا https:// شروع شود."},400);
      const value=JSON.stringify({title:String(item.title||"").slice(0,120),text:String(item.text||"").slice(0,1000),url:link,image,button:String(item.button||"مشاهده تبلیغ").slice(0,40),start:String(item.start||"").slice(0,10),end:String(item.end||"").slice(0,10),enabled:!!item.enabled});
      stmts.push(db.prepare("INSERT INTO site_settings(setting_key,setting_value,updated_at) VALUES(?,?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at").bind("ad_"+key,value,new Date().toISOString()));
    }
    await db.batch(stmts);
    return json({ok:true});
  }
  if (url.pathname === "/api/admin/searches" && request.method === "GET") {
    const limit = 100;
    const offset = Math.max(0, Math.min(10000000, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0));
    const term = String(url.searchParams.get("q") || "").trim().slice(0, 180);
    const where = "event_type='search' AND TRIM(query_text)<>''" + (term ? " AND query_text LIKE ?" : "");
    const args = term ? ["%" + term.replace(/[\\%_]/g, "\\$&") + "%"] : [];
    const totalRow = await db.prepare("SELECT COUNT(*) total FROM analytics_events WHERE " + where).bind(...args).first();
    const rows = await db.prepare("SELECT id,query_text query,country,device,created_at,referrer_host FROM analytics_events WHERE " + where + " ORDER BY id DESC LIMIT ? OFFSET ?").bind(...args, limit, offset).all();
    return json({searches:rows.results||[],total:totalRow?.total||0,offset,limit,hasMore:offset+limit<(totalRow?.total||0)});
  }
  if (url.pathname === "/api/admin/events" && request.method === "GET") {
    const rows=await db.prepare("SELECT event_type,page,query_text,referrer_host,country,device,created_at FROM analytics_events ORDER BY id DESC LIMIT 100").all();
    return json({events:rows.results||[]});
  }
  return json({error:"مسیر مدیریت پیدا نشد."},404);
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
  return {
    provider: { id: provider.id, name: provider.name },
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
function parseNamashaListing(html, baseUrl) {
  const items = []; const seen = new Set();
  for (const m of html.matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const href = (m[1].match(/href\s*=\s*"([^"]*)"/i) || m[1].match(/href\s*=\s*'([^']*)'/i) || [])[1];
    if (!href) continue;
    let u; try { u = new URL(decodeEntities(href), baseUrl); } catch { continue; }
    const idm = u.pathname.match(/^\/v\/([A-Za-z0-9_-]{4,24})(?:\/|$)/);
    if (!idm || !/(^|\.)namasha\.com$/i.test(u.hostname) || seen.has(idm[1])) continue;
    const inner = m[2];
    const img = (inner.match(/<img\b[^>]*?(?:data-src|src)\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
    const alt = (inner.match(/<img\b[^>]*?alt\s*=\s*["']([^"']*)["']/i) || [])[1] || "";
    let title = decodeEntities(inner.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().replace(/^[\d۰-۹]{1,2}:[\d۰-۹]{2}(?::[\d۰-۹]{2})?\s*/, "");
    title = (title || decodeEntities(alt) || (m[1].match(/title\s*=\s*"([^"]*)"/i) || [])[1] || "").slice(0, 200);
    if (!title) continue;
    let thumbnail = ""; try { const t = new URL(img, baseUrl); if (t.protocol === "https:" || t.protocol === "http:") { t.protocol = "https:"; thumbnail = t.href; } } catch {}
    seen.add(idm[1]);
    items.push({ title, url: "https://www.namasha.com/v/" + idm[1], thumbnail, snippet: "", uploader: "نماشا", source: "نماشا", provider: "namasha" });
  }
  return items;
}
async function searchNamasha(q, page, env) {
  const items = []; let hasMore = false;
  const push = list => { const known = new Set(items.map(i => i.url)); for (const i of list) if (!known.has(i.url)) { known.add(i.url); items.push(i); } };
  const fromGoogle = (list) => (Array.isArray(list) ? list : []).map(item => {
    let u; try { u = new URL(String(item.link || item.url || "")); } catch { return null; }
    const idm = u.pathname.match(/^\/v\/([A-Za-z0-9_-]{4,24})(?:\/|$)/);
    if (!idm || !/(^|\.)namasha\.com$/i.test(u.hostname)) return null;
    let thumbnail = String(item.thumbnail || item.pagemap?.cse_thumbnail?.[0]?.src || item.pagemap?.cse_image?.[0]?.src || "");
    try { const t = new URL(thumbnail); thumbnail = t.protocol === "https:" ? t.href : ""; } catch { thumbnail = ""; }
    return { title: String(item.title || "ویدیوی نماشا").replace(/\s*[-–|]\s*نماشا\s*$/, "").slice(0, 300), url: "https://www.namasha.com/v/" + idm[1], thumbnail, snippet: String(item.snippet || "").slice(0, 400), uploader: "نماشا", source: "نماشا", provider: "namasha" };
  }).filter(Boolean);
  try {
    if (env.SERPAPI_KEY) {
      const e = new URL("https://serpapi.com/search.json");
      e.searchParams.set("engine", "google"); e.searchParams.set("q", "site:namasha.com/v " + q); e.searchParams.set("num", "10");
      e.searchParams.set("start", String((page - 1) * 10)); e.searchParams.set("api_key", env.SERPAPI_KEY);
      const r = await fetch(e.toString(), { headers: { accept: "application/json" } });
      const b = await r.json().catch(() => null);
      if (r.ok && Array.isArray(b?.organic_results)) { push(fromGoogle(b.organic_results)); hasMore = Boolean(b.serpapi_pagination?.next); }
    } else if (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) {
      const e = new URL("https://www.googleapis.com/customsearch/v1");
      e.searchParams.set("key", env.GOOGLE_API_KEY); e.searchParams.set("cx", env.GOOGLE_CSE_ID); e.searchParams.set("q", "site:namasha.com/v " + q);
      e.searchParams.set("num", "10"); e.searchParams.set("start", String((page - 1) * 10 + 1));
      const r = await fetch(e.toString(), { headers: { accept: "application/json" } });
      const b = await r.json().catch(() => null);
      if (r.ok && Array.isArray(b?.items)) { push(fromGoogle(b.items)); hasMore = Boolean(b.queries?.nextPage?.length); }
    }
  } catch {}
  if (!items.length) {
    try {
      const e = new URL("https://www.namasha.com/search");
      e.searchParams.set("q", q); if (page > 1) e.searchParams.set("page", String(page));
      const r = await fetch(e.toString(), { headers: PAGE_HEADERS("https://www.namasha.com/"), redirect: "follow" });
      if (r.ok && /(^|\.)namasha\.com$/i.test(new URL(r.url || e.toString()).hostname)) { push(parseNamashaListing(await r.text(), r.url || e.toString())); hasMore = items.length >= 10; }
    } catch {}
  }
  return { items: items.slice(0, 20), hasMore };
}

const vidpikWorker = {
  async fetch(request, env) {
    const url = new URL(request.url);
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
      const body = `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${url.origin}/sitemap.xml\n`;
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
    if (url.pathname === "/api/ads" && request.method === "GET") {
      const db=getDb(env);
      if (!db) return json({ads:{}});
      try {
        const rows=await db.prepare("SELECT setting_key,setting_value FROM site_settings WHERE setting_key LIKE 'ad_%'").all();
        const ads={}; const today=new Date().toISOString().slice(0,10);
        for (const row of rows.results||[]) {
          try {
            const key=row.setting_key.slice(3), item=JSON.parse(row.setting_value);
            if (key === "home" && item.enabled && (!item.start || item.start<=today) && (!item.end || item.end>=today)) ads.home=item;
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
      await recordEvent(env,type,request,{query:body.query||body.adId||"",page:body.page||"/"});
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
    if (url.pathname === "/api/resolve") {
      if (request.method !== "GET") return json({ error: "فقط درخواست GET پذیرفته می‌شود." }, 405);
      const raw = url.searchParams.get("url");
      if (!raw || raw.length > 2048) return json({ error: "لینک ویدیو را وارد کن." }, 400);
      const provider = detectProvider(raw, env);
      if (!provider) return json({ error: "این سایت پشتیبانی نمی‌شود. فعلاً لینک ویدیوهای آپارات و نماشا را وارد کن." }, 400);
      await recordEvent(env, "resolve", request);
      try {
        if (provider.id === "aparat") {
          const result = await resolveAparat(raw);
          if (result.missing) return json({ error: "این ویدیو در آپارات وجود ندارد (خطای ۴۰۴)؛ ممکن است حذف شده، خصوصی شده یا لینک اشتباه باشد.", missing: true }, 404);
          return json({ ...result, provider: { id: "aparat", name: "آپارات" } });
        }
        const result = await resolveFromPage(raw, provider, env, url.origin);
        if (result.missing) return json({ error: "این ویدیو در " + provider.name + " پیدا نشد؛ ممکن است حذف شده یا لینک اشتباه باشد.", missing: true }, 404);
        return json(result);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "خطای نامشخص." }, 400);
      }
    }
    // Diagnostics for non-Aparat sources: what the Worker receives and which media links it can extract.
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
      await recordEvent(env, "download", request);
      try {
        const upstream = await dlFetchRetry(raw, {
          method: request.method,
          headers: dlUpstreamHeaders(!nativeSave && request.headers.has("range") ? request.headers.get("range") : "", target),
          redirect: "follow"
        });
        if (!targetOk(target, upstream.url || raw)) {
          return json({ error: "سرور فایل به دامنهٔ تأییدنشده هدایت شد؛ دانلود متوقف شد." }, 502);
        }
        if (!upstream.ok && upstream.status !== 206) {
          return json({ error: "دریافت فایل ویدیو ناموفق بود (HTTP " + upstream.status + ")." }, 502);
        }
        if (nativeSave && upstream.status === 206) {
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
          "accept-ranges": nativeSave ? "none" : (upstream.headers.get("accept-ranges") || "bytes")
        });
        for (const name of ["content-length", "content-range"]) {
          const value = upstream.headers.get(name);
          if (value && !(nativeSave && name === "content-range")) headers.set(name, value);
        }
        return new Response(request.method === "HEAD" ? null : upstream.body, {
          status: nativeSave ? 200 : upstream.status,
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
