'use strict';
/**
 * Backend منصة الفيديوهات — Node.js بدون أي مكتبات خارجية.
 * - قاعدة بيانات JSON على القرص (data/db.json) تكفي للبداية وتُنقل لاحقًا إلى PostgreSQL عند الحاجة.
 * - التخزين الثابت: DATA_DIR لمجلد قاعدة البيانات وUPLOAD_DIR لمجلد الفيديوهات من متغيرات
 *   البيئة إن وُجدا (مثل Railway Volume على /data)، وإلا data/ وuploads/ بجانب المشروع.
 *   يُنشأ المجلدان تلقائيًا عند البدء.
 * - رفع فيديو محمي بكلمة سر من متغير البيئة UPLOAD_PASSWORD (لا توجد كلمة سر افتراضية في الكود).
 * - بث ملفات الفيديو مع دعم Range لتقديم/تأخير التشغيل.
 * - إشعارات: GET /api/events/latest للفحص الدوري من التطبيق + إشعار فوري FCM HTTP v1
 *   إلى topic اسمه new_videos عند رفع فيديو، بحساب خدمة Firebase من متغيرات البيئة.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const UPLOAD_PASSWORD = process.env.UPLOAD_PASSWORD || '';
const MAX_UPLOAD_BYTES = parseInt(process.env.MAX_UPLOAD_MB || '200', 10) * 1024 * 1024;
const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/x-m4v', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.3gp': 'video/3gpp'
};
const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

// ---------- قاعدة البيانات ----------
function loadDb() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!Array.isArray(db.videos)) db.videos = [];
    if (!Array.isArray(db.devices)) db.devices = [];
    return db;
  } catch { return { videos: [], devices: [] }; }
}
let db = loadDb();
function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- أدوات ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Upload-Password',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
  });
  res.end(body);
}
function checkPassword(given) {
  if (!UPLOAD_PASSWORD) return false;
  if (!given) return false;
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(UPLOAD_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function publicVideo(req, v) {
  const host = req.headers.host || ('localhost:' + PORT);
  const base = 'http://' + host;
  if (v.type === 'youtube' && v.youtubeId) {
    return {
      id: v.id, type: 'youtube', youtubeId: v.youtubeId,
      title: v.title, description: v.description, category: v.category,
      views: v.views, createdAt: v.createdAt, durationSec: v.durationSec || null,
      videoUrl: 'https://www.youtube.com/watch?v=' + encodeURIComponent(v.youtubeId),
      embedUrl: 'https://www.youtube.com/embed/' + encodeURIComponent(v.youtubeId),
      thumbnailUrl: 'https://img.youtube.com/vi/' + encodeURIComponent(v.youtubeId) + '/hqdefault.jpg'
    };
  }
  return {
    id: v.id, type: 'upload', youtubeId: null,
    title: v.title, description: v.description, category: v.category,
    views: v.views, createdAt: v.createdAt, durationSec: v.durationSec || null,
    videoUrl: base + '/media/' + encodeURIComponent(v.fileName),
    thumbnailUrl: v.thumbName ? base + '/media/' + encodeURIComponent(v.thumbName) : null
  };
}
/** استخراج معرّف فيديو يوتيوب من روابط watch وyoutu.be وShorts وlive وembed. */
function parseYouTubeId(input) {
  let u;
  try { u = new URL(String(input || '').trim()); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const idOk = (id) => /^[A-Za-z0-9_-]{6,20}$/.test(id || '') ? id : null;
  if (host === 'youtu.be') return idOk(u.pathname.split('/').filter(Boolean)[0]);
  if (!['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 'watch') return idOk(u.searchParams.get('v'));
  if (['shorts', 'live', 'embed', 'v'].includes(parts[0])) return idOk(parts[1]);
  return null;
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('الملف أكبر من الحد المسموح'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
/** محلل multipart/form-data بسيط بدون مكتبات. */
function parseMultipart(buf, contentType) {
  const m = /boundary=(.+)$/.exec(contentType || '');
  if (!m) throw Object.assign(new Error('طلب رفع غير صالح'), { code: 400 });
  const boundary = Buffer.from('--' + m[1].trim().replace(/^"|"$/g, ''));
  const fields = {}; const files = {};
  let start = buf.indexOf(boundary);
  while (start !== -1) {
    const headerEnd = buf.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const header = buf.slice(start + boundary.length, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    let next = buf.indexOf(boundary, dataStart);
    if (next === -1) break;
    let dataEnd = next;
    if (buf[dataEnd - 2] === 13 && buf[dataEnd - 1] === 10) dataEnd -= 2; // CRLF قبل الحد
    const nameM = /name="([^"]+)"/.exec(header);
    const fileM = /filename="([^"]*)"/.exec(header);
    if (nameM) {
      if (fileM && fileM[1]) {
        files[nameM[1]] = { fileName: fileM[1], data: buf.slice(dataStart, dataEnd) };
      } else {
        fields[nameM[1]] = buf.slice(dataStart, dataEnd).toString('utf8');
      }
    }
    if (buf[next + boundary.length] === 45 && buf[next + boundary.length + 1] === 45) break; // -- النهاية
    start = next;
  }
  return { fields, files };
}

// ---------- إشعارات FCM HTTP v1 إلى topic new_videos ----------
// بيانات حساب الخدمة من البيئة فقط، ولا توجد أي مفاتيح في الكود:
//   FIREBASE_SERVICE_ACCOUNT_JSON  محتوى ملف حساب الخدمة JSON كاملًا، أو
//   FIREBASE_SERVICE_ACCOUNT_FILE  مسار ملف حساب الخدمة على السيرفر
//   FIREBASE_PROJECT_ID            اختياري، وإلا يُؤخذ من حساب الخدمة
const FCM_TOPIC = 'new_videos';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function loadServiceAccount(env) {
  env = env || process.env;
  try {
    if (env.FIREBASE_SERVICE_ACCOUNT_JSON) return JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (env.FIREBASE_SERVICE_ACCOUNT_FILE) {
      return JSON.parse(fs.readFileSync(env.FIREBASE_SERVICE_ACCOUNT_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('FCM: تعذر قراءة بيانات حساب الخدمة:', e.message);
  }
  return null;
}
const serviceAccount = loadServiceAccount();
const FCM_PROJECT_ID = process.env.FIREBASE_PROJECT_ID ||
  (serviceAccount && serviceAccount.project_id) || '';

function base64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
/** بناء JWT موقّع RS256 لطلب OAuth token من Google (مكتبات Node المدمجة فقط). */
function createServiceAccountJwt(sa, nowSec) {
  const now = nowSec || Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: sa.client_email,
    scope: FCM_SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const signingInput = header + '.' + claims;
  const signature = crypto.createSign('RSA-SHA256').update(signingInput).sign(sa.private_key);
  return signingInput + '.' + base64url(signature);
}
let fcmTokenCache = { token: null, expiresAt: 0 };
async function getFcmAccessToken() {
  if (fcmTokenCache.token && Date.now() < fcmTokenCache.expiresAt - 60000) {
    return fcmTokenCache.token;
  }
  const jwt = createServiceAccountJwt(serviceAccount);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error('OAuth token failed: HTTP ' + res.status);
  }
  fcmTokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000
  };
  return fcmTokenCache.token;
}
/** رسالة FCM HTTP v1 إلى topic new_videos. */
function buildFcmMessage(video) {
  return {
    message: {
      topic: FCM_TOPIC,
      notification: { title: 'فيديو جديد على المنصة', body: video.title },
      data: { videoId: String(video.id), title: String(video.title) },
      android: {
        priority: 'HIGH',
        notification: { channel_id: 'new_videos' }
      }
    }
  };
}
let fcmDisabledLogged = false;
async function notifyFcm(video) {
  if (!serviceAccount || !FCM_PROJECT_ID) {
    if (!fcmDisabledLogged) {
      fcmDisabledLogged = true;
      console.warn('FCM: الإرسال الفوري معطّل — اضبط FIREBASE_SERVICE_ACCOUNT_JSON أو ' +
        'FIREBASE_SERVICE_ACCOUNT_FILE في متغيرات بيئة السيرفر لتفعيله. ' +
        'الفحص الدوري من التطبيق يعمل كبديل.');
    }
    return { sent: false, reason: 'not-configured' };
  }
  try {
    const token = await getFcmAccessToken();
    const res = await fetch(
      'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(FCM_PROJECT_ID) + '/messages:send',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token
        },
        body: JSON.stringify(buildFcmMessage(video))
      });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('FCM: فشل الإرسال HTTP ' + res.status + ' ' + text.slice(0, 200));
      return { sent: false, reason: 'http-' + res.status };
    }
    console.log('FCM: أُرسل إشعار فيديو جديد إلى topic ' + FCM_TOPIC);
    return { sent: true };
  } catch (e) {
    console.error('FCM error:', e.message);
    return { sent: false, reason: e.message };
  }
}

// ---------- بث الملفات مع Range ----------
function serveMedia(req, res, name) {
  const safe = path.basename(decodeURIComponent(name));
  const file = path.join(UPLOAD_DIR, safe);
  if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'الملف غير موجود' });
  const ext = path.extname(safe).toLowerCase();
  const type = VIDEO_TYPES[ext] || IMAGE_TYPES[ext] || 'application/octet-stream';
  const size = fs.statSync(file).size;
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      return res.end();
    }
    end = Math.min(end, size - 1);
    res.writeHead(206, {
      'Content-Type': type, 'Content-Length': end - start + 1,
      'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
      'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*'
    });
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Type': type, 'Content-Length': size,
      'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*'
    });
    fs.createReadStream(file).pipe(res);
  }
}

// ---------- الخادم ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'OPTIONS') return sendJson(res, 204, {});

    if (p === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
        '<title>منصة الفيديوهات</title><body style="font-family:sans-serif;background:#0f0f0f;color:#eee;text-align:center;padding:40px">' +
        '<h1>منصة الفيديوهات</h1><p>السيرفر شغال. المشاهدة والإضافة من تطبيق الأندرويد.</p>' +
        '<p>عدد الفيديوهات: ' + db.videos.length + '</p></body></html>');
    }
    if (p === '/api/health') return sendJson(res, 200, {
      ok: true, videos: db.videos.length, uploadConfigured: !!UPLOAD_PASSWORD,
      fcmConfigured: !!(serviceAccount && FCM_PROJECT_ID), fcmTopic: FCM_TOPIC
    });

    if (p === '/api/categories' && req.method === 'GET') {
      const cats = [...new Set(db.videos.map((v) => v.category).filter(Boolean))];
      return sendJson(res, 200, { categories: cats });
    }

    if (p === '/api/videos' && req.method === 'GET') {
      const q = (url.searchParams.get('q') || '').trim();
      const cat = (url.searchParams.get('category') || '').trim();
      const sort = url.searchParams.get('sort') || 'new';
      let list = db.videos.slice();
      if (cat) list = list.filter((v) => v.category === cat);
      if (q) list = list.filter((v) => (v.title + ' ' + v.description).includes(q));
      list.sort((a, b) => sort === 'views' ? b.views - a.views : b.createdAt - a.createdAt);
      return sendJson(res, 200, { videos: list.map((v) => publicVideo(req, v)) });
    }

    if (p === '/api/events/latest' && req.method === 'GET') {
      const since = parseInt(url.searchParams.get('since') || '0', 10);
      const fresh = db.videos.filter((v) => v.createdAt > since)
        .sort((a, b) => b.createdAt - a.createdAt);
      return sendJson(res, 200, {
        serverTime: Date.now(),
        latest: fresh.length ? publicVideo(req, fresh[0]) : null,
        newCount: fresh.length
      });
    }

    if (p === '/api/devices/register' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      if (!body.token) return sendJson(res, 400, { error: 'token مطلوب' });
      if (!db.devices.some((d) => d.token === body.token)) {
        db.devices.push({ token: String(body.token), createdAt: Date.now() });
        saveDb();
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/videos/youtube' && req.method === 'POST') {
      if (!UPLOAD_PASSWORD) return sendJson(res, 503, { error: 'الإضافة غير مفعّلة: اضبط UPLOAD_PASSWORD في إعدادات السيرفر' });
      let body;
      try { body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); }
      catch { return sendJson(res, 400, { error: 'طلب غير صالح' }); }
      const password = req.headers['x-upload-password'] || body.password || '';
      if (!checkPassword(password)) return sendJson(res, 401, { error: 'كلمة سر الرفع غير صحيحة' });
      const youtubeId = parseYouTubeId(body.url);
      if (!youtubeId) return sendJson(res, 400, { error: 'رابط يوتيوب غير صالح' });
      const title = String(body.title || '').trim();
      if (!title) return sendJson(res, 400, { error: 'عنوان الفيديو مطلوب' });
      const video = {
        id: crypto.randomUUID(), type: 'youtube', youtubeId, title,
        description: String(body.description || '').trim(),
        category: String(body.category || 'عام').trim() || 'عام',
        fileName: null, thumbName: null, views: 0, createdAt: Date.now(), durationSec: null
      };
      db.videos.push(video);
      saveDb();
      notifyFcm(video);
      return sendJson(res, 201, { video: publicVideo(req, video) });
    }

    if (p === '/api/videos' && req.method === 'POST') {
      if (!UPLOAD_PASSWORD) return sendJson(res, 503, { error: 'الرفع غير مفعّل: اضبط UPLOAD_PASSWORD في إعدادات السيرفر' });
      const buf = await readBody(req, MAX_UPLOAD_BYTES);
      const { fields, files } = parseMultipart(buf, req.headers['content-type']);
      const password = req.headers['x-upload-password'] || fields.password || '';
      if (!checkPassword(password)) return sendJson(res, 401, { error: 'كلمة سر الرفع غير صحيحة' });
      const file = files.video;
      if (!file || !file.data.length) return sendJson(res, 400, { error: 'ملف الفيديو مطلوب' });
      const ext = path.extname(file.fileName).toLowerCase();
      if (!VIDEO_TYPES[ext]) return sendJson(res, 400, { error: 'صيغة فيديو غير مدعومة: ' + ext });
      const title = (fields.title || '').trim();
      if (!title) return sendJson(res, 400, { error: 'عنوان الفيديو مطلوب' });
      const id = crypto.randomUUID();
      const fileName = id + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, fileName), file.data);
      let thumbName = null;
      if (files.thumbnail && files.thumbnail.data.length) {
        const tExt = path.extname(files.thumbnail.fileName).toLowerCase();
        if (IMAGE_TYPES[tExt]) {
          thumbName = id + '-thumb' + tExt;
          fs.writeFileSync(path.join(UPLOAD_DIR, thumbName), files.thumbnail.data);
        }
      }
      const video = {
        id, type: 'upload', title, description: (fields.description || '').trim(),
        category: (fields.category || 'عام').trim() || 'عام',
        fileName, thumbName, views: 0, createdAt: Date.now(),
        durationSec: fields.durationSec ? parseInt(fields.durationSec, 10) || null : null
      };
      db.videos.push(video);
      saveDb();
      notifyFcm(video);
      return sendJson(res, 201, { video: publicVideo(req, video) });
    }

    const idMatch = /^\/api\/videos\/([^/]+)(\/view)?$/.exec(p);
    if (idMatch) {
      const video = db.videos.find((v) => v.id === idMatch[1]);
      if (!video) return sendJson(res, 404, { error: 'الفيديو غير موجود' });
      if (req.method === 'GET' && !idMatch[2]) return sendJson(res, 200, { video: publicVideo(req, video) });
      if (req.method === 'POST' && idMatch[2]) {
        video.views += 1; saveDb();
        return sendJson(res, 200, { ok: true, views: video.views });
      }
      if (req.method === 'DELETE' && !idMatch[2]) {
        const password = req.headers['x-upload-password'] || url.searchParams.get('password') || '';
        if (!checkPassword(password)) return sendJson(res, 401, { error: 'كلمة سر الرفع غير صحيحة' });
        for (const n of [video.fileName, video.thumbName]) {
          if (n) { try { fs.unlinkSync(path.join(UPLOAD_DIR, n)); } catch {} }
        }
        db.videos = db.videos.filter((v) => v.id !== video.id);
        saveDb();
        return sendJson(res, 200, { ok: true });
      }
    }

    if (p.startsWith('/media/') && req.method === 'GET') return serveMedia(req, res, p.slice(7));

    return sendJson(res, 404, { error: 'غير موجود' });
  } catch (e) {
    return sendJson(res, e.code || 500, { error: e.message || 'خطأ في السيرفر' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log('Video platform backend listening on port ' + PORT);
    if (!UPLOAD_PASSWORD) console.warn('تحذير: UPLOAD_PASSWORD غير مضبوطة — الرفع معطّل حتى تضبطها.');
    if (!serviceAccount || !FCM_PROJECT_ID) {
      console.warn('FCM: الإرسال الفوري معطّل — اضبط FIREBASE_SERVICE_ACCOUNT_JSON أو ' +
        'FIREBASE_SERVICE_ACCOUNT_FILE في متغيرات البيئة لتفعيل إشعارات topic ' + FCM_TOPIC + '.');
    } else {
      console.log('FCM: الإرسال الفوري مفعّل إلى topic ' + FCM_TOPIC + ' (مشروع ' + FCM_PROJECT_ID + ').');
    }
  });
}

module.exports = {
  buildFcmMessage, createServiceAccountJwt, loadServiceAccount, notifyFcm, FCM_TOPIC,
  parseYouTubeId, publicVideo
};
