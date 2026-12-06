// Aurion EdTech backend: students, watch-time, AI questions, UPI payment approval, parent SMS alerts, monthly reports.
require('dotenv').config();
const express = require('express');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const GOAL_MIN = +process.env.DAILY_GOAL_MIN || 60;
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';
const DB_FILE = process.env.DB_PATH || path.join(__dirname, 'db.json');
const PLANS = { trial: { price: 19, days: 2 }, basic: { price: 499, days: 30 }, pro: { price: 999, days: 30 }, elite: { price: 1999, days: 30 } }; // keep in sync with index.html

/* ---------- database: Supabase (free) if configured, else local db.json ---------- */
// Clean pasted values: remove spaces, new lines, quotes and trailing slashes.
const clean = v => String(v || '').replace(/\s+/g, '').replace(/^["']+|["']+$/g, '');
const SB_URL = clean(process.env.SUPABASE_URL).replace(/\/+$/, ''), SB_KEY = clean(process.env.SUPABASE_KEY);
if (SB_URL || SB_KEY) console.log(`Supabase config: host=${SB_URL.replace(/^https?:\/\//, '')} keyStart=${SB_KEY.slice(0, 10)} keyLength=${SB_KEY.length}`);
const CRON_KEY = process.env.CRON_KEY || ADMIN_KEY;
let db = { students: {}, payments: [], recorded: [], live: [], mentor: [], alertLog: [], monthlySent: {}, contacts: [], tests: [], results: [], resets: [], chapters: {}, purchases: [] };
// New-style keys (sb_secret_...) go only in the apikey header; old JWT keys (eyJ...) also go in Authorization.
const sbHeaders = { apikey: SB_KEY, ...(String(SB_KEY).startsWith('eyJ') ? { Authorization: 'Bearer ' + SB_KEY } : {}), 'Content-Type': 'application/json' };
async function loadDb() {
  if (SB_URL && SB_KEY) {
    const r = await fetch(`${SB_URL}/rest/v1/kv?id=eq.1&select=data`, { headers: sbHeaders });
    if (!r.ok) throw new Error('Supabase load failed: ' + (await r.text()));
    const rows = await r.json();
    if (rows[0]) db = { ...db, ...rows[0].data };
    console.log('Database: Supabase');
  } else if (fs.existsSync(DB_FILE)) {
    db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
    console.log('Database: local file');
  }
}
let saving = false, again = false;
async function persist() {
  if (saving) { again = true; return; }
  saving = true;
  try {
    if (SB_URL && SB_KEY) {
      const r = await fetch(`${SB_URL}/rest/v1/kv`, { method: 'POST', headers: { ...sbHeaders, Prefer: 'resolution=merge-duplicates' }, body: JSON.stringify({ id: 1, data: db }) });
      if (!r.ok) console.error('Supabase save failed', await r.text());
    } else fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) { console.error('save error', e.message); }
  saving = false;
  if (again) { again = false; persist(); }
}
const save = () => { persist(); };
// Watch-time heartbeats come from every student every minute: save them in batches (max once per 10 s) instead of rewriting the whole database each time.
let soonT = null;
const saveSoon = () => { if (!soonT) soonT = setTimeout(() => { soonT = null; persist(); }, 10000); };
const flushAndExit = async () => { try { if (soonT) { clearTimeout(soonT); soonT = null; } await persist(); } catch (e) {} setTimeout(() => process.exit(0), 1500); };
process.on('SIGTERM', flushAndExit); process.on('SIGINT', flushAndExit);
const uid = () => crypto.randomBytes(5).toString('hex');
const today = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const hash = (pin, salt) => crypto.scryptSync(pin, salt, 32).toString('hex');
const pub = s => ({ id: s.id, name: s.name, cls: s.cls, grade: s.grade || null, stream: s.stream || null, phone: s.phone, parentPhone: s.parentPhone, plan: s.plan, paidUntil: s.paidUntil, trialUsed: s.trialUsed, joined: s.joined || 0, wallet: s.wallet || 0 });

/* ---------- SMS (Twilio). Swap for MSG91/Fast2SMS if you prefer ---------- */
async function sendSMS(to, body) {
  const { TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM } = process.env;
  const num = '+91' + String(to).replace(/\D/g, '').slice(-10);
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_FROM) { console.log('[SMS not configured] ->', num, body); return false; }
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ To: num, From: TWILIO_FROM, Body: body })
  });
  if (!r.ok) console.error('SMS failed', await r.text());
  return r.ok;
}

/* ---------- classes ---------- */
const GRADES = ['6', '7', '8', '9', '10', '11', '12'];
const OPEN_GRADES = ['6', '7', '8', '9', '10', '12']; // Class 11 = awaiting (enrolment closed)
const gradeOf = s => s.grade || (String(s.cls || '').match(/\b(1[0-2]|[6-9])\b/) || [])[1] || null; // legacy students: read class from text
// Access tiers: paid Starter/Pro/Elite = full class; free trial / 19-rupee trial / expired = only items the owner marked "free preview".
const fullAccess = s => active(s) && ['basic', 'pro', 'elite'].includes(s.plan);
const liveAccess = s => active(s) && ['pro', 'elite'].includes(s.plan);
const OWN_DAYS = 60; // single chapter items stay unlocked for 60 days
const owned = (s, kind, id) => !!(s.owned && s.owned[kind + ':' + id] > Date.now());
const canOpen = (s, item, live, kind) => (live ? liveAccess(s) : fullAccess(s)) || !!item.free || (!!kind && owned(s, kind, item.id));
const forStudent = (items, s) => { const g = gradeOf(s); return items.filter(x => !x.grade || x.grade === g); };

/* ---------- security helpers ---------- */
const same = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
const hits = {}; // simple in-memory rate limiter
function limit(name, max, ms) {
  return (req, res, next) => {
    const k = name + ':' + req.ip, now = Date.now();
    const h = hits[k] = (hits[k] && hits[k].until > now) ? hits[k] : { n: 0, until: now + ms };
    if (++h.n > max) return res.status(429).json({ error: 'Too many attempts. Please try again after some time.' });
    next();
  };
}
setInterval(() => { const n = Date.now(); for (const k in hits) if (hits[k].until < n) delete hits[k]; }, 600000).unref();
const WEAK = new Set(['0000', '1111', '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '1234', '4321', '1212', '2580', '0123', '1004']);
const weakPin = (pin, phone) => WEAK.has(pin) || String(phone).endsWith(pin);

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1); // Render sits behind a proxy: real visitor IP
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=15552000', 'Permissions-Policy': 'geolocation=(), payment=()' });
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '200kb' }));
// App icons are embedded in icons-data.js (so no image files need uploading)
try {
  const ICONS = require('./icons-data.js');
  Object.keys(ICONS).forEach(n => {
    const buf = Buffer.from(ICONS[n], 'base64');
    app.get('/' + n, (_, res) => { res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }); res.send(buf); });
  });
} catch (e) { console.log('icons-data.js not found, using files in public/'); }
app.use(express.static(path.join(__dirname, 'public')));

const auth = (req, res, next) => {
  const s = Object.values(db.students).find(x => x.token && x.token === req.headers['x-token']);
  if (!s) return res.status(401).json({ error: 'Please login again' });
  req.s = s; next();
};
const adminFail = {};
const admin = (req, res, next) => {
  const f = adminFail[req.ip];
  if (f && f.n >= 8 && f.until > Date.now()) return res.status(429).json({ error: 'Too many wrong owner keys. Try after 15 minutes.' });
  if (same(req.headers['x-admin'] || '', ADMIN_KEY)) { delete adminFail[req.ip]; return next(); }
  const x = adminFail[req.ip] = (f && f.until > Date.now()) ? f : { n: 0, until: Date.now() + 900000 }; x.n++;
  res.status(403).json({ error: 'Wrong owner key' });
};
const active = s => s.paidUntil > Date.now();
const ten = v => /^\d{10}$/.test(String(v));

app.get('/api/health', (_, res) => res.json({ ok: true }));

app.get('/api/classes', (_, res) => res.json({ grades: GRADES, open: OPEN_GRADES }));
app.post('/api/register', limit('reg', 10, 3600000), (req, res) => {
  const { name, phone, parentPhone, pin } = req.body;
  const grade = String(req.body.grade || ''), stream = grade === '12' ? 'PCB' : null;
  if (!name || !ten(phone) || !ten(parentPhone) || !/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'Please fill all fields correctly' });
  if (!GRADES.includes(grade)) return res.status(400).json({ error: 'Please select your class' });
  if (grade === '11') return res.status(400).json({ error: 'Class 11 is coming soon (awaiting). Enrolment is not open yet.' });
  if (weakPin(String(pin), phone)) return res.status(400).json({ error: 'PIN is too easy to guess (like 1234 or 0000). Choose a harder 4-digit PIN.' });
  if (Object.values(db.students).some(s => s.phone === phone)) return res.status(400).json({ error: 'Phone already registered' });
  const salt = uid();
  const grant = Object.values(db.students).filter(x => x.parentPhone === parentPhone && x.trialUsed).length < 2; // 7-day free trial, max 2 per parent number
  const s = { id: uid(), name: String(name).slice(0, 60), cls: stream ? 'Class 12 PCB' : 'Class ' + grade, grade, stream, phone, parentPhone, salt, pinHash: hash(pin, salt), token: uid() + uid(), plan: grant ? 'freetrial' : null, paidUntil: grant ? Date.now() + 7 * 864e5 : 0, trialUsed: grant, watch: {}, joined: Date.now() };
  db.students[s.id] = s; save();
  res.json({ token: s.token, user: pub(s) });
});

app.post('/api/login', limit('login', 30, 900000), (req, res) => {
  const s = Object.values(db.students).find(x => x.phone === String(req.body.phone));
  if (s && s.lockUntil > Date.now()) return res.status(429).json({ error: 'Too many wrong PINs. Account locked for 15 minutes. Use "Forgot PIN" if needed.' });
  const okPin = s && same(hash(String(req.body.pin), s.salt), s.pinHash);
  if (!s) hash(String(req.body.pin), 'x'); // keep timing similar
  if (!okPin) {
    if (s) { s.fails = (s.fails || 0) + 1; if (s.fails >= 5) { s.lockUntil = Date.now() + 900000; s.fails = 0; } save(); }
    return res.status(401).json({ error: 'Wrong phone or PIN' });
  }
  s.fails = 0; s.lockUntil = 0;
  s.token = uid() + uid(); save();
  res.json({ token: s.token, user: pub(s) });
});

/* ---------- forgot PIN: owner-assisted one-time code (no SMS cost) ---------- */
app.post('/api/forgot', limit('forgot', 5, 3600000), (req, res) => {
  const s = Object.values(db.students).find(x => x.phone === String(req.body.phone));
  // The request is always shown to the owner. If the parent number typed does not match the one on file, the owner sees a warning and verifies by calling.
  if (s && !db.resets.some(r => r.studentId === s.id && !r.code && Date.now() - r.at < 864e5)) { db.resets.push({ id: uid(), studentId: s.id, name: s.name, phone: s.phone, parentPhone: s.parentPhone, match: s.parentPhone === String(req.body.parentPhone), at: Date.now(), code: null }); db.resets = db.resets.slice(-200); save(); }
  res.json({ ok: true }); // same reply whether or not the account exists
});
app.post('/api/reset-pin', limit('reset', 15, 3600000), (req, res) => {
  const bad = () => res.status(400).json({ error: 'Code is wrong or expired. Ask the owner for a new code.' });
  const s = Object.values(db.students).find(x => x.phone === String(req.body.phone));
  const pin = String(req.body.pin || '');
  if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'New PIN must be 4 digits' });
  const r = s && db.resets.find(x => x.studentId === s.id && x.code && x.expires > Date.now() && (x.tries || 0) < 5);
  if (!r) return bad();
  r.tries = (r.tries || 0) + 1;
  if (!same(hash(String(req.body.code), r.salt), r.code)) { save(); return bad(); }
  if (weakPin(pin, s.phone)) return res.status(400).json({ error: 'PIN is too easy to guess. Choose a harder one.' });
  s.salt = uid(); s.pinHash = hash(pin, s.salt); s.token = uid() + uid(); s.fails = 0; s.lockUntil = 0;
  db.resets = db.resets.filter(x => x.id !== r.id); save();
  res.json({ token: s.token, user: pub(s) });
});
app.post('/api/change-pin', auth, limit('chg', 10, 3600000), (req, res) => {
  const pin = String(req.body.pin || '');
  if (!same(hash(String(req.body.oldPin), req.s.salt), req.s.pinHash)) return res.status(400).json({ error: 'Current PIN is wrong' });
  if (!/^\d{4}$/.test(pin) || weakPin(pin, req.s.phone)) return res.status(400).json({ error: 'Choose a harder 4-digit PIN' });
  req.s.salt = uid(); req.s.pinHash = hash(pin, req.s.salt); req.s.token = uid() + uid(); save();
  res.json({ token: req.s.token });
});
app.get('/api/me', auth, (req, res) => res.json({ user: pub(req.s) }));
// Owner WhatsApp number is only given to logged-in students on an active Elite plan (never in the public page).
app.get('/api/owner-contact', auth, (req, res) => {
  if (!(active(req.s) && req.s.plan === 'elite') || !process.env.OWNER_WA) return res.json({ wa: null });
  res.json({ wa: String(process.env.OWNER_WA).replace(/\D/g, '') });
});

app.post('/api/watch', auth, (req, res) => {
  const sec = Math.min(Math.max(parseInt(req.body.seconds) || 0, 0), 120); // cap per heartbeat
  if (!active(req.s)) return res.status(402).json({ error: 'No active plan' });
  const k = today();
  req.s.watch[k] = (req.s.watch[k] || 0) + sec; saveSoon();
  res.json({ ok: true });
});

app.get('/api/progress', auth, (req, res) => res.json({ days: req.s.watch, goalMin: GOAL_MIN }));

app.get('/api/content', auth, (req, res) => {
  const s = req.s;
  const meta = x => ({ id: x.id, title: x.title, subject: x.subject, chapter: x.chapter || '', price: x.price || 0 });
  const rec = forStudent(db.recorded, s).map(x => canOpen(s, x, false, 'recorded') ? { ...meta(x), url: x.url, free: !!x.free, bought: !fullAccess(s) && !x.free } : { ...meta(x), locked: true }); // locked items never include the video link
  const liv = forStudent(db.live, s).map(x => canOpen(s, x, true) ? { id: x.id, title: x.title, time: x.time, room: x.room, free: !!x.free } : { id: x.id, title: x.title, time: x.time, locked: true, need: 'pro' });
  res.json({ recorded: rec, live: liv, chapters: db.chapters[gradeOf(s)] || {} });
});


/* ---------- AI quiz daily rotation: only N students per day, alternate days ---------- */
const AI_STUDENTS = +process.env.AI_STUDENTS_PER_DAY || 20, AI_SETS = +process.env.AI_SETS_PER_STUDENT || 3;
function aiToday() { const k = today(); if (!db.ai || db.ai.date !== k) db.ai = { date: k, ids: [], counts: {} }; return db.ai; }
function aiCheck(s) {
  const a = aiToday();
  if (a.ids.includes(s.id)) return (a.counts[s.id] || 0) >= AI_SETS ? 'Aaj ke liye aapke AI quiz ke sets khatam ho gaye. Kal dobara try karo.' : null;
  if (s.lastAi === today(new Date(Date.now() - 864e5))) return 'Kal aapne AI quiz use kiya tha, aaj dusre bachchon ki baari hai. Kal aapko phir milega.';
  if (a.ids.length >= AI_STUDENTS) return `Aaj ke ${AI_STUDENTS} AI quiz slots bhar gaye. Kal try karo.`;
  return null;
}
function aiRecord(s) { const a = aiToday(); if (!a.ids.includes(s.id)) a.ids.push(s.id); a.counts[s.id] = (a.counts[s.id] || 0) + 1; s.lastAi = a.date; save(); }

/* ---------- AI question generation (Claude) ---------- */
const rate = {};
app.post('/api/generate-questions', auth, async (req, res) => {
  if (!active(req.s)) return res.status(402).json({ error: 'Plan required' });
  const gkey = (process.env.GEMINI_API_KEY || '').trim(), key = (process.env.ANTHROPIC_API_KEY || '').trim();
  if (!gkey && !key) return res.status(500).json({ error: 'AI key not configured on server' });
  const blocked = aiCheck(req.s);
  if (blocked) return res.status(429).json({ error: blocked });
  const { subject, topic, difficulty = 'medium', count = 5, cls = '' } = req.body;
  const n = Math.min(+count || 5, 10);
  const prompt = `Create ${n} ${difficulty} multiple-choice questions for a ${String(cls).slice(0, 40)} student.
Subject: ${String(subject).slice(0, 60)}. Topic: ${String(topic).slice(0, 80)}.
Return ONLY a JSON array. Each item: {"q": string, "options": [4 strings], "answer": index 0-3, "explanation": short string}.`;
  try {
    let text;
    if (gkey) { // Google Gemini (has a free tier)
      const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'x-goog-api-key': gkey, 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } })
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
      text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    } else { // Anthropic Claude (paid)
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: process.env.AI_MODEL || 'claude-sonnet-5-5', max_tokens: 3000, messages: [{ role: 'user', content: prompt }] })
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error?.message || 'AI error');
      text = j.content.map(c => c.text || '').join('');
    }
    const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
    const questions = arr.filter(q => q.q && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.answer));
    aiRecord(req.s);
    res.json({ questions });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Could not generate questions, try again' }); }
});

/* ---------- payments (UPI, owner verifies UTR) ---------- */
app.get('/api/wallet', auth, (req, res) => res.json({ balance: req.s.wallet || 0, tx: (req.s.tx || []).slice(-30).reverse(), pending: db.payments.filter(p => p.studentId === req.s.id && p.plan === 'wallet' && p.status === 'pending').map(p => p.amount) }));
app.post('/api/buy', auth, limit('buy', 60, 3600000), (req, res) => {
  const s = req.s, kind = req.body.kind, list = { recorded: db.recorded, tests: db.tests }[kind];
  const it = list && forStudent(list, s).find(x => x.id === req.body.id);
  if (!it || !(it.price > 0)) return res.status(404).json({ error: 'This item is not sold separately' });
  if (canOpen(s, it, false, kind) && (fullAccess(s) || it.free || owned(s, kind, it.id))) return res.status(400).json({ error: 'Already unlocked' });
  if ((s.wallet || 0) < it.price) return res.status(402).json({ error: 'Not enough wallet balance. Please recharge.' });
  s.wallet -= it.price; s.owned = s.owned || {}; s.owned[kind + ':' + it.id] = Date.now() + OWN_DAYS * 864e5;
  s.tx = (s.tx || []).concat({ at: Date.now(), amt: -it.price, note: it.title }).slice(-100);
  db.purchases.push({ studentId: s.id, kind, itemId: it.id, title: it.title, chapter: it.chapter || '', price: it.price, at: Date.now() });
  save(); res.json({ ok: true, balance: s.wallet });
});
app.post('/api/payments', auth, (req, res) => {
  if (req.body.plan === 'wallet') {
    const amt = parseInt(req.body.amount);
    if (!(amt >= 10 && amt <= 5000) || !/^\d{12}$/.test(String(req.body.utr))) return res.status(400).json({ error: 'Amount must be 10 to 5000 and UTR 12 digits' });
    if (db.payments.some(p => p.utr === req.body.utr)) return res.status(400).json({ error: 'This UTR was already submitted' });
    db.payments.push({ id: uid(), studentId: req.s.id, name: req.s.name, plan: 'wallet', amount: amt, utr: req.body.utr, status: 'pending', at: Date.now() });
    save(); return res.json({ ok: true });
  }
  const plan = PLANS[req.body.plan];
  if (!plan || !/^\d{12}$/.test(String(req.body.utr))) return res.status(400).json({ error: 'Invalid plan or UTR' });
  if (req.body.plan === 'trial' && (req.s.trialUsed || active(req.s) || db.payments.some(p => p.studentId === req.s.id && p.plan === 'trial' && p.status === 'pending'))) return res.status(400).json({ error: 'The 2-day trial is only for new students without an active plan' });
  if (db.payments.some(p => p.utr === req.body.utr)) return res.status(400).json({ error: 'This UTR was already submitted' });
  db.payments.push({ id: uid(), studentId: req.s.id, name: req.s.name, plan: req.body.plan, amount: plan.price, utr: req.body.utr, status: 'pending', at: Date.now() });
  save(); res.json({ ok: true });
});

app.post('/api/mentor-request', auth, (req, res) => {
  if (!(active(req.s) && req.s.plan === 'elite')) return res.status(403).json({ error: 'Elite plan required' });
  db.mentor.push({ id: uid(), name: req.s.name, phone: req.s.phone, msg: String(req.body.message).slice(0, 500), at: Date.now() }); save();
  res.json({ ok: true });
});

/* ---------- owner/admin ---------- */
app.get('/api/admin/students', admin, (_, res) => res.json({ students: Object.values(db.students).map(pub) }));
app.get('/api/admin/payments', admin, (_, res) => res.json({ payments: db.payments }));
const contactHits = {};
app.post('/api/contact', (req, res) => {
  const ip = req.ip, hr = ip + new Date().getHours();
  contactHits[hr] = (contactHits[hr] || 0) + 1;
  if (contactHits[hr] > 5) return res.status(429).json({ error: 'Too many messages, try later' });
  const { name, phone, message } = req.body;
  if (!name || !ten(phone) || !message) return res.status(400).json({ error: 'Please fill all fields' });
  db.contacts.push({ id: uid(), name: String(name).slice(0, 60), phone, message: String(message).slice(0, 500), at: Date.now() });
  save(); res.json({ ok: true });
});
app.get('/api/admin/contacts', admin, (_, res) => res.json({ contacts: db.contacts }));
app.get('/api/admin/mentor', admin, (_, res) => res.json({ requests: db.mentor }));
app.post('/api/admin/payments/:id/approve', admin, (req, res) => {
  const p = db.payments.find(x => x.id === req.params.id);
  if (!p || p.status !== 'pending') return res.status(404).json({ error: 'Not found' });
  const s = db.students[p.studentId];
  p.status = 'approved';
  if (p.plan === 'wallet') { s.wallet = (s.wallet || 0) + p.amount; s.tx = (s.tx || []).concat({ at: Date.now(), amt: p.amount, note: 'Wallet recharge' }).slice(-100); save(); return res.json({ ok: true }); }
  if (p.plan === 'trial') s.trialUsed = true;
  s.plan = p.plan;
  s.paidUntil = Math.max(Date.now(), s.paidUntil) + PLANS[p.plan].days * 864e5;
  save(); res.json({ ok: true });
});
app.post('/api/admin/content', admin, (req, res) => {
  const { kind, item = {} } = req.body;
  if (!['recorded', 'live'].includes(kind)) return res.status(400).json({ error: 'Bad kind' });
  if (!GRADES.includes(String(item.grade))) return res.status(400).json({ error: 'Select a class first' });
  const str = (v, n) => String(v || '').slice(0, n);
  const out = { id: uid(), free: !!item.free, chapter: String(item.chapter || '').slice(0, 100), price: Math.min(Math.max(parseInt(item.price) || 0, 0), 999), grade: String(item.grade), title: str(item.title, 120), subject: str(item.subject, 60), at: Date.now() };
  if (!out.title) return res.status(400).json({ error: 'Title needed' });
  if (kind === 'recorded') out.url = str(item.url, 300); else { out.time = str(item.time, 60); out.room = str(item.room, 300); }
  db[kind].push(out); save(); res.json({ ok: true });
});
app.post('/api/admin/free/:kind/:id', admin, (req, res) => {
  const list = req.params.kind === 'tests' ? db.tests : db[req.params.kind];
  const it = Array.isArray(list) && ['recorded', 'live', 'tests'].includes(req.params.kind) && list.find(x => x.id === req.params.id);
  if (!it) return res.status(404).json({ error: 'Not found' });
  it.free = !!req.body.free; save(); res.json({ ok: true, free: it.free });
});
app.get('/api/admin/content', admin, (_, res) => res.json({ recorded: db.recorded, live: db.live, chapters: db.chapters }));
app.post('/api/admin/price/:kind/:id', admin, (req, res) => {
  const list = { recorded: db.recorded, tests: db.tests }[req.params.kind], it = list && list.find(x => x.id === req.params.id);
  if (!it) return res.status(404).json({ error: 'Not found' });
  it.price = Math.min(Math.max(parseInt(req.body.price) || 0, 0), 999); save(); res.json({ ok: true });
});
app.post('/api/admin/chapters', admin, (req, res) => {
  const g = String(req.body.grade), sub = String(req.body.subject || '').slice(0, 40);
  if (!GRADES.includes(g) || !sub) return res.status(400).json({ error: 'Class and subject needed' });
  const list = (Array.isArray(req.body.list) ? req.body.list : []).map(x => String(x).trim().slice(0, 100)).filter(Boolean).slice(0, 60);
  db.chapters[g] = db.chapters[g] || {}; db.chapters[g][sub] = list; save(); res.json({ ok: true });
});
app.get('/api/admin/sales', admin, (_, res) => {
  const m = {}; db.purchases.forEach(p => { const k = p.kind + ':' + p.itemId; m[k] = m[k] || { title: p.title, chapter: p.chapter, kind: p.kind, n: 0, sum: 0 }; m[k].n++; m[k].sum += p.price; });
  const top = Object.values(m).sort((a, b) => b.sum - a.sum).slice(0, 15);
  res.json({ top, total: db.purchases.reduce((a, p) => a + p.price, 0), count: db.purchases.length });
});
app.delete('/api/admin/content/:kind/:id', admin, (req, res) => {
  if (!['recorded', 'live'].includes(req.params.kind)) return res.status(400).json({ error: 'Bad kind' });
  const n = db[req.params.kind].length;
  db[req.params.kind] = db[req.params.kind].filter(x => x.id !== req.params.id);
  if (db[req.params.kind].length === n) return res.status(404).json({ error: 'Not found' });
  save(); res.json({ ok: true });
});
app.get('/api/admin/resets', admin, (_, res) => res.json({ resets: db.resets.map(r => ({ id: r.id, name: r.name, phone: r.phone, parentPhone: r.parentPhone, at: r.at, issued: !!r.code, match: r.match !== false })) }));
app.post('/api/admin/resets/:id/code', admin, (req, res) => {
  const r = db.resets.find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  const code = String(crypto.randomInt(100000, 1000000));
  r.salt = uid(); r.code = hash(code, r.salt); r.expires = Date.now() + 30 * 60000; r.tries = 0; save();
  res.json({ code, parentPhone: r.parentPhone, name: r.name }); // shown once to the owner only
});
app.post('/api/admin/students/:id/resetcode', admin, (req, res) => {
  const s = db.students[req.params.id];
  if (!s) return res.status(404).json({ error: 'Student not found' });
  let r = db.resets.find(x => x.studentId === s.id && !x.code);
  if (!r) { r = { id: uid(), studentId: s.id, name: s.name, phone: s.phone, parentPhone: s.parentPhone, match: true, at: Date.now(), code: null }; db.resets.push(r); }
  const code = String(crypto.randomInt(100000, 1000000));
  r.salt = uid(); r.code = hash(code, r.salt); r.expires = Date.now() + 30 * 60000; r.tries = 0; save();
  res.json({ code, parentPhone: s.parentPhone, name: s.name });
});
app.delete('/api/admin/resets/:id', admin, (req, res) => { db.resets = db.resets.filter(x => x.id !== req.params.id); save(); res.json({ ok: true }); });
app.post('/api/admin/students/:id/class', admin, (req, res) => {
  const s = db.students[req.params.id], g = String(req.body.grade);
  if (!s || !GRADES.includes(g)) return res.status(400).json({ error: 'Bad request' });
  s.grade = g; s.stream = g === '12' ? 'PCB' : null; s.cls = s.stream ? 'Class 12 PCB' : 'Class ' + g; save(); res.json({ ok: true });
});
app.post('/api/admin/run-daily', admin, async (_, res) => res.json({ sent: await dailyCheck() }));
app.post('/api/admin/run-monthly', admin, async (_, res) => res.json({ sent: await monthlyReports() }));

/* ---------- MCQ tests made by the owner (no AI cost) ---------- */
app.post('/api/admin/tests', admin, (req, res) => {
  const { title, subject, questions, grand } = req.body, grade = String(req.body.grade || '');
  if (!GRADES.includes(grade)) return res.status(400).json({ error: 'Select a class first' });
  if (!title || !Array.isArray(questions) || !questions.length || questions.length > 200) return res.status(400).json({ error: 'Invalid test' });
  const ok = questions.every(q => q.q && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4);
  if (!ok) return res.status(400).json({ error: 'Each question needs 4 options and a correct answer' });
  db.tests.push({ id: uid(), title: String(title).slice(0, 100), subject: String(subject || '').slice(0, 60), at: Date.now(), grand: !!grand, grade, free: !!req.body.free, chapter: String(req.body.chapter || '').slice(0, 100), price: Math.min(Math.max(parseInt(req.body.price) || 0, 0), 999),
    questions: questions.map(q => ({ q: String(q.q).slice(0, 500), options: q.options.map(o => String(o).slice(0, 200)), answer: q.answer })) });
  save(); res.json({ ok: true });
});
app.get('/api/admin/tests', admin, (_, res) => res.json({ tests: db.tests.map(t => ({ id: t.id, title: t.title, subject: t.subject, count: t.questions.length, grand: !!t.grand, grade: t.grade || null, free: !!t.free, chapter: t.chapter || '', price: t.price || 0 })) }));
app.delete('/api/admin/tests/:id', admin, (req, res) => {
  const n = db.tests.length;
  db.tests = db.tests.filter(t => t.id !== req.params.id);
  if (db.tests.length === n) return res.status(404).json({ error: 'Test not found' });
  db.results = db.results.filter(r => r.testId !== req.params.id);
  save(); res.json({ ok: true });
});
app.post('/api/admin/students/:id/grant', admin, (req, res) => {
  const s = db.students[req.params.id];
  if (!s) return res.status(404).json({ error: 'Student not found' });
  if (!active(s)) s.plan = 'freetrial';
  s.paidUntil = Math.max(Date.now(), s.paidUntil) + 7 * 864e5;
  s.trialUsed = true;
  save(); res.json({ ok: true });
});
app.get('/api/admin/results', admin, (_, res) => res.json({ results: db.results }));
app.get('/api/tests', auth, (req, res) => {
  res.json({ tests: forStudent(db.tests, req.s).map(t => {
    const mine = db.results.find(r => r.testId === t.id && r.studentId === req.s.id) || null;
    let done = null;
    if (mine) {
      done = { score: mine.score, total: mine.total, correct: mine.correct, wrong: mine.wrong, skipped: mine.skipped, at: mine.at };
      if (t.grand) { const all = db.results.filter(r => r.testId === t.id); done.rank = 1 + all.filter(r => r.score > mine.score).length; done.of = all.length; }
    }
    return { id: t.id, title: t.title, subject: t.subject, count: t.questions.length, grand: !!t.grand, at: t.at, done, free: !!t.free, chapter: t.chapter || '', price: t.price || 0, locked: !canOpen(req.s, t, false, 'tests') };
  }) });
});
app.get('/api/tests/:id', auth, (req, res) => {
  const t = forStudent(db.tests, req.s).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Test not found' });
  if (!canOpen(req.s, t, false, 'tests')) return res.status(402).json({ error: 'This test is locked. Unlock it to attempt.' });
  res.json({ test: { id: t.id, title: t.title, questions: t.questions.map(q => ({ q: q.q, options: q.options })) } });
});
app.post('/api/tests/:id/submit', auth, (req, res) => {
  const t = forStudent(db.tests, req.s).find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Test not found' });
  if (!canOpen(req.s, t, false, 'tests')) return res.status(402).json({ error: 'This test is locked.' });
  if (db.results.some(r => r.testId === t.id && r.studentId === req.s.id)) return res.status(400).json({ error: 'You already submitted this test' });
  const ans = Array.isArray(req.body.answers) ? req.body.answers : [];
  const total = t.questions.length;
  const skipped = t.questions.filter((q, i) => !(Number.isInteger(ans[i]) && ans[i] >= 0 && ans[i] < 4)).length; // not attempted
  const score = t.questions.filter((q, i) => ans[i] === q.answer).length;       // correct (1 mark each, no negative marking)
  const wrong = total - score - skipped;
  db.results.push({ id: uid(), testId: t.id, testTitle: t.title, studentId: req.s.id, name: req.s.name, parentPhone: req.s.parentPhone, score, total, correct: score, wrong, skipped, at: Date.now() });
  save();
  res.json({ score, total, correct: score, wrong, skipped, answers: t.questions.map(q => q.answer) });
});

/* ---------- WhatsApp alert lists for the owner (no SMS cost) ---------- */
app.get('/api/admin/alerts/:kind', admin, (req, res) => {
  const out = [];
  if (req.params.kind === 'daily') {
    const k = today();
    for (const s of Object.values(db.students)) {
      if (!active(s)) continue;
      const m = Math.floor((s.watch[k] || 0) / 60);
      if (m < GOAL_MIN) out.push({ name: s.name, parentPhone: s.parentPhone, msg: `Aurion EdTech: ${s.name} has watched only ${m} of ${GOAL_MIN} min today. Please encourage them to complete the classes.` });
    }
  } else {
    const now = new Date(), ym = today(new Date(now.getFullYear(), now.getMonth(), 1)).slice(0, 7);
    for (const s of Object.values(db.students)) {
      let tot = 0, met = 0, days = 0;
      for (const [d, sec] of Object.entries(s.watch)) if (d.startsWith(ym)) { tot += sec; days++; if (sec >= GOAL_MIN * 60) met++; }
      if (days) out.push({ name: s.name, parentPhone: s.parentPhone, msg: `Aurion EdTech monthly report (${ym}) for ${s.name}: studied ${days} days, ${(tot / 3600).toFixed(1)} hrs total, daily goal met on ${met} days.` });
    }
  }
  res.json({ alerts: out });
});

/* ---------- scheduled jobs (India time) ---------- */
async function dailyCheck() {
  const sent = [], k = today();
  for (const s of Object.values(db.students)) {
    if (!active(s)) continue;
    const m = Math.floor((s.watch[k] || 0) / 60);
    if (m >= GOAL_MIN) continue;
    if (db.alertLog.some(a => a.studentId === s.id && a.date === k)) continue; // already alerted today
    const msg = `Aurion EdTech: ${s.name} has watched only ${m} of ${GOAL_MIN} min today. Please encourage them to complete the classes.`;
    await sendSMS(s.parentPhone, msg);
    db.alertLog.push({ studentId: s.id, date: k, msg });
    sent.push(msg);
  }
  save(); return sent;
}
async function monthlyReports() {
  const sent = [], now = new Date(), prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const ym = today(prev).slice(0, 7);
  if (db.monthlySent[ym]) return sent; // already sent this month
  db.monthlySent[ym] = true; save();
  for (const s of Object.values(db.students)) {
    let tot = 0, met = 0, days = 0;
    for (const [d, sec] of Object.entries(s.watch)) if (d.startsWith(ym)) { tot += sec; days++; if (sec >= GOAL_MIN * 60) met++; }
    if (!days) continue;
    const msg = `Aurion EdTech monthly report (${ym}) for ${s.name}: studied ${days} days, ${(tot / 3600).toFixed(1)} hrs total, daily goal met on ${met} days.`;
    await sendSMS(s.parentPhone, msg); sent.push(msg);
  }
  return sent;
}
cron.schedule('0 21 * * *', dailyCheck, { timezone: 'Asia/Kolkata' });   // every day 9 PM (works when server is awake)
cron.schedule('0 9 1 * *', monthlyReports, { timezone: 'Asia/Kolkata' }); // 1st of month, 9 AM

// For free hosting that sleeps: ping these URLs from a free scheduler (cron-job.org).
// They also wake the server. Duplicate sends are prevented.
app.get('/api/cron/daily', async (req, res) => same(req.query.key || '', CRON_KEY) ? res.json({ sent: (await dailyCheck()).length }) : res.status(403).end());
app.get('/api/cron/monthly', async (req, res) => same(req.query.key || '', CRON_KEY) ? res.json({ sent: (await monthlyReports()).length }) : res.status(403).end());

loadDb().then(() => app.listen(PORT, () => console.log(`Aurion EdTech running on http://localhost:${PORT}`)))
  .catch(e => { console.error(e.message); process.exit(1); });
