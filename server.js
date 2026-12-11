'use strict';
/**
 * EASY WASH — เซิร์ฟเวอร์ส่ง SMS แจ้งเตือนผ้าเสร็จ (ไม่ต้องติดตั้งแพ็กเกจเพิ่ม ใช้ Node 20.6+)
 *
 *   POST /api/notify  { machineId, phone, lang }  -> ยิง SMS ทันที (ตาม INSTANT_SMS) และ/หรือตั้งเวลาส่ง
 *   GET  /api/health
 *   ที่เหลือเสิร์ฟไฟล์จากโฟลเดอร์ public/ (index.html)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/* ------------------------------ config ------------------------------ */
const PORT = Number(process.env.PORT || 3000);
const PROVIDER = (process.env.SMS_PROVIDER || 'mock').toLowerCase(); // mock | thaibulksms | twilio
const BRAND = process.env.BRAND_NAME || 'EASY WASH';
const LEAD_MIN = Number(process.env.NOTIFY_LEAD_MIN ?? 10);
const TIME_SCALE = Number(process.env.TIME_SCALE || 1); // ใช้ทดสอบ เช่น 0.003 = เร็วขึ้น ~333 เท่า
const INSTANT_SMS = (process.env.INSTANT_SMS || 'start').toLowerCase(); // start | done | off
const MAX_TRIES = 5;

// เวลาซักของแต่ละเครื่อง (นาที) ต้องตรงกับ machines ใน public/index.html
const MACHINE_MINUTES = { 1: 35, 2: 35, 3: 35, 4: 40, 5: 40, 6: 40 };

const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data'); // บน Render ให้ชี้ไปที่ path ของ Disk
const DB_FILE = path.join(DATA_DIR, 'jobs.json');
const PHONE_RE = /^0[6-9]\d{8}$/;

/* ------------------------------ storage ------------------------------ */
let jobs = [];

function loadJobs() {
  try { jobs = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { jobs = []; }
}

function saveJobs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(jobs), { mode: 0o600 });
  fs.renameSync(tmp, DB_FILE);
}

/* ------------------------------ helpers ------------------------------ */
const mask = (p) => (p ? `${p.slice(0, 3)}-XXX-${p.slice(6)}` : '-');
const pad2 = (n) => String(n).padStart(2, '0');

function fmtTime(ts, lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'th-TH', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Bangkok',
  }).format(ts);
}

function buildMessage(job, kind) {
  const en = job.lang === 'en';
  const name = en ? `Machine ${pad2(job.machineId)}` : `เครื่องที่ ${pad2(job.machineId)}`;
  if (kind === 'start') {
    const mins = MACHINE_MINUTES[job.machineId];
    return en
      ? `${BRAND}: ${name} has started (${mins} min). We will notify you when it finishes.`
      : `${BRAND}: ${name} เริ่มซักแล้ว (ประมาณ ${mins} นาที) ระบบจะแจ้งเตือนเมื่อซักเสร็จ`;
  }
  if (kind === 'pre') {
    const t = fmtTime(job.finishAt, job.lang);
    return en
      ? `${BRAND}: ${name} will finish in ${LEAD_MIN} minutes (about ${t}). Please get ready to collect your laundry.`
      : `${BRAND}: ${name} จะซักเสร็จในอีก ${LEAD_MIN} นาที (ประมาณ ${t} น.) เตรียมมารับผ้าได้เลย`;
  }
  return en
    ? `${BRAND}: ${name} has finished. Please collect your laundry.`
    : `${BRAND}: ${name} ซักเสร็จแล้ว กรุณามารับผ้าที่เครื่อง`;
}

async function fetchWithTimeout(url, options, ms = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...options, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

/* ---------------------------- SMS providers ---------------------------- */
async function sendThaiBulkSms(phone, text) {
  const key = process.env.THAIBULKSMS_API_KEY;
  const secret = process.env.THAIBULKSMS_API_SECRET;
  if (!key || !secret) throw new Error('missing THAIBULKSMS_API_KEY / THAIBULKSMS_API_SECRET');
  const res = await fetchWithTimeout('https://api-v2.thaibulksms.com/sms', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      msisdn: phone,
      message: text,
      sender: process.env.THAIBULKSMS_SENDER || 'Demo',
    }),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`ThaiBulkSMS HTTP ${res.status}: ${raw.slice(0, 200)}`);
  let json = {};
  try { json = JSON.parse(raw); } catch { /* ignore */ }
  if (Array.isArray(json.bad_phone_number_list) && json.bad_phone_number_list.length) {
    throw new Error('ThaiBulkSMS rejected the phone number');
  }
}

async function sendTwilio(phone, text) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  const service = process.env.TWILIO_MESSAGING_SERVICE_SID;
  if (!sid || !token || !(from || service)) {
    throw new Error('missing TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID)');
  }
  const body = new URLSearchParams({ To: '+66' + phone.slice(1), Body: text });
  if (service) body.set('MessagingServiceSid', service); else body.set('From', from);
  const res = await fetchWithTimeout(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function sendSms(phone, text) {
  if (PROVIDER === 'thaibulksms') return sendThaiBulkSms(phone, text);
  if (PROVIDER === 'twilio') return sendTwilio(phone, text);
  if (PROVIDER === 'mock') { console.log(`[MOCK SMS] to ${mask(phone)}: ${text}`); return; }
  throw new Error(`unknown SMS_PROVIDER "${PROVIDER}"`);
}

/* ------------------------------ scheduler ------------------------------ */
async function attempt(job, kind) {
  const stateKey = kind + 'State';
  try {
    await sendSms(job.phone, buildMessage(job, kind));
    job[stateKey] = 'sent';
    console.log(`[${new Date().toISOString()}] sent "${kind}" for machine ${job.machineId} -> ${mask(job.phone)}`);
  } catch (err) {
    job.tries[kind] += 1;
    if (job.tries[kind] >= MAX_TRIES) job[stateKey] = 'failed';
    else job.nextTry[kind] = Date.now() + 30000 * job.tries[kind];
    console.error(`[${new Date().toISOString()}] send "${kind}" failed (try ${job.tries[kind]}): ${err.message}`);
  }
  saveJobs();
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const job of jobs) {
      if (job.cancelled) continue;

      if (job.preState === 'pending') {
        if (now >= job.finishAt) job.preState = 'skipped';
        else if (now >= job.preAt && now >= job.nextTry.pre) await attempt(job, 'pre');
      }
      if (job.doneState === 'pending' && now >= job.finishAt && now >= job.nextTry.done) {
        if (now - job.finishAt > 2 * 3600e3) job.doneState = 'expired';
        else await attempt(job, 'done');
      }
      if (job.preState !== 'pending' && job.doneState !== 'pending' && job.phone) {
        job.phone = null;
        job.completedAt = now;
      }
    }
    jobs = jobs.filter((j) => !j.cancelled && !(j.completedAt && now - j.completedAt > 24 * 3600e3));
    saveJobs();
  } catch (err) {
    console.error('tick error:', err);
  } finally {
    ticking = false;
  }
}

/* -------------------------------- API -------------------------------- */
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 10;
}

function createJob({ machineId, phone, lang }) {
  const now = Date.now();
  const durMs = MACHINE_MINUTES[machineId] * 60000 * TIME_SCALE;
  const leadMs = LEAD_MIN * 60000 * TIME_SCALE;
  const hasPre = LEAD_MIN > 0 && durMs > leadMs;
  const skipSchedule = INSTANT_SMS === 'done';

  for (const j of jobs) if (j.machineId === machineId && !j.completedAt) { j.cancelled = true; j.phone = null; }

  const job = {
    id: crypto.randomUUID(),
    machineId,
    phone: skipSchedule ? null : phone,
    lang: lang === 'en' ? 'en' : 'th',
    createdAt: now,
    finishAt: now + durMs,
    preAt: !skipSchedule && hasPre ? now + durMs - leadMs : null,
    preState: !skipSchedule && hasPre ? 'pending' : 'skipped',
    doneState: skipSchedule ? 'sent' : 'pending',
    completedAt: skipSchedule ? now : undefined,
    tries: { pre: 0, done: 0 },
    nextTry: { pre: 0, done: 0 },
  };
  jobs.push(job);
  saveJobs();
  return job;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

async function handleNotify(req, res) {
  if (rateLimited(req.socket.remoteAddress)) {
    return sendJson(res, 429, { ok: false, error: 'rate_limited', message: 'ทำรายการถี่เกินไป กรุณารอสักครู่' });
  }
  let body;
  try { body = await readJson(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad_json' }); }

  const machineId = Number(body.machineId);
  const phone = typeof body.phone === 'string' ? body.phone : '';
  if (!MACHINE_MINUTES[machineId]) return sendJson(res, 400, { ok: false, error: 'invalid_machine' });
  if (!PHONE_RE.test(phone)) return sendJson(res, 400, { ok: false, error: 'invalid_phone', message: 'เบอร์โทรไม่ถูกต้อง' });

  const activeForPhone = jobs.filter((j) => j.phone === phone && !j.cancelled && !j.completedAt).length;
  if (activeForPhone >= 3) {
    return sendJson(res, 429, { ok: false, error: 'too_many_for_phone', message: 'เบอร์นี้ตั้งแจ้งเตือนครบจำนวนที่กำหนดแล้ว' });
  }

  const job = createJob({ machineId, phone, lang: body.lang });
  console.log(`[${new Date().toISOString()}] job ${job.id} machine ${machineId} -> ${mask(phone)} finish ${new Date(job.finishAt).toISOString()} (instant: ${INSTANT_SMS})`);

  let instantSent = false;
  let instantError = null;
  if (INSTANT_SMS === 'start' || INSTANT_SMS === 'done') {
    try {
      await sendSms(phone, buildMessage(job, INSTANT_SMS));
      instantSent = true;
      console.log(`[${new Date().toISOString()}] instant "${INSTANT_SMS}" sent for machine ${machineId} -> ${mask(phone)}`);
    } catch (err) {
      instantError = err.message;
      console.error(`[${new Date().toISOString()}] instant "${INSTANT_SMS}" failed: ${err.message}`);
    }
  }

  sendJson(res, 200, { ok: true, finishAt: job.finishAt, preAt: job.preAt, instantSent, instantError });
}

/* ----------------------------- static files ----------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res) {
  let rel;
  try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'POST' && url === '/api/notify') return handleNotify(req, res);
  if (req.method === 'GET' && url === '/api/health') return sendJson(res, 200, { ok: true, provider: PROVIDER, instant: INSTANT_SMS, pending: jobs.length });
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  res.writeHead(405); res.end();
});

loadJobs();
setInterval(tick, 1000);
tick();
server.listen(PORT, () => {
  console.log(`EASY WASH notify server on http://localhost:${PORT}  (SMS provider: ${PROVIDER}, instant: ${INSTANT_SMS}, scale x${TIME_SCALE})`);
  if (PROVIDER === 'mock') console.log('โหมด mock: ข้อความจะแสดงใน console เท่านั้น ยังไม่ส่ง SMS จริง');
});