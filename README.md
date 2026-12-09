# Social Control Worker

## ১. Google (YouTube)
1. Google Cloud Console-এ project বানিয়ে **YouTube Data API v3** চালু করুন।
2. OAuth client (Web application) বানান। Redirect URI: `https://developers.google.com/oauthplayground`
3. OAuth consent screen "In production" করুন (Testing অবস্থায় refresh token ৭ দিনে শেষ হয়)।
4. OAuth Playground > gear icon > "Use your own OAuth credentials"। Scope:
   - `https://www.googleapis.com/auth/youtube.force-ssl`
   - `https://www.googleapis.com/auth/youtube.upload`
5. Refresh token কপি করুন।

## ২. Instagram
1. অ্যাকাউন্টটি Business বা Creator হতে হবে।
2. developers.facebook.com-এ app বানিয়ে "Instagram API with Instagram Login" যোগ করুন।
3. Permission: `instagram_business_basic`, `instagram_business_content_publish`,
   `instagram_business_manage_comments`, `instagram_business_manage_messages`
4. Long-lived access token ও Instagram user ID নিন।

## ৩. Deploy
```bash
npm create cloudflare@latest social-control   # Hello World, TypeScript
cd social-control                             # src/index.ts ও wrangler.jsonc বদলান
npx wrangler kv namespace create TOKENS       # id টি wrangler.jsonc-এ বসান
npx wrangler secret put ADMIN_API_KEY         # লম্বা random string
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put IG_USER_ID
npx wrangler secret put IG_ACCESS_TOKEN
npx wrangler deploy
```
নতুন IG token বসালে KV-র পুরনোটি মুছুন:
`npx wrangler kv key delete ig_token --binding TOKENS --remote`

## ৪. Routes
সব request-এ `Authorization: Bearer <ADMIN_API_KEY>` লাগবে।

| YouTube | কাজ |
|---|---|
| GET /youtube/videos | ভিডিও তালিকা |
| POST /youtube/upload | upload URL |
| PATCH /youtube/video?id= | title, description, privacy, publishAt |
| DELETE /youtube/video?id= | ভিডিও মোছা |
| POST /youtube/thumbnail?videoId= | thumbnail |
| GET /youtube/comments?videoId= | comment পড়া |
| POST /youtube/comment | {videoId, text} |
| POST /youtube/reply | {commentId, text} |
| PATCH /youtube/comment?id= | {text} |
| POST /youtube/moderate | {commentId, status} |
| DELETE /youtube/comment?id= | মোছা |

| Instagram | কাজ |
|---|---|
| GET /instagram/media | post তালিকা |
| POST /instagram/media | {imageUrl বা videoUrl, caption} |
| GET /instagram/status?containerId= | প্রস্তুত কিনা |
| POST /instagram/publish | {containerId} |
| GET /instagram/comments?mediaId= | comment পড়া |
| POST /instagram/comment | {mediaId, text} |
| POST /instagram/reply | {commentId, text} |
| POST /instagram/hide | {commentId, hide} |
| DELETE /instagram/comment?id= | মোছা |
| GET /instagram/conversations | DM তালিকা |
| GET /instagram/messages?conversationId= | DM পড়া |
| POST /instagram/message | {userId বা commentId, text} |

## ৫. উদাহরণ
```bash
URL=https://social-control.<subdomain>.workers.dev
AUTH="Authorization: Bearer $ADMIN_API_KEY"

# শিডিউল করা upload (ভবিষ্যতের তারিখ দিন)
curl -X POST $URL/youtube/upload -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"title":"My video","publishAt":"2027-01-15T18:00:00+05:30"}'
# উত্তরে পাওয়া uploadUrl-এ ফাইল পাঠান
curl -X PUT "<uploadUrl>" -H "Content-Type: video/mp4" --data-binary @video.mp4

# unlisted করা
curl -X PATCH "$URL/youtube/video?id=VIDEO_ID" -H "$AUTH" \
  -H "Content-Type: application/json" -d '{"privacy":"unlisted"}'

# thumbnail
curl -X POST "$URL/youtube/thumbnail?videoId=VIDEO_ID" -H "$AUTH" \
  -H "Content-Type: image/jpeg" --data-binary @thumb.jpg
```

## ৬. মেসেজের রিপ্লাই
- **নিজে রিপ্লাই:** `https://<আপনার-worker>.workers.dev/setup` খুলুন, DM তালিকা > মেসেজ পড়ুন > রিপ্লাই।
- **অটো-রিপ্লাই:**
  1. Secret যোগ করুন: `IG_APP_SECRET`, `IG_VERIFY_TOKEN` (নিজের বানানো গোপন শব্দ), `AUTO_REPLY` (উত্তরের লেখা)।
  2. Meta app > Webhooks: Callback URL `.../webhook`, Verify token একই দিন, `messages` subscribe করুন।
  3. `/setup` পেজে "মেসেজ webhook চালু করুন" চাপুন।
  4. আসল ব্যবহারকারীর মেসেজ পেতে Meta-র নিয়মে app **Live**, **Advanced Access** ও **Business Verification** লাগে।
- একই ব্যক্তিকে ঘণ্টায় সাধারণত একবারই অটো-রিপ্লাই যায়।

## ৭. শুধু ফোন থেকে সেটআপ (Redmi সহ)
1. dash.cloudflare.com > Workers & Pages > Create > Hello World > Deploy।
2. Edit code > সব মুছে `worker.js`-এর কোড পেস্ট করুন > Deploy।
3. Storage & Databases > KV-তে namespace বানান; Worker > Bindings-এ `TOKENS` নামে যুক্ত করুন।
4. Worker > Settings > Variables and Secrets-এ সব মান **Secret** হিসেবে বসান।
5. Settings > Triggers > Cron: `0 3 * * 1`
6. Settings > Runtime: compatibility date `2025-03-07`, flag `nodejs_compat`।
7. `/setup` খুলে "সেটিং পরীক্ষা করুন" চাপুন।

এই পদ্ধতিতে rate limit থাকে না, তাই `ADMIN_API_KEY` অবশ্যই লম্বা ও random রাখুন। Rate limit চাইলে wrangler দিয়ে deploy করুন।
