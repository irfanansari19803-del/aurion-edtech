# Aurion EdTech: setup

## Run it
1. Install Node 18+.
2. `npm install`
3. Copy `.env.example` to `.env` and fill it in.
4. `npm start`, then open http://localhost:3000

Opening `public/index.html` directly works too, in **demo mode** (data stays in the browser, no real SMS or AI).

## Before going live: edit `public/index.html` (CFG at the top of the script)
- `upi`: already set to the owner UPI ID; change here if it ever changes.
- `plans`: prices (also edit `PLANS` in `server.js`, they must match).
- `wa`: owner WhatsApp number.

## How payment works
Student pays via the UPI QR / "Open UPI app" button, then submits the 12-digit UTR.
You verify it in your UPI app, then click **Approve** in the Owner panel (`/` → "Owner login").
This is manual verification. For automatic confirmation, integrate Razorpay or Cashfree (needs a business account) later.

## Parent alerts (WhatsApp, free)
Open the Owner panel -> **Parent alerts (WhatsApp)**. Tap "Today: goal not met" to list students who missed the daily goal, then tap "Send on WhatsApp" next to each name. WhatsApp opens with the message ready; press send. Do the same with "Monthly reports" on the 1st of each month.
Optional automatic SMS (paid): fill the Twilio keys in `.env`; the server then also sends SMS at 9 PM IST daily and monthly.

## Hosting
Deploy on Render, Railway or a VPS (needs a persistent disk because `db.json` is the database). For many students, move to PostgreSQL/MongoDB.

## Security notes
Change `ADMIN_KEY`, serve over HTTPS, and keep `.env` private.

## Free deploy (Render + Supabase + cron-job.org)
1. **Supabase** (supabase.com, free): create a project, open SQL Editor, run `supabase.sql`. Then copy Project URL and the `service_role` key (Settings -> API).
2. **GitHub**: upload this folder to a new repo.
3. **Render** (render.com, free): New -> Blueprint -> pick the repo. Enter `ADMIN_KEY`, `CRON_KEY`, `SUPABASE_URL`, `SUPABASE_KEY`, `ANTHROPIC_API_KEY` and SMS keys.
4. **cron-job.org** (free, only needed for optional automatic SMS): add two jobs (timezone Asia/Kolkata):
   - Daily 9:00 PM: `https://YOUR-APP.onrender.com/api/cron/daily?key=YOUR_CRON_KEY`
   - 1st of month 9:00 AM: `https://YOUR-APP.onrender.com/api/cron/monthly?key=YOUR_CRON_KEY`
   Add a job every 10 min (recommended) to open `https://YOUR-APP.onrender.com/api/health` so the site does not sleep.

Notes: Render free sleeps after 15 min idle (first visit may take ~30 s). Anthropic API and SMS are pay-per-use and not free.
