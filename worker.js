// YouTube + Instagram control Worker (শুধু নিজের অ্যাকাউন্টের জন্য, অফিসিয়াল API)
const YT = "https://www.googleapis.com/youtube/v3";
const YT_UPLOAD = "https://www.googleapis.com/upload/youtube/v3";
const IG = "https://graph.instagram.com/v26.0";
class HttpError extends Error {
    status;
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
// ---------- helpers ----------
function str(b, key) {
    const v = b[key];
    if (typeof v !== "string" || !v.trim())
        throw new HttpError(400, `"${key}" is required`);
    return v;
}
function opt(b, key) {
    return typeof b[key] === "string" ? b[key] : undefined;
}
// IDs go into upstream URLs, so only allow safe characters
function id(value) {
    if (!value || !/^[A-Za-z0-9_\-=.]+$/.test(value) || /^\.+$/.test(value)) {
        throw new HttpError(400, "Missing or invalid id");
    }
    return value;
}
async function readJson(req) {
    const data = await req.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new HttpError(400, "JSON object body required");
    }
    return data;
}
async function call(url, init = {}) {
    const res = await fetch(url, init);
    const text = await res.text();
    if (!res.ok) {
        console.error("Upstream error", res.status, text);
        throw new HttpError(res.status, text.slice(0, 1000));
    }
    return (text ? JSON.parse(text) : { ok: true });
}
async function isAuthorized(req, env) {
    if (!env.ADMIN_API_KEY)
        return false;
    const enc = new TextEncoder();
    const [a, b] = await Promise.all([
        crypto.subtle.digest("SHA-256", enc.encode(req.headers.get("Authorization") ?? "")),
        crypto.subtle.digest("SHA-256", enc.encode(`Bearer ${env.ADMIN_API_KEY}`)),
    ]);
    return crypto.subtle.timingSafeEqual(a, b);
}
// ---------- YouTube ----------
async function googleToken(env) {
    const data = await call("https://oauth2.googleapis.com/token", {
        method: "POST",
        body: new URLSearchParams({
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            refresh_token: env.GOOGLE_REFRESH_TOKEN,
            grant_type: "refresh_token",
        }),
    });
    return data.access_token;
}
// privacy: public | unlisted | private; publishAt দিলে শিডিউল হবে
function videoStatus(b) {
    const publishAt = opt(b, "publishAt");
    const privacy = opt(b, "privacy");
    if (publishAt) {
        const time = Date.parse(publishAt);
        if (Number.isNaN(time) || time <= Date.now())
            throw new HttpError(400, "publishAt must be a future ISO date");
        if (privacy && privacy !== "private")
            throw new HttpError(400, "Scheduled videos must be private");
        return { privacyStatus: "private", publishAt: new Date(time).toISOString() };
    }
    if (privacy && !["public", "unlisted", "private"].includes(privacy)) {
        throw new HttpError(400, "privacy must be public, unlisted or private");
    }
    return privacy ? { privacyStatus: privacy } : {};
}
async function youtube(req, env, url) {
    const route = `${req.method} ${url.pathname.replace("/youtube", "")}`;
    const q = url.searchParams;
    const auth = { Authorization: `Bearer ${await googleToken(env)}` };
    const json = (method, body) => ({
        method,
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const page = q.get("pageToken") ? `&pageToken=${encodeURIComponent(q.get("pageToken"))}` : "";
    switch (route) {
        case "GET /videos": {
            const ch = await call(`${YT}/channels?part=contentDetails&mine=true`, { headers: auth });
            const playlist = ch.items?.[0]?.contentDetails.relatedPlaylists.uploads;
            if (!playlist)
                throw new HttpError(404, "No channel found");
            return call(`${YT}/playlistItems?part=snippet,status&maxResults=25&playlistId=${playlist}${page}`, { headers: auth });
        }
        // Upload session তৈরি করে; ভিডিও ফাইল সরাসরি uploadUrl-এ PUT করবেন
        case "POST /upload": {
            const b = await readJson(req);
            const res = await fetch(`${YT_UPLOAD}/videos?uploadType=resumable&part=snippet,status`, {
                method: "POST",
                headers: { ...auth, "Content-Type": "application/json", "X-Upload-Content-Type": "video/*" },
                body: JSON.stringify({
                    snippet: {
                        title: str(b, "title"),
                        description: opt(b, "description") ?? "",
                        tags: Array.isArray(b.tags) ? b.tags : [],
                        categoryId: opt(b, "categoryId") ?? "22",
                    },
                    status: {
                        privacyStatus: "private", // নিরাপদ ডিফল্ট
                        selfDeclaredMadeForKids: b.madeForKids === true,
                        ...videoStatus(b),
                    },
                }),
            });
            const uploadUrl = res.headers.get("Location");
            if (!res.ok || !uploadUrl)
                throw new HttpError(res.ok ? 502 : res.status, await res.text());
            return { uploadUrl };
        }
        // Title, description, tags, privacy, schedule বদলানো
        case "PATCH /video": {
            const videoId = id(q.get("id"));
            const b = await readJson(req);
            const current = await call(`${YT}/videos?part=snippet,status&id=${videoId}`, { headers: auth });
            const video = current.items?.[0];
            if (!video)
                throw new HttpError(404, "Video not found");
            // update পুরো part প্রতিস্থাপন করে, তাই আগের মানগুলো রেখে merge করা হচ্ছে
            const snippet = {
                title: opt(b, "title") ?? video.snippet.title,
                description: opt(b, "description") ?? video.snippet.description,
                tags: Array.isArray(b.tags) ? b.tags : video.snippet.tags,
                categoryId: opt(b, "categoryId") ?? video.snippet.categoryId,
                defaultLanguage: video.snippet.defaultLanguage,
            };
            const status = { ...video.status, ...videoStatus(b) };
            if (opt(b, "privacy") && !opt(b, "publishAt"))
                delete status.publishAt;
            return call(`${YT}/videos?part=snippet,status`, json("PUT", { id: videoId, snippet, status }));
        }
        case "DELETE /video":
            return call(`${YT}/videos?id=${id(q.get("id"))}`, { method: "DELETE", headers: auth });
        // Body = JPG/PNG ফাইল, সর্বোচ্চ 2MB
        case "POST /thumbnail": {
            const videoId = id(q.get("videoId"));
            const type = req.headers.get("Content-Type") ?? "";
            if (!["image/jpeg", "image/png"].includes(type))
                throw new HttpError(415, "Send image/jpeg or image/png");
            const image = await req.arrayBuffer();
            if (!image.byteLength || image.byteLength > 2 * 1024 * 1024)
                throw new HttpError(413, "Image must be 1B to 2MB");
            return call(`${YT_UPLOAD}/thumbnails/set?uploadType=media&videoId=${videoId}`, {
                method: "POST", headers: { ...auth, "Content-Type": type }, body: image,
            });
        }
        case "GET /comments":
            return call(`${YT}/commentThreads?part=snippet,replies&maxResults=50&videoId=${id(q.get("videoId"))}${page}`, { headers: auth });
        case "POST /comment": {
            const b = await readJson(req);
            return call(`${YT}/commentThreads?part=snippet`, json("POST", {
                snippet: { videoId: id(str(b, "videoId")), topLevelComment: { snippet: { textOriginal: str(b, "text") } } },
            }));
        }
        case "POST /reply": {
            const b = await readJson(req);
            return call(`${YT}/comments?part=snippet`, json("POST", {
                snippet: { parentId: id(str(b, "commentId")), textOriginal: str(b, "text") },
            }));
        }
        case "PATCH /comment": {
            const b = await readJson(req);
            return call(`${YT}/comments?part=snippet`, json("PUT", {
                id: id(q.get("id")), snippet: { textOriginal: str(b, "text") },
            }));
        }
        case "POST /moderate": {
            const b = await readJson(req);
            const status = str(b, "status");
            if (!["published", "heldForReview", "rejected"].includes(status))
                throw new HttpError(400, "Invalid status");
            return call(`${YT}/comments/setModerationStatus?id=${id(str(b, "commentId"))}&moderationStatus=${status}`, { method: "POST", headers: auth });
        }
        case "DELETE /comment":
            return call(`${YT}/comments?id=${id(q.get("id"))}`, { method: "DELETE", headers: auth });
        default:
            throw new HttpError(404, "Unknown YouTube route");
    }
}
// ---------- Instagram ----------
async function igToken(env) {
    return (await env.TOKENS.get("ig_token")) ?? env.IG_ACCESS_TOKEN;
}
async function instagram(req, env, url) {
    const route = `${req.method} ${url.pathname.replace("/instagram", "")}`;
    const q = url.searchParams;
    const me = id(env.IG_USER_ID);
    const auth = { Authorization: `Bearer ${await igToken(env)}` };
    const get = (path) => call(`${IG}/${path}`, { headers: auth });
    const post = (path, body = {}) => call(`${IG}/${path}`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const after = q.get("after") ? `&after=${encodeURIComponent(q.get("after"))}` : "";
    switch (route) {
        // একবার চালালে Instagram নতুন মেসেজ webhook-এ পাঠাবে
        case "POST /subscribe":
            return post(`me/subscribed_apps?subscribed_fields=messages`);
        case "GET /media":
            return get(`${me}/media?fields=id,caption,media_type,permalink,timestamp${after}`);
        // ধাপ ১: container তৈরি
        case "POST /media": {
            const b = await readJson(req);
            const videoUrl = opt(b, "videoUrl");
            const media = videoUrl ? { media_type: "REELS", video_url: videoUrl } : { image_url: str(b, "imageUrl") };
            return post(`${me}/media`, { ...media, caption: opt(b, "caption") ?? "" });
        }
        case "GET /status":
            return get(`${id(q.get("containerId"))}?fields=status_code,status`);
        // ধাপ ২: status FINISHED হলে publish
        case "POST /publish": {
            const b = await readJson(req);
            return post(`${me}/media_publish`, { creation_id: id(str(b, "containerId")) });
        }
        case "GET /comments":
            return get(`${id(q.get("mediaId"))}/comments?fields=id,text,username,timestamp,hidden,replies{id,text,username}${after}`);
        case "POST /comment": {
            const b = await readJson(req);
            return post(`${id(str(b, "mediaId"))}/comments`, { message: str(b, "text") });
        }
        case "POST /reply": {
            const b = await readJson(req);
            return post(`${id(str(b, "commentId"))}/replies`, { message: str(b, "text") });
        }
        case "POST /hide": {
            const b = await readJson(req);
            return post(`${id(str(b, "commentId"))}?hide=${b.hide !== false}`);
        }
        case "DELETE /comment":
            return call(`${IG}/${id(q.get("id"))}`, { method: "DELETE", headers: auth });
        case "GET /conversations":
            return get(`${me}/conversations?platform=instagram${after}`);
        case "GET /messages":
            return get(`${id(q.get("conversationId"))}?fields=messages{id,from,to,message,created_time}`);
        // DM: userId (২৪ ঘণ্টার window) অথবা commentId (private reply, ৭ দিনের মধ্যে একবার)
        case "POST /message": {
            const b = await readJson(req);
            const commentId = opt(b, "commentId");
            const recipient = commentId ? { comment_id: id(commentId) } : { id: id(str(b, "userId")) };
            return post(`${me}/messages`, { recipient, message: { text: str(b, "text") } });
        }
        default:
            throw new HttpError(404, "Unknown Instagram route");
    }
}
// ---------- webhook (আসা মেসেজ) ----------
async function validSignature(raw, header, secret) {
    const hex = header.replace("sha256=", "");
    if (!/^[0-9a-f]{64}$/.test(hex))
        return false;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const sig = new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
    return crypto.subtle.verify("HMAC", key, sig, enc.encode(raw));
}
async function autoReply(data, env) {
    if (!env.AUTO_REPLY)
        return;
    for (const event of (data.entry ?? []).flatMap((e) => e.messaging ?? [])) {
        const sender = event.sender?.id;
        const mid = event.message?.mid;
        // নিজের পাঠানো মেসেজে রিপ্লাই নয় (নইলে loop হবে)
        if (!sender || !mid || event.message?.is_echo || sender === env.IG_USER_ID)
            continue;
        // একই user-কে ঘণ্টায় একবার
        const seen = `replied:${sender}`;
        if (await env.TOKENS.get(seen))
            continue;
        await env.TOKENS.put(seen, mid, { expirationTtl: 3600 });
        await call(`${IG}/${id(env.IG_USER_ID)}/messages`, {
            method: "POST",
            headers: { Authorization: `Bearer ${await igToken(env)}`, "Content-Type": "application/json" },
            body: JSON.stringify({ recipient: { id: sender }, message: { text: env.AUTO_REPLY } }),
        });
    }
}
async function webhook(req, env, url, ctx) {
    const q = url.searchParams;
    if (req.method === "GET") {
        const ok = env.IG_VERIFY_TOKEN && q.get("hub.mode") === "subscribe" && q.get("hub.verify_token") === env.IG_VERIFY_TOKEN;
        return ok ? new Response(q.get("hub.challenge")) : new Response("Forbidden", { status: 403 });
    }
    if (req.method !== "POST")
        return new Response("Method not allowed", { status: 405 });
    const raw = await req.text();
    const header = req.headers.get("X-Hub-Signature-256") ?? "";
    if (!env.IG_APP_SECRET || !(await validSignature(raw, header, env.IG_APP_SECRET))) {
        return new Response("Bad signature", { status: 401 });
    }
    ctx.waitUntil(autoReply(JSON.parse(raw), env).catch((e) => console.error("Auto reply failed", e)));
    return new Response("OK");
}
// ---------- setup পেজ ----------
const SETUP_HTML = `<!doctype html><html lang="bn"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Setup</title>
<style>body{font-family:sans-serif;max-width:600px;margin:auto;padding:16px}
input,textarea,button{width:100%;box-sizing:border-box;padding:10px;margin:4px 0}pre{white-space:pre-wrap;word-break:break-all}</style>
<h2>সেটআপ</h2>
<ol>
<li><a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com">YouTube Data API চালু করুন</a></li>
<li><a href="https://console.cloud.google.com/apis/credentials">Google OAuth client বানান</a></li>
<li><a href="https://developers.google.com/oauthplayground">Refresh token নিন</a></li>
<li><a href="https://developers.facebook.com/apps">Meta app বানান</a></li>
<li><a href="https://dash.cloudflare.com">Cloudflare-এ secret বসান</a></li>
</ol>
<p>Webhook URL: <code id="hook"></code></p>
<input id="key" type="password" placeholder="ADMIN_API_KEY">
<button onclick="run('/status')">সেটিং পরীক্ষা করুন</button>
<button onclick="run('/instagram/subscribe','POST')">মেসেজ webhook চালু করুন</button>
<button onclick="run('/instagram/conversations')">DM তালিকা</button>
<input id="cid" placeholder="conversation ID">
<button onclick="run('/instagram/messages?conversationId='+encodeURIComponent(v('cid')))">মেসেজ পড়ুন</button>
<h3>রিপ্লাই দিন</h3>
<input id="uid" placeholder="user ID (মেসেজের from.id)">
<textarea id="text" placeholder="আপনার উত্তর"></textarea>
<button onclick="run('/instagram/message','POST',{userId:v('uid'),text:v('text')})">পাঠান</button>
<pre id="out"></pre>
<script>
const v=i=>document.getElementById(i).value.trim();
document.getElementById('hook').textContent=location.origin+'/webhook';
async function run(path,method='GET',body){
  const out=document.getElementById('out');out.textContent='...';
  try{
    const r=await fetch(path,{method,headers:{Authorization:'Bearer '+v('key')},body:body&&JSON.stringify(body)});
    out.textContent=r.status+' '+JSON.stringify(await r.json(),null,2);
  }catch(e){out.textContent=String(e)}
}
</script></html>`;
const SETTINGS = ["ADMIN_API_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN",
    "IG_USER_ID", "IG_ACCESS_TOKEN", "IG_APP_SECRET", "IG_VERIFY_TOKEN", "AUTO_REPLY", "TOKENS"];
// ---------- entry ----------
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export default {
    async fetch(request, env, ctx) {
        const reply = (data, status = 200) => Response.json(data, { status, headers: HEADERS });
        try {
            const url = new URL(request.url);
            if (url.pathname === "/webhook")
                return await webhook(request, env, url, ctx);
            if (url.pathname === "/setup" && request.method === "GET") {
                return new Response(SETUP_HTML, { headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" } });
            }
            const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
            if (env.LIMITER && !(await env.LIMITER.limit({ key: ip })).success)
                return reply({ error: "Too many requests" }, 429);
            if (!(await isAuthorized(request, env)))
                return reply({ error: "Unauthorized" }, 401);
            // কোন সেটিং বসানো আছে (মান দেখায় না)
            if (url.pathname === "/status")
                return reply(Object.fromEntries(SETTINGS.map((k) => [k, Boolean(env[k])])));
            if (url.pathname.startsWith("/youtube/"))
                return reply(await youtube(request, env, url));
            if (url.pathname.startsWith("/instagram/"))
                return reply(await instagram(request, env, url));
            return reply({ error: "Not found" }, 404);
        }
        catch (error) {
            if (error instanceof HttpError)
                return reply({ error: error.message }, error.status);
            console.error(error);
            return reply({ error: "Internal error" }, 500);
        }
    },
    // সাপ্তাহিক cron: Instagram long-lived token (৬০ দিন) রিফ্রেশ
    async scheduled(_event, env) {
        const params = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: await igToken(env) });
        const data = await call(`https://graph.instagram.com/refresh_access_token?${params}`);
        await env.TOKENS.put("ig_token", data.access_token);
    },
};
