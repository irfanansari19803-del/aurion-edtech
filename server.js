// Aurion EdTech backend: students, watch-time, AI questions, UPI payment approval, parent SMS alerts, monthly reports.
require('dotenv').config();
const express = require('express');
const cors = require('cors');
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
let db = { students: {}, payments: [], recorded: [], live: [], mentor: [], alertLog: [], monthlySent: {}, contacts: [], tests: [], results: [] };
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
const uid = () => crypto.randomBytes(5).toString('hex');
const today = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const hash = (pin, salt) => crypto.scryptSync(pin, salt, 32).toString('hex');
const pub = s => ({ id: s.id, name: s.name, cls: s.cls, phone: s.phone, parentPhone: s.parentPhone, plan: s.plan, paidUntil: s.paidUntil, trialUsed: s.trialUsed, joined: s.joined || 0 });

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

/* ---------- app ---------- */
const app = express();
app.use(cors());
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
const admin = (req, res, next) => (req.headers['x-admin'] === ADMIN_KEY ? next() : res.status(403).json({ error: 'Wrong owner key' }));
const active = s => s.paidUntil > Date.now();
const ten = v => /^\d{10}$/.test(String(v));

app.get('/api/health', (_, res) => res.json({ ok: true }));

app.post('/api/register', (req, res) => {
  const { name, cls, phone, parentPhone, pin } = req.body;
  if (!name || !cls || !ten(phone) || !ten(parentPhone) || !/^\d{4}$/.test(pin)) return res.status(400).json({ error: 'Please fill all fields correctly' });
  if (Object.values(db.students).some(s => s.phone === phone)) return res.status(400).json({ error: 'Phone already registered' });
  const salt = uid();
  const grant = Object.values(db.students).filter(x => x.parentPhone === parentPhone && x.trialUsed).length < 2; // 7-day free trial, max 2 per parent number
  const s = { id: uid(), name: String(name).slice(0, 60), cls: String(cls).slice(0, 40), phone, parentPhone, salt, pinHash: hash(pin, salt), token: uid() + uid(), plan: grant ? 'freetrial' : null, paidUntil: grant ? Date.now() + 7 * 864e5 : 0, trialUsed: grant, watch: {}, joined: Date.now() };
  db.students[s.id] = s; save();
  res.json({ token: s.token, user: pub(s) });
});

app.post('/api/login', (req, res) => {
  const s = Object.values(db.students).find(x => x.phone === req.body.phone);
  if (!s || hash(String(req.body.pin), s.salt) !== s.pinHash) return res.status(401).json({ error: 'Wrong phone or PIN' });
  s.token = uid() + uid(); save();
  res.json({ token: s.token, user: pub(s) });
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
  req.s.watch[k] = (req.s.watch[k] || 0) + sec; save();
  res.json({ ok: true });
});

app.get('/api/progress', auth, (req, res) => res.json({ days: req.s.watch, goalMin: GOAL_MIN }));

app.get('/api/content', auth, (req, res) => {
  if (!active(req.s)) return res.json({ recorded: [], live: [] });
  const canLive = ['freetrial', 'trial', 'pro', 'elite'].includes(req.s.plan);
  res.json({ recorded: db.recorded, live: canLive ? db.live : [] });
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
app.post('/api/payments', auth, (req, res) => {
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
  if (p.plan === 'trial') s.trialUsed = true;
  s.plan = p.plan;
  s.paidUntil = Math.max(Date.now(), s.paidUntil) + PLANS[p.plan].days * 864e5;
  save(); res.json({ ok: true });
});
app.post('/api/admin/content', admin, (req, res) => {
  const { kind, item } = req.body;
  if (!['recorded', 'live'].includes(kind)) return res.status(400).json({ error: 'Bad kind' });
  db[kind].push({ id: uid(), ...item }); save(); res.json({ ok: true });
});
app.post('/api/admin/run-daily', admin, async (_, res) => res.json({ sent: await dailyCheck() }));
app.post('/api/admin/run-monthly', admin, async (_, res) => res.json({ sent: await monthlyReports() }));

/* ---------- MCQ tests made by the owner (no AI cost) ---------- */
app.post('/api/admin/tests', admin, (req, res) => {
  const { title, subject, questions, grand } = req.body;
  if (!title || !Array.isArray(questions) || !questions.length || questions.length > 200) return res.status(400).json({ error: 'Invalid test' });
  const ok = questions.every(q => q.q && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4);
  if (!ok) return res.status(400).json({ error: 'Each question needs 4 options and a correct answer' });
  db.tests.push({ id: uid(), title: String(title).slice(0, 100), subject: String(subject || '').slice(0, 60), at: Date.now(), grand: !!grand,
    questions: questions.map(q => ({ q: String(q.q).slice(0, 500), options: q.options.map(o => String(o).slice(0, 200)), answer: q.answer })) });
  save(); res.json({ ok: true });
});
app.get('/api/admin/tests', admin, (_, res) => res.json({ tests: db.tests.map(t => ({ id: t.id, title: t.title, subject: t.subject, count: t.questions.length, grand: !!t.grand })) }));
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
  if (!active(req.s)) return res.status(402).json({ error: 'Plan required' });
  res.json({ tests: db.tests.map(t => {
    const mine = db.results.find(r => r.testId === t.id && r.studentId === req.s.id) || null;
    let done = null;
    if (mine) {
      done = { score: mine.score, total: mine.total, correct: mine.correct, wrong: mine.wrong, skipped: mine.skipped, at: mine.at };
      if (t.grand) { const all = db.results.filter(r => r.testId === t.id); done.rank = 1 + all.filter(r => r.score > mine.score).length; done.of = all.length; }
    }
    return { id: t.id, title: t.title, subject: t.subject, count: t.questions.length, grand: !!t.grand, at: t.at, done };
  }) });
});
app.get('/api/tests/:id', auth, (req, res) => {
  if (!active(req.s)) return res.status(402).json({ error: 'Plan required' });
  const t = db.tests.find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Test not found' });
  res.json({ test: { id: t.id, title: t.title, questions: t.questions.map(q => ({ q: q.q, options: q.options })) } });
});
app.post('/api/tests/:id/submit', auth, (req, res) => {
  if (!active(req.s)) return res.status(402).json({ error: 'Plan required' });
  const t = db.tests.find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'Test not found' });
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
app.get('/api/cron/daily', async (req, res) => req.query.key === CRON_KEY ? res.json({ sent: (await dailyCheck()).length }) : res.status(403).end());
app.get('/api/cron/monthly', async (req, res) => req.query.key === CRON_KEY ? res.json({ sent: (await monthlyReports()).length }) : res.status(403).end());

loadDb().then(() => app.listen(PORT, () => console.log(`Aurion EdTech running on http://localhost:${PORT}`)))
  .catch(e => { console.error(e.message); process.exit(1); });
