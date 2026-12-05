'use strict';
// ═══════════════════════════════════════════════════════════════
//  ApplyStack Express Backend
//  Auth · Claude AI Proxy · Stripe Subscriptions · PostgreSQL
// ═══════════════════════════════════════════════════════════════
const express    = require('express');
const path       = require('path');
const bcrypt     = require('bcryptjs');
const jwt        = require('jsonwebtoken');
const crypto     = require('crypto');
const { Pool }   = require('pg');
const Stripe     = require('stripe');
const rateLimit  = require('express-rate-limit');
const cors       = require('cors');

// ── Referral code generator ────────────────────────────────────
function genReferralCode() {
  // 8-char alphanumeric, URL-safe, case-insensitive
  return crypto.randomBytes(5).toString('base64url').toUpperCase().slice(0, 8).replace(/[^A-Z0-9]/g, 'X');
}

// ── Email Hiring Manager: job-key fingerprint ───────────────────
// "First come, first served" lock key for a job. Prefer the job
// posting URL (most precise); fall back to a normalised fingerprint
// of company + role + a slice of the JD when no URL is available.
function computeJobKey({ jobUrl, company, role, jd }) {
  if (jobUrl && jobUrl.trim()) {
    const norm = jobUrl.trim().toLowerCase().replace(/[?#].*$/, '').replace(/\/+$/, '');
    return 'url:' + crypto.createHash('sha256').update(norm).digest('hex');
  }
  const norm = [
    (company || '').trim().toLowerCase(),
    (role || '').trim().toLowerCase(),
    (jd || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 600),
  ].join('|');
  return 'fp:' + crypto.createHash('sha256').update(norm).digest('hex');
}


// ── Load env ───────────────────────────────────────────────────
try { require('dotenv').config(); } catch(e) {}

const PORT         = process.env.PORT          || 3000;
const JWT_SECRET   = process.env.JWT_SECRET    || 'CHANGE_THIS_SECRET_IN_PRODUCTION';
const CLAUDE_KEY   = process.env.CLAUDE_API_KEY;
const APP_URL      = process.env.APP_URL       || `http://localhost:${PORT}`;
const ADMIN_SECRET = process.env.ADMIN_SECRET  || '';
const OWNER_EMAIL  = (process.env.OWNER_EMAIL  || '').toLowerCase();
const RESEND_KEY   = process.env.RESEND_API_KEY || '';
const CRON_SECRET  = process.env.CRON_SECRET   || '';
const stripe       = Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder');

// ── PostgreSQL pool ────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

// ── Create tables on startup ───────────────────────────────────
(async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id                     SERIAL PRIMARY KEY,
      email                  TEXT   UNIQUE NOT NULL,
      password_hash          TEXT   NOT NULL,
      plan                   TEXT   NOT NULL DEFAULT 'free',
      stripe_customer_id     TEXT,
      stripe_subscription_id TEXT,
      subscription_status    TEXT,
      tailoring_count        INTEGER NOT NULL DEFAULT 0,
      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS beta_codes (
      id         SERIAL PRIMARY KEY,
      code       TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_by    TEXT,
      used_at    TIMESTAMPTZ
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS saved_resumes (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL,
      name       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Onboarding email stage tracker (0=none,1=welcome sent,2=day-2 sent,3=day-7 sent)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_stage INTEGER NOT NULL DEFAULT 0;`);
  // Referral columns (idempotent — ADD COLUMN IF NOT EXISTS)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_credits INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by INTEGER;`);
  // Back-fill referral codes for existing users who don't have one
  await pool.query(`
    UPDATE users SET referral_code = UPPER(SUBSTRING(MD5(RANDOM()::TEXT), 1, 8))
    WHERE referral_code IS NULL;
  `);
  // Unique index (idempotent)
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_idx ON users(referral_code);`);
  // Job search daily counter — two columns: count + the date it was last reset
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS job_searches_today INTEGER NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS job_searches_date DATE;`);
  // Career Data Vault — JSONB column on users (stored alongside the user row)
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS career_vault JSONB;`);
  // Email Hiring Manager — cross-user "first come, first served" job locks
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hiring_outreach_locks (
      id                SERIAL PRIMARY KEY,
      job_key           TEXT UNIQUE NOT NULL,
      job_url           TEXT,
      company           TEXT,
      role              TEXT,
      locked_by_user_id INTEGER NOT NULL,
      locked_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      contacts          JSONB,
      draft             JSONB,
      status            TEXT NOT NULL DEFAULT 'researching',
      sent_at           TIMESTAMPTZ,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Job Application Tracker — persistent per-user entries
  await pool.query(`
    CREATE TABLE IF NOT EXISTS job_applications (
      id                       TEXT PRIMARY KEY,
      user_id                  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      company                  TEXT NOT NULL,
      role                     TEXT NOT NULL,
      date                     TEXT,
      status                   TEXT NOT NULL DEFAULT 'Applied',
      notes                    TEXT,
      status_date              TIMESTAMPTZ,
      application_method       TEXT,
      follow_up_date           TEXT,
      salary_range             TEXT,
      job_url                  TEXT,
      ats_score                INTEGER,
      jd                       TEXT,
      recruiter_name           TEXT,
      recruiter_email          TEXT,
      recruiter_phone          TEXT,
      recruiter_linkedin       TEXT,
      resume_file_name         TEXT,
      resume_file_data         TEXT,
      cover_letter_file_name   TEXT,
      cover_letter_file_data   TEXT,
      template                 TEXT,
      template_label           TEXT,
      profile                  TEXT,
      profile_label            TEXT,
      created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // Muse AI Connector — per-user API keys
  await pool.query(`
    CREATE TABLE IF NOT EXISTS muse_api_keys (
      id         SERIAL PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      api_key    TEXT UNIQUE NOT NULL,
      label      TEXT NOT NULL DEFAULT 'Muse Connector',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_used  TIMESTAMPTZ
    );
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS muse_api_keys_user_idx ON muse_api_keys(user_id);`);

  // ── ApplyAgent tables ─────────────────────────────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agent_configs (
      id           SERIAL PRIMARY KEY,
      user_id      INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      job_title    TEXT NOT NULL DEFAULT '',
      location     TEXT,
      min_ats      INTEGER NOT NULL DEFAULT 65,
      max_days     INTEGER NOT NULL DEFAULT 7,
      schedule     TEXT NOT NULL DEFAULT 'daily',
      active       BOOLEAN NOT NULL DEFAULT false,
      auto_approve BOOLEAN NOT NULL DEFAULT false,
      notify_email TEXT,
      last_run_at  TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agent_queue (
      id                TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
      user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      company           TEXT NOT NULL,
      role              TEXT NOT NULL,
      job_url           TEXT,
      location          TEXT,
      jd                TEXT,
      ats_score         INTEGER,
      resume_html       TEXT,
      cover_letter_html TEXT,
      status            TEXT NOT NULL DEFAULT 'pending',
      pin_question      TEXT,
      found_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_at       TIMESTAMPTZ,
      applied_at        TIMESTAMPTZ,
      notes             TEXT
    );
    ALTER TABLE agent_queue ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ;
    ALTER TABLE agent_configs ADD COLUMN IF NOT EXISTS auto_approve BOOLEAN NOT NULL DEFAULT false;
  `);
  console.log('Database ready.');
})().catch(err => { console.error('DB init error:', err); process.exit(1); });

// ══════════════════════════════════════════════════════════════
//  EMAIL — Resend HTTP API (no SDK needed)
// ══════════════════════════════════════════════════════════════
async function sendEmail(to, subject, html, opts) {
  if (!RESEND_KEY) return; // silently skip if not configured
  opts = opts || {};
  try {
    const payload = {
      from:    opts.from || 'ApplyStack <onboarding@resend.dev>',
      to:      [to],
      subject,
      html,
    };
    if (opts.replyTo) payload.reply_to = opts.replyTo;
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      console.error('Resend error:', err);
    }
  } catch (e) {
    console.error('Email send error:', e.message);
  }
}

// ── Email wrapper ─────────────────────────────────────────────
function emailBase(content) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,sans-serif;background:#f8fafc;margin:0;padding:40px 20px;}
  .wrap{max-width:560px;margin:0 auto;}
  .card{background:#fff;border-radius:16px;padding:40px 36px;border:1px solid #e2e8f0;}
  .logo{font-size:1.4rem;font-weight:900;color:#1a2744;margin-bottom:28px;}
  .logo span{color:#4f6ef7;}
  h2{font-size:1.4rem;font-weight:800;color:#1a2744;margin:0 0 14px;}
  p{font-size:.95rem;color:#475569;line-height:1.7;margin:0 0 16px;}
  .btn{display:inline-block;background:#4f6ef7;color:#fff;text-decoration:none;padding:14px 28px;border-radius:50px;font-weight:700;font-size:.95rem;margin:8px 0 20px;}
  .tip{background:#f0f4ff;border-left:3px solid #4f6ef7;padding:14px 16px;border-radius:0 8px 8px 0;margin:18px 0;}
  .tip p{margin:0;font-size:.88rem;color:#1a2744;}
  ul{padding-left:20px;} li{font-size:.9rem;color:#475569;margin-bottom:8px;line-height:1.6;}
  .footer{margin-top:24px;font-size:.78rem;color:#94a3b8;text-align:center;line-height:1.7;}
  .footer a{color:#94a3b8;}
</style></head><body><div class="wrap"><div class="card">
<div class="logo">Apply<span>Stack</span></div>
${content}
</div>
<div class="footer">ApplyStack · <a href="${APP_URL}">applystack.ai</a><br>
You are receiving this because you signed up at ApplyStack.<br>
<a href="${APP_URL}/account.html">Manage preferences</a></div>
</div></body></html>`;
}

function emailWelcome() {
  return emailBase(`
<h2>Welcome to ApplyStack 👋</h2>
<p>You're all set. Here's how to get the best result from your first resume build:</p>
<ul>
  <li><strong>Upload your current resume</strong> — .docx or PDF both work. The more complete it is, the better the output.</li>
  <li><strong>Paste the full job description</strong> — not just the title. The AI reads every requirement and aligns your resume to it.</li>
  <li><strong>Check your ATS score</strong> — aim for 75+. The score shows which keywords are matched and which you're missing.</li>
  <li><strong>Download your .docx</strong> — edit it in Word or Google Docs if you want to tweak anything before applying.</li>
</ul>
<div class="tip"><p>💡 <strong>Pro tip:</strong> Use the Interview Coach after building your resume — it generates role-specific questions based on the same job description.</p></div>
<a href="${APP_URL}/app.html" class="btn">Build my first resume →</a>
<p>Most users finish their first tailored resume in under 4 minutes. You've got this.</p>
<p style="color:#94a3b8;font-size:.85rem">The ApplyStack team</p>`);
}

function emailDay2() {
  return emailBase(`
<h2>Most users finish in under 4 minutes ⏱️</h2>
<p>We noticed you haven't built your first tailored resume yet. That's okay — here's a quick-start so it takes less than 5 minutes:</p>
<ul>
  <li>Find a job posting you want to apply for</li>
  <li>Copy the full job description text</li>
  <li>Upload your current resume (any .pdf or .docx works)</li>
  <li>Hit <strong>Build Resume</strong> and ApplyStack does the rest</li>
</ul>
<a href="${APP_URL}/app.html" class="btn">Start my first resume</a>
<div class="tip"><p>💡 Don't have a polished resume yet? Upload whatever you have, even a rough draft. ApplyStack will restructure and rewrite it to match the role.</p></div>
<p>Your first resume is completely free, no credit card, no strings.</p>
<p style="color:#94a3b8;font-size:.85rem">The ApplyStack team</p>`);
}

function emailDay7() {
  return emailBase(`
<h2>You have 1 free tailoring left 🎯</h2>
<p>You have tried ApplyStack. Here is what Pro users do differently:</p>
<ul>
  <li>They tailor a <strong>different resume for every role</strong> they apply to (not one generic version)</li>
  <li>They use the <strong>ATS score to hit 80+</strong> before submitting — recruiters use filters that cut off below 70</li>
  <li>They generate a <strong>matching cover letter</strong> in the same session, so the tone is consistent</li>
  <li>They practice with the <strong>Interview Coach</strong> right after, using questions from the same JD</li>
</ul>
<a href="${APP_URL}/account.html" class="btn">Upgrade to Pro — $9/month →</a>
<p>Pro is $9/month or $79/year. Cancel anytime. 30-day money-back guarantee.</p>
<div class="tip"><p>💡 <strong>Referral deal:</strong> Invite a friend — you both get a free bonus tailoring when they complete their first resume. Find your link in <a href="${APP_URL}/account.html">your account</a>.</p></div>
<p style="color:#94a3b8;font-size:.85rem">The ApplyStack team</p>`);
}

// ── JWT helpers ────────────────────────────────────────────────
function signToken(userId) {
  return jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: '30d' });
}
function verifyToken(token) {
  try { return jwt.verify(token, JWT_SECRET); } catch(e) { return null; }
}

// ── Auth middleware ────────────────────────────────────────────
function requireAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'Invalid or expired token' });
  pool.query('SELECT * FROM users WHERE id = $1', [payload.sub])
    .then(result => {
      const user = result.rows[0];
      if (!user) return res.status(401).json({ error: 'User not found' });
      // Owner always gets Pro regardless of what's in the DB
      if (OWNER_EMAIL && user.email === OWNER_EMAIL) {
        user.plan = 'pro';
        user.subscription_status = 'active';
      }
      req.user = user;
      next();
    })
    .catch(err => {
      console.error('Auth DB error:', err);
      res.status(500).json({ error: 'Authentication error' });
    });
}

// ── Muse API key middleware ────────────────────────────────────
// Muse passes  X-Muse-Key: <key>  on every request.
// We look it up, attach req.user, and update last_used.
async function requireMuseAuth(req, res, next) {
  const key = req.headers['x-muse-key'] || '';
  if (!key) return res.status(401).json({ error: 'Missing X-Muse-Key header' });
  try {
    const r = await pool.query(
      `SELECT k.*, u.* FROM muse_api_keys k
         JOIN users u ON u.id = k.user_id
        WHERE k.api_key = $1`,
      [key]
    );
    if (!r.rows.length) return res.status(401).json({ error: 'Invalid Muse API key' });
    const row = r.rows[0];
    req.user = row;
    // async last_used update — don't block the request
    pool.query('UPDATE muse_api_keys SET last_used = NOW() WHERE api_key = $1', [key]).catch(() => {});
    next();
  } catch (e) {
    console.error('Muse auth error:', e);
    res.status(500).json({ error: 'Auth error' });
  }
}

// ── Express app ────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// Stripe webhook needs raw body — mount BEFORE express.json()
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);

app.use(express.json({ limit: '16mb' }));

// Rate limiting
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: { error: 'Too many requests, please try again later.' } });
const aiLimiter   = rateLimit({ windowMs:  1 * 60 * 1000, max: 10, message: { error: 'Too many AI requests. Please slow down.' } });

// ══════════════════════════════════════════════════════════════
//  AUTH ROUTES
// ══════════════════════════════════════════════════════════════
app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const { email, password, betaCode, referredBy } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Invalid email address.' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

    const normalEmail = email.toLowerCase();
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [normalEmail]);
    if (existing.rows.length) return res.status(409).json({ error: 'An account with this email already exists.' });

    // Determine plan — owner always gets Pro; valid beta code grants 24h Pro
    let plan = 'free';
    let subscriptionStatus = null;
    const isOwner = OWNER_EMAIL && normalEmail === OWNER_EMAIL;

    if (isOwner) {
      plan = 'pro';
      subscriptionStatus = 'active';
    } else if (betaCode) {
      const codeRow = await pool.query(
        `SELECT * FROM beta_codes WHERE code = $1 AND used_by IS NULL AND expires_at > NOW()`,
        [betaCode.trim().toUpperCase()]
      );
      if (!codeRow.rows.length) return res.status(400).json({ error: 'Invalid or expired beta code.' });
      plan = 'pro';
      subscriptionStatus = 'beta';
      // Mark code as used
      await pool.query(
        'UPDATE beta_codes SET used_by = $1, used_at = NOW() WHERE code = $2',
        [normalEmail, betaCode.trim().toUpperCase()]
      );
    }

    // Resolve referrer (if a valid referral code was passed)
    let referrerId = null;
    if (referredBy) {
      const refRow = await pool.query(
        'SELECT id FROM users WHERE referral_code = $1',
        [referredBy.trim().toUpperCase()]
      );
      if (refRow.rows.length) referrerId = refRow.rows[0].id;
    }

    const hash = await bcrypt.hash(password, 12);
    // Generate a unique referral code for the new user
    let newCode = genReferralCode();
    // Retry on collision (extremely unlikely but safe)
    for (let i = 0; i < 5; i++) {
      const chk = await pool.query('SELECT id FROM users WHERE referral_code = $1', [newCode]);
      if (!chk.rows.length) break;
      newCode = genReferralCode();
    }
    const result = await pool.query(
      'INSERT INTO users (email, password_hash, plan, subscription_status, referral_code, referred_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [normalEmail, hash, plan, subscriptionStatus, newCode, referrerId]
    );
    const user = result.rows[0];
    const token = signToken(user.id);
    res.json({ token, user: safeUser(user) });
    // Send welcome email (async — don't block response)
    sendEmail(normalEmail, 'Welcome to ApplyStack 👋', emailWelcome()).then(async () => {
      await pool.query('UPDATE users SET onboarding_stage = 1 WHERE id = $1', [user.id]);
    }).catch(() => {});
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: 'Invalid email or password.' });
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ error: 'Invalid email or password.' });
    if (OWNER_EMAIL && user.email === OWNER_EMAIL) {
      user.plan = 'pro';
      user.subscription_status = 'active';
    }
    const token = signToken(user.id);
    res.json({ token, user: safeUser(user) });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed. Please try again.' });
  }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: safeUser(req.user) });
});

// ── Password Reset ─────────────────────────────────────────────
// Ensure reset-token columns exist (idempotent)
pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token TEXT`).catch(() => {});
pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires TIMESTAMPTZ`).catch(() => {});

app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  // Always return success to prevent email enumeration
  res.json({ success: true, message: 'If that email exists, a reset link has been sent.' });
  try {
    const { email } = req.body || {};
    if (!email) return;
    const result = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
    if (!result.rows.length) return; // no such user — already responded
    const userId = result.rows[0].id;
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await pool.query(
      'UPDATE users SET reset_token = $1, reset_token_expires = $2 WHERE id = $3',
      [token, expires, userId]
    );
    const resetUrl = `${APP_URL}/reset-password.html?token=${token}`;
    const html = emailBase(`
<h2>Reset your password</h2>
<p>We received a request to reset the password for your ApplyStack account.</p>
<a href="${resetUrl}" class="btn">Reset my password →</a>
<p>This link expires in <strong>1 hour</strong>. If you didn't request this, you can safely ignore this email — your password won't change.</p>
<p style="color:#94a3b8;font-size:.85rem">The ApplyStack team</p>`);
    await sendEmail(email.toLowerCase(), 'Reset your ApplyStack password', html);
  } catch (err) {
    console.error('Forgot password error:', err);
  }
});

app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!token || !password) return res.status(400).json({ error: 'Token and new password are required.' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    const result = await pool.query(
      'SELECT id FROM users WHERE reset_token = $1 AND reset_token_expires > NOW()',
      [token]
    );
    if (!result.rows.length) return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
    const userId = result.rows[0].id;
    const hash = await bcrypt.hash(password, 12);
    await pool.query(
      'UPDATE users SET password_hash = $1, reset_token = NULL, reset_token_expires = NULL WHERE id = $2',
      [hash, userId]
    );
    res.json({ success: true, message: 'Password updated successfully. You can now sign in.' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ error: 'Could not reset password. Please try again.' });
  }
});

app.delete('/api/auth/account', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    // Prevent owner account from being deleted
    if (OWNER_EMAIL && req.user.email === OWNER_EMAIL) {
      return res.status(403).json({ error: 'The owner account cannot be deleted.' });
    }
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete account error:', err);
    res.status(500).json({ error: 'Could not delete account. Please try again.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  RESUME LIBRARY ROUTES
// ══════════════════════════════════════════════════════════════

// List saved resumes for current user
app.get('/api/resumes', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, created_at FROM saved_resumes WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json({ resumes: result.rows });
  } catch (err) {
    console.error('List resumes error:', err);
    res.status(500).json({ error: 'Could not load saved resumes.' });
  }
});

// Save a resume to the library
app.post('/api/resumes', requireAuth, async (req, res) => {
  try {
    const { name, content } = req.body || {};
    if (!name || !content) return res.status(400).json({ error: 'Name and content are required.' });
    if (content.length > 50000) return res.status(400).json({ error: 'Resume text too long (max 50,000 chars).' });

    const isOwner = OWNER_EMAIL && req.user.email === OWNER_EMAIL;
    const isPro   = isOwner || (req.user.plan === 'pro' && ['active','beta'].includes(req.user.subscription_status));

    // Free users: max 1 saved resume; Pro: max 10
    const limit = isPro ? 10 : 1;
    const existing = await pool.query(
      'SELECT COUNT(*) FROM saved_resumes WHERE user_id = $1', [req.user.id]
    );
    if (parseInt(existing.rows[0].count) >= limit) {
      if (!isPro) return res.status(402).json({ error: 'upgrade_required', message: 'Free plan allows 1 saved resume. Upgrade to Pro to save up to 10.' });
      return res.status(400).json({ error: 'You have reached the 10-resume library limit.' });
    }

    const result = await pool.query(
      'INSERT INTO saved_resumes (user_id, name, content) VALUES ($1, $2, $3) RETURNING id, name, created_at',
      [req.user.id, name.trim().slice(0, 80), content]
    );
    res.json({ resume: result.rows[0] });
  } catch (err) {
    console.error('Save resume error:', err);
    res.status(500).json({ error: 'Could not save resume.' });
  }
});

// Load full content of a saved resume
app.get('/api/resumes/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, content, created_at FROM saved_resumes WHERE id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Resume not found.' });
    res.json({ resume: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Could not load resume.' });
  }
});

// Delete a saved resume
app.delete('/api/resumes/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM saved_resumes WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Resume not found.' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not delete resume.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  CLAUDE AI PROXY
// ══════════════════════════════════════════════════════════════
app.post('/api/claude', requireAuth, aiLimiter, async (req, res) => {
  const { type, system, userMsg, maxTokens, model } = req.body || {};
  const user = req.user;

  // ── Gating logic ───────────────────────────────────────────
  // Owner always has unlimited access; beta testers treated as Pro
  const isOwner = OWNER_EMAIL && user.email === OWNER_EMAIL;
  const isPro = isOwner || (user.plan === 'pro' && ['active', 'beta'].includes(user.subscription_status));

  // 'score' type (pre-tailoring match preview) is free for all users
  // 'jobs'  type (job match engine keyword extraction) — free with 3 searches/day limit
  if (type === 'score') {
    // no gating — everyone can check their match score
  } else if (type === 'jobs') {
    // Free users get 3 job searches per day; Pro users are unlimited
    if (!isPro) {
      const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
      const FREE_JOB_SEARCH_LIMIT = 3;
      // If the stored date is not today, reset the counter first
      const lastDate = user.job_searches_date ? user.job_searches_date.toISOString().slice(0, 10) : null;
      const dailyCount = (lastDate === today) ? (user.job_searches_today || 0) : 0;
      if (dailyCount >= FREE_JOB_SEARCH_LIMIT) {
        return res.status(402).json({
          error: 'upgrade_required',
          message: `You have used your ${FREE_JOB_SEARCH_LIMIT} free job searches for today. Upgrade to Pro for unlimited searches.`,
        });
      }
      // Increment daily counter using real columns
      pool.query(
        `UPDATE users SET job_searches_today = $1, job_searches_date = $2 WHERE id = $3`,
        [dailyCount + 1, today, user.id]
      ).catch(() => {});
    }
  } else if (type === 'tailor') {
    const freeLimit = 1 + (user.referral_credits || 0);
    if (!isPro && user.tailoring_count >= freeLimit) {
      return res.status(402).json({
        error: 'upgrade_required',
        message: 'You have used your free resume tailoring. Upgrade to Pro for unlimited tailoring.',
      });
    }
  } else {
    if (!isPro) {
      return res.status(402).json({
        error: 'upgrade_required',
        message: 'This feature requires a ApplyStack Pro subscription.',
      });
    }
  }

  if (!CLAUDE_KEY) {
    return res.status(503).json({ error: 'AI service not configured. Please contact support.' });
  }

  // ── Call Claude ────────────────────────────────────────────
  try {
    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'claude-sonnet-4-6',
        max_tokens: maxTokens || 8000,
        system,
        messages: [{ role: 'user', content: userMsg }],
      }),
    });

    if (!claudeRes.ok) {
      const err = await claudeRes.json().catch(() => ({}));
      const msg = (err.error && err.error.message) ? err.error.message : `AI error ${claudeRes.status}`;
      return res.status(502).json({ error: msg });
    }

    const json = await claudeRes.json();
    const text = json.content[0].text.trim();

    // Increment tailor count after successful tailor call
    if (type === 'tailor') {
      await pool.query(
        'UPDATE users SET tailoring_count = tailoring_count + 1, updated_at = NOW() WHERE id = $1',
        [user.id]
      );
      // On first build — award referral credit to both referrer and this user
      const freshUser = await pool.query(
        'SELECT tailoring_count, referred_by FROM users WHERE id = $1', [user.id]
      );
      const fu = freshUser.rows[0];
      if (fu && fu.tailoring_count === 1 && fu.referred_by) {
        await pool.query(
          'UPDATE users SET referral_credits = referral_credits + 1, updated_at = NOW() WHERE id = $1',
          [fu.referred_by]
        );
        await pool.query(
          'UPDATE users SET referral_credits = referral_credits + 1, updated_at = NOW() WHERE id = $1',
          [user.id]
        );
      }
    }

    res.json({ text });
  } catch (err) {
    console.error('Claude proxy error:', err);
    res.status(502).json({ error: 'AI request failed. Please try again.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  FREE SCORE PREVIEW  — no auth, IP rate-limited (5/hour/IP)
// ══════════════════════════════════════════════════════════════
const scorePreviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,   // 1 hour
  max: 5,
  keyGenerator: (req) => req.ip,
  message: { error: 'You have used all 5 free previews for this hour. Create a free account for unlimited scoring.' },
});

app.post('/api/score-preview', scorePreviewLimiter, async (req, res) => {
  const { resumeText, jd } = req.body || {};
  if (!resumeText || typeof resumeText !== 'string' || resumeText.trim().length < 50) {
    return res.status(400).json({ error: 'Please provide your resume text.' });
  }
  if (!jd || typeof jd !== 'string' || jd.trim().length < 30) {
    return res.status(400).json({ error: 'Please provide the job description.' });
  }
  if (!CLAUDE_KEY) {
    return res.status(503).json({ error: 'AI service not configured.' });
  }
  try {
    const sys = 'You are a resume ATS specialist. Assess how well a resume matches a job description. Return ONLY valid JSON, no markdown.';
    const prompt = [
      'Score how well this resume matches this job description on a 0-100 scale.',
      '',
      'JOB DESCRIPTION:', jd.slice(0, 3000),
      '',
      'RESUME:', resumeText.slice(0, 3000),
      '',
      'Return exactly this JSON:',
      '{"score":42,"label":"Fair Match","summary":"1 sentence on overall fit","matched":["up to 5 keywords already present"],"missing":["up to 5 important missing keywords"],"verdict":"One action sentence on the biggest improvement opportunity."}',
    ].join('\n');

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1000,
        system: sys,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!claudeRes.ok) throw new Error('AI error ' + claudeRes.status);
    const raw = (await claudeRes.json()).content[0].text.trim();

    // Extract JSON robustly
    let jsonStr = null;
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) { jsonStr = fenced[1].trim(); }
    else { const s = raw.indexOf('{'); if (s !== -1) jsonStr = raw.slice(s, raw.lastIndexOf('}') + 1); }
    if (!jsonStr) throw new Error('Invalid AI response.');

    res.json(JSON.parse(jsonStr));
  } catch (err) {
    console.error('score-preview error:', err);
    res.status(502).json({ error: 'Could not compute score. Please try again.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  JD URL SCRAPER  — multi-strategy job description extractor
//  Strategy order:
//    1. Board-specific JSON APIs (Greenhouse, Lever, Ashby, Workday)
//    2. JSON-LD structured data embedded in HTML
//    3. Open Graph / meta description tags
//    4. Raw HTML stripping
// ══════════════════════════════════════════════════════════════

// ── Helpers ────────────────────────────────────────────────────
async function timedFetch(url, options = {}, ms = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...options, signal: ctrl.signal });
    clearTimeout(t);
    return r;
  } catch (e) { clearTimeout(t); throw e; }
}

function htmlToText(html) {
  if (!html) return '';
  // Step 1: remove script/style blocks entirely
  html = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  html = html.replace(/<style[\s\S]*?<\/style>/gi, '');
  // Step 2: convert block/line elements to whitespace BEFORE stripping tags
  html = html.replace(/<br\s*\/?>/gi, '\n');
  html = html.replace(/<\/p>/gi, '\n\n');
  html = html.replace(/<p[^>]*>/gi, '');
  html = html.replace(/<\/h[1-6]>/gi, '\n\n');
  html = html.replace(/<h[1-6][^>]*>/gi, '\n');
  html = html.replace(/<\/div>/gi, '\n');
  html = html.replace(/<\/tr>/gi, '\n');
  html = html.replace(/<\/td>/gi, ' ');
  // Step 3: list items → bullet points
  html = html.replace(/<li[^>]*>/gi, '\n• ');
  html = html.replace(/<\/li>/gi, '');
  html = html.replace(/<\/ul>/gi, '\n');
  html = html.replace(/<\/ol>/gi, '\n');
  // Step 4: strip ALL remaining HTML tags (catches <strong>, <em>, <a>, <span>, etc.)
  html = html.replace(/<[^>]+>/g, '');
  // Step 5: decode HTML entities
  html = html
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&[a-z0-9#]+;/gi, ' ');
  // Step 6: normalise whitespace
  html = html.replace(/[ \t]{2,}/g, ' ');
  html = html.replace(/\n[ \t]+/g, '\n');
  html = html.replace(/\n{3,}/g, '\n\n');
  return html.trim();
}

// Format a JSON-LD jobLocation value into a readable string
function formatJobLocation(loc) {
  if (!loc) return '';
  if (typeof loc === 'string') return loc;
  if (Array.isArray(loc)) return loc.map(formatJobLocation).filter(Boolean).join(', ');
  // Schema.org Place / PostalAddress
  const addr = loc.address || loc;
  const parts = [
    addr.streetAddress,
    addr.addressLocality,
    addr.addressRegion,
    addr.addressCountry,
  ].filter(Boolean);
  return parts.join(', ');
}

// Format a JSON-LD MonetaryAmount / baseSalary value into a readable string
function formatSalary(sal) {
  if (!sal) return '';
  if (typeof sal === 'string' || typeof sal === 'number') return String(sal);
  const val = sal.value || sal;
  if (val && typeof val === 'object') {
    const min = val.minValue || val.min;
    const max = val.maxValue || val.max;
    const cur = sal.currency || val.currency || '';
    if (min && max) return `${cur}${min} – ${cur}${max}`.trim();
    if (min || max) return `${cur}${min || max}`.trim();
  }
  return '';
}

function extractJsonLd(html) {
  // Pull all JSON-LD blocks and look for JobPosting schema
  const blocks = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const m of blocks) {
    try {
      const data = JSON.parse(m[1]);
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        const type = (item['@type'] || '').toLowerCase();
        if (type === 'jobposting' || type.includes('job')) {
          const parts = [];
          if (item.title)                    parts.push('Job Title: ' + item.title);
          if (item.hiringOrganization?.name) parts.push('Company: ' + item.hiringOrganization.name);
          const loc = formatJobLocation(item.jobLocation);
          if (loc)                           parts.push('Location: ' + loc);
          if (item.employmentType)           parts.push('Type: ' + item.employmentType);
          const sal = formatSalary(item.baseSalary);
          if (sal)                           parts.push('Salary: ' + sal);
          if (item.description)              parts.push('\n' + htmlToText(item.description));
          if (item.responsibilities)         parts.push('Responsibilities:\n' + htmlToText(String(item.responsibilities)));
          if (item.qualifications)           parts.push('Qualifications:\n' + htmlToText(String(item.qualifications)));
          if (item.skills)                   parts.push('Skills: ' + (Array.isArray(item.skills) ? item.skills.join(', ') : item.skills));
          const text = parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
          if (text.length > 200) return text;
        }
      }
    } catch (_) {}
  }
  return null;
}

// ── Board-specific API strategies ──────────────────────────────

async function tryGreenhouseApi(url) {
  // https://boards.greenhouse.io/COMPANY/jobs/JOB_ID
  // https://COMPANY.greenhouse.io/jobs/JOB_ID
  const m1 = url.match(/boards\.greenhouse\.io\/([^/]+)\/jobs\/(\d+)/i);
  const m2 = url.match(/([^./]+)\.greenhouse\.io\/jobs\/(\d+)/i);
  const m = m1 || m2;
  if (!m) return null;
  const [, company, jobId] = m;
  const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${company}/jobs/${jobId}`;
  const r = await timedFetch(apiUrl, { headers: { Accept: 'application/json' } });
  if (!r.ok) return null;
  const d = await r.json();
  const parts = [];
  if (d.title)    parts.push('Job Title: ' + d.title);
  if (d.location?.name) parts.push('Location: ' + d.location.name);
  if (d.content)  parts.push(htmlToText(d.content));
  return parts.join('\n').trim() || null;
}

async function tryLeverApi(url) {
  // https://jobs.lever.co/COMPANY/UUID
  const m = url.match(/jobs\.lever\.co\/([^/]+)\/([a-f0-9-]{36})/i);
  if (!m) return null;
  const [, company, jobId] = m;
  const apiUrl = `https://api.lever.co/v0/postings/${company}/${jobId}?mode=json`;
  const r = await timedFetch(apiUrl, { headers: { Accept: 'application/json' } });
  if (!r.ok) return null;
  const d = await r.json();
  const parts = [];
  if (d.text)      parts.push('Job Title: ' + d.text);
  if (d.categories?.location) parts.push('Location: ' + d.categories.location);
  if (d.categories?.team)     parts.push('Team: ' + d.categories.team);
  if (d.descriptionPlain)     parts.push(d.descriptionPlain);
  else if (d.description)     parts.push(htmlToText(d.description));
  if (d.lists) {
    for (const list of d.lists) {
      if (list.text) parts.push('\n' + list.text + ':');
      if (list.content) parts.push(htmlToText(list.content));
    }
  }
  return parts.join('\n').trim() || null;
}

async function tryAshbyApi(url) {
  // https://jobs.ashbyhq.com/COMPANY/UUID
  const m = url.match(/jobs\.ashbyhq\.com\/([^/]+)\/([a-f0-9-]{36})/i);
  if (!m) return null;
  const [, , jobId] = m;
  const apiUrl = `https://api.ashbyhq.com/posting-public/job-posting/${jobId}`;
  const r = await timedFetch(apiUrl, { headers: { Accept: 'application/json' } });
  if (!r.ok) return null;
  const d = await r.json();
  const job = d.jobPosting || d;
  const parts = [];
  if (job.title)          parts.push('Job Title: ' + job.title);
  if (job.locationName)   parts.push('Location: '  + job.locationName);
  if (job.employmentType) parts.push('Type: '      + job.employmentType);
  if (job.descriptionHtml) parts.push(htmlToText(job.descriptionHtml));
  else if (job.description) parts.push(job.description);
  return parts.join('\n').trim() || null;
}

async function tryWorkdayApi(url) {
  // https://TENANT.wd{N}.myworkdayjobs.com/SITE/job/LOCATION/TITLE_JOBID
  const m = url.match(/^https?:\/\/([^.]+)\.(wd\d+)\.myworkdayjobs\.com\/([^/]+)\/job\/[^/]+\/[^_]+_([A-Z0-9]+)/i);
  if (!m) return null;
  const [, tenant, wdInst, site, jobId] = m;
  // Workday CXS API endpoint
  const apiUrl = `https://${tenant}.${wdInst}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs/${jobId}/jobPostingDetails`;
  try {
    const r = await timedFetch(apiUrl, {
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    if (!r.ok) return null;
    const d = await r.json();
    const parts = [];
    const job = d.jobPostingInfo || d;
    if (job.title)        parts.push('Job Title: ' + job.title);
    if (job.jobReqId)     parts.push('Job ID: '    + job.jobReqId);
    if (job.locationsText) parts.push('Location: ' + job.locationsText);
    if (job.timeType)     parts.push('Type: '      + job.timeType);
    const desc = job.jobDescription || job.jobPostingDescription || '';
    if (desc) parts.push(htmlToText(desc));
    const additional = job.additionalJobDescription || '';
    if (additional) parts.push(htmlToText(additional));
    const text = parts.join('\n').trim();
    return text.length > 100 ? text : null;
  } catch (_) { return null; }
}

async function tryIndeedEmbed(url) {
  // Indeed URLs sometimes have a viewjob page with clean HTML
  // Try fetching with a full browser UA
  if (!/indeed\.com/i.test(url)) return null;
  const r = await timedFetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
    },
  });
  if (!r.ok) return null;
  const html = await r.text();
  const jsonLd = extractJsonLd(html);
  if (jsonLd) return jsonLd;
  return null;
}

// ── Main route ─────────────────────────────────────────────────
app.post('/api/fetch-jd', requireAuth, async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'url is required' });
  }
  const cleanUrl = url.trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    return res.status(400).json({ error: 'Only http/https URLs are supported.' });
  }

  try {
    // ── Strategy 1: Board-specific JSON APIs ──────────────────
    const boardStrategies = [
      tryGreenhouseApi,
      tryLeverApi,
      tryAshbyApi,
      tryWorkdayApi,
      tryIndeedEmbed,
    ];
    for (const strategy of boardStrategies) {
      try {
        const text = await strategy(cleanUrl);
        if (text && text.length > 150) {
          const trimmed = text.length > 8000 ? text.slice(0, 8000) + '\n[…truncated]' : text;
          return res.json({ text: trimmed });
        }
      } catch (_) {}
    }

    // ── Strategy 2: Fetch HTML + JSON-LD extraction ────────────
    const r = await timedFetch(cleanUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
    });

    if (!r.ok) {
      return res.status(502).json({ error: `Page returned ${r.status}. Please copy and paste the job description manually.` });
    }

    const html = await r.text();

    // Try JSON-LD first (most reliable for JS-heavy boards)
    const jsonLdText = extractJsonLd(html);
    if (jsonLdText && jsonLdText.length > 150) {
      const trimmed = jsonLdText.length > 8000 ? jsonLdText.slice(0, 8000) + '\n[…truncated]' : jsonLdText;
      return res.json({ text: trimmed });
    }

    // ── Strategy 3: Raw HTML strip ─────────────────────────────
    let text = htmlToText(html);

    if (text.length < 200) {
      // Likely a JS-rendered SPA — give a helpful, specific message
      const isKnownSpa = /workday|icims|taleo|successfactors|smartrecruiters|jobvite|brassring/i.test(cleanUrl);
      const hint = isKnownSpa
        ? 'This job board loads content with JavaScript which our server cannot run. Open the posting in your browser, select all text (Ctrl/Cmd+A), copy, and paste it into the text box below.'
        : 'This page does not contain enough readable text. Try copying the job description directly from your browser and pasting it below.';
      return res.status(422).json({ error: hint });
    }

    if (text.length > 8000) text = text.slice(0, 8000) + '\n[…truncated]';
    res.json({ text });

  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'The page took too long to load. Please paste the job description manually.' });
    }
    console.error('fetch-jd error:', err);
    res.status(502).json({ error: 'Could not fetch the URL. Please paste the job description manually.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  ADMIN ROUTES (beta code management)
// ══════════════════════════════════════════════════════════════
function requireAdmin(req, res, next) {
  const secret = req.headers['x-admin-secret'] || '';
  if (!ADMIN_SECRET || secret !== ADMIN_SECRET) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

// Generate a new beta code (custom expiry: default 1 day)
app.post('/api/admin/generate-code', requireAdmin, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(365, parseInt(req.body && req.body.days) || 1));
    const code = [
      Math.random().toString(36).slice(2,6),
      Math.random().toString(36).slice(2,6),
      Math.random().toString(36).slice(2,6),
    ].join('-').toUpperCase();

    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const result = await pool.query(
      `INSERT INTO beta_codes (code, expires_at) VALUES ($1, $2) RETURNING *`,
      [code, expiresAt]
    );
    res.json({ code: result.rows[0] });
  } catch (err) {
    console.error('Generate code error:', err);
    res.status(500).json({ error: 'Failed to generate code.' });
  }
});

// List all beta codes
app.get('/api/admin/codes', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM beta_codes ORDER BY created_at DESC'
    );
    res.json({ codes: result.rows });
  } catch (err) {
    console.error('List codes error:', err);
    res.status(500).json({ error: 'Failed to fetch codes.' });
  }
});

// List all users
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, plan, subscription_status, tailoring_count, created_at FROM users ORDER BY created_at DESC'
    );
    res.json({ users: result.rows });
  } catch (err) {
    console.error('List users error:', err);
    res.status(500).json({ error: 'Failed to fetch users.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  BILLING ROUTES (Stripe)
// ══════════════════════════════════════════════════════════════
app.post('/api/billing/create-checkout', requireAuth, async (req, res) => {
  try {
    const { plan } = req.body || {};
    const priceId = plan === 'annual'
      ? process.env.STRIPE_PRICE_ANNUAL
      : process.env.STRIPE_PRICE_MONTHLY;

    if (!priceId) return res.status(503).json({ error: 'Billing not configured. Please contact support.' });

    const user = req.user;
    let customerId = user.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({ email: user.email, metadata: { userId: String(user.id) } });
      customerId = customer.id;
      await pool.query(
        'UPDATE users SET stripe_customer_id = $1, updated_at = NOW() WHERE email = $2',
        [customerId, user.email]
      );
    }

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${APP_URL}/account.html?success=1`,
      cancel_url:  `${APP_URL}/account.html?canceled=1`,
      allow_promotion_codes: true,
      metadata: { userId: String(user.id) },
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Checkout error:', err);
    res.status(500).json({ error: 'Could not create checkout session.' });
  }
});

app.post('/api/billing/portal', requireAuth, async (req, res) => {
  try {
    const user = req.user;
    if (!user.stripe_customer_id) return res.status(400).json({ error: 'No billing account found.' });
    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: `${APP_URL}/account.html`,
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('Portal error:', err);
    res.status(500).json({ error: 'Could not open billing portal.' });
  }
});

// ── Stripe Webhook ─────────────────────────────────────────────
async function handleStripeWebhook(req, res) {
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET || '');
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        if (session.mode === 'subscription' && session.subscription) {
          const sub = await stripe.subscriptions.retrieve(session.subscription);
          const userId = session.metadata && session.metadata.userId;
          if (userId) {
            await pool.query(
              'UPDATE users SET plan = $1, stripe_customer_id = $2, stripe_subscription_id = $3, subscription_status = $4, updated_at = NOW() WHERE id = $5',
              ['pro', session.customer, sub.id, sub.status, parseInt(userId)]
            );
          }
        }
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object;
        if (sub.status === 'active') {
          await pool.query(
            'UPDATE users SET plan = $1, subscription_status = $2, updated_at = NOW() WHERE stripe_subscription_id = $3',
            ['pro', 'active', sub.id]
          );
        } else if (['past_due', 'unpaid'].includes(sub.status)) {
          await pool.query(
            'UPDATE users SET subscription_status = $1, updated_at = NOW() WHERE stripe_subscription_id = $2',
            [sub.status, sub.id]
          );
        }
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        await pool.query(
          "UPDATE users SET plan = 'free', subscription_status = $1, updated_at = NOW() WHERE stripe_subscription_id = $2",
          ['canceled', sub.id]
        );
        break;
      }
      case 'invoice.payment_failed': {
        const inv = event.data.object;
        if (inv.subscription) {
          await pool.query(
            'UPDATE users SET subscription_status = $1, updated_at = NOW() WHERE stripe_subscription_id = $2',
            ['past_due', inv.subscription]
          );
        }
        break;
      }
    }
  } catch (err) {
    console.error('Webhook handler error:', err);
  }

  res.json({ received: true });
}

// ══════════════════════════════════════════════════════════════
//  CRON — Onboarding email scheduler
//  Call daily from Render's cron service or any HTTP scheduler:
//    GET /api/cron/onboarding?secret=CRON_SECRET
// ══════════════════════════════════════════════════════════════
app.get('/api/cron/onboarding', async (req, res) => {
  // Validate cron secret (skip check if CRON_SECRET not configured)
  if (CRON_SECRET && req.query.secret !== CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  try {
    let sent2 = 0, sent3 = 0;

    // Email 2 — day 2, zero builds done, welcome email already sent
    const day2 = await pool.query(`
      SELECT id, email FROM users
      WHERE onboarding_stage = 1
        AND tailoring_count = 0
        AND created_at <= NOW() - INTERVAL '2 days'
        AND created_at >= NOW() - INTERVAL '5 days'
    `);
    for (const u of day2.rows) {
      await sendEmail(u.email, 'Most users finish in under 4 minutes ⏱️', emailDay2());
      await pool.query('UPDATE users SET onboarding_stage = 2 WHERE id = $1', [u.id]);
      sent2++;
    }

    // Email 3 — day 7, still on free plan, at least one build done or not
    const day7 = await pool.query(`
      SELECT id, email FROM users
      WHERE onboarding_stage < 3
        AND plan = 'free'
        AND subscription_status IS DISTINCT FROM 'active'
        AND created_at <= NOW() - INTERVAL '7 days'
        AND created_at >= NOW() - INTERVAL '10 days'
    `);
    for (const u of day7.rows) {
      await sendEmail(u.email, 'You have 1 free tailoring left 🎯', emailDay7());
      await pool.query('UPDATE users SET onboarding_stage = 3 WHERE id = $1', [u.id]);
      sent3++;
    }

    res.json({ ok: true, sent2, sent3 });
  } catch (err) {
    console.error('Onboarding cron error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── Referral API ───────────────────────────────────────────────
app.get('/api/referral', requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const countRes = await pool.query(
      'SELECT COUNT(*) AS cnt FROM users WHERE referred_by = $1', [user.id]
    );
    res.json({
      referral_code:    user.referral_code || '',
      referral_count:   parseInt(countRes.rows[0].cnt, 10),
      referral_credits: user.referral_credits || 0,
    });
  } catch (err) {
    console.error('Referral API error:', err);
    res.status(500).json({ error: 'Could not load referral info.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  INTERVIEW PREP ENDPOINT
// ══════════════════════════════════════════════════════════════
app.post('/api/interview-prep', requireAuth, aiLimiter, async (req, res) => {
  const { company, role, jd, resumeSummary } = req.body || {};

  if (!company || !role) {
    return res.status(400).json({ error: 'Company and role are required.' });
  }

  const serperKey = process.env.SERPER_API_KEY;
  const user = req.user;

  // Gating: interview prep requires Pro
  const isOwner = OWNER_EMAIL && user.email === OWNER_EMAIL;
  const isPro = isOwner || (user.plan === 'pro' && ['active', 'beta'].includes(user.subscription_status));
  if (!isPro) {
    return res.status(402).json({
      error: 'upgrade_required',
      message: 'Interview Prep requires a ApplyStack Pro subscription.',
    });
  }

  if (!CLAUDE_KEY) {
    return res.status(503).json({ error: 'AI service not configured. Please contact support.' });
  }

  try {
    // Parallel execution: Company Brief + Interview Questions
    const results = await Promise.all([
      // Task 1: Company Brief
      (async () => {
        try {
          let briefContext = '';

          // Try Serper search if available
          if (serperKey) {
            try {
              const searches = [
                `"${company}" company culture values`,
                `"${company}" ${role} interview`
              ];

              for (const query of searches) {
                const sresp = await fetch('https://google.serper.dev/search', {
                  method: 'POST',
                  headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ q: query, num: 5 }),
                  signal: AbortSignal.timeout(8000),
                });

                if (sresp.ok) {
                  const sdata = await sresp.json();
                  const snippets = (sdata.organic || []).slice(0, 5).map(r => r.snippet || '').filter(Boolean);
                  briefContext += snippets.join('\n') + '\n';
                }
              }
            } catch (e) {
              console.error('Serper search error:', e.message);
              // Continue with Claude-only fallback
            }
          }

          // Call Claude to generate company brief
          const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              'x-api-key': CLAUDE_KEY,
              'anthropic-version': '2023-06-01',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: 'claude-sonnet-4-6',
              max_tokens: 1000,
              system: 'You are an expert recruiter. Generate a JSON object for a company brief. Return ONLY valid JSON, no markdown.',
              messages: [{
                role: 'user',
                content: [
                  `Generate a company brief for "${company}" applying for a "${role}" role.`,
                  briefContext ? `Use this research context:\n${briefContext}` : 'Use your training knowledge.',
                  `Return exactly this JSON structure:`,
                  `{`,
                  `  "about": "2-3 sentence company overview",`,
                  `  "culture": ["value 1", "value 2", "value 3", "value 4"],`,
                  `  "recentNews": ["news point 1", "news point 2", "news point 3"],`,
                  `  "lookingFor": ["trait/skill 1", "trait/skill 2", "trait/skill 3", "trait/skill 4"],`,
                  `  "questionsToAsk": ["Smart question 1?", "Smart question 2?", "Smart question 3?"]`,
                  `}`
                ].join('\n')
              }],
            }),
          });

          if (!claudeRes.ok) {
            console.error('Claude brief error:', claudeRes.status);
            // Return fallback brief
            return {
              about: 'Unable to generate company brief. Please research the company before your interview.',
              culture: ['Innovation', 'Collaboration', 'Excellence', 'Growth'],
              recentNews: ['Check LinkedIn for recent company news.', 'Review their latest press releases.', 'Browse their social media.'],
              lookingFor: ['Technical skills', 'Problem-solving', 'Team collaboration', 'Communication'],
              questionsToAsk: ['What does success look like in this role?', 'How does the team measure impact?', 'What are the key priorities for the next quarter?']
            };
          }

          const json = await claudeRes.json();
          let text = json.content[0].text.trim();

          // Extract JSON robustly
          let briefData = null;
          const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
          if (fenced) { text = fenced[1].trim(); }
          const s = text.indexOf('{');
          if (s !== -1) text = text.slice(s, text.lastIndexOf('}') + 1);

          briefData = JSON.parse(text);
          return briefData;
        } catch (err) {
          console.error('Company brief error:', err.message);
          // Return fallback brief
          return {
            about: 'Unable to generate company brief. Please research the company before your interview.',
            culture: ['Innovation', 'Collaboration', 'Excellence', 'Growth'],
            recentNews: ['Check LinkedIn for recent company news.', 'Review their latest press releases.', 'Browse their social media.'],
            lookingFor: ['Technical skills', 'Problem-solving', 'Team collaboration', 'Communication'],
            questionsToAsk: ['What does success look like in this role?', 'How does the team measure impact?', 'What are the key priorities for the next quarter?']
          };
        }
      })(),

      // Task 2: Interview Questions
      (async () => {
        try {
          const jdExcerpt = (jd || '').slice(0, 1500);
          const summaryText = resumeSummary ? `Resume summary:\n${resumeSummary}\n\n` : '';

          const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              'x-api-key': CLAUDE_KEY,
              'anthropic-version': '2023-06-01',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: 'claude-sonnet-4-6',
              max_tokens: 2500,
              system: 'You are an expert interview coach. Generate interview questions and STAR-framework answers. Return ONLY valid JSON, no markdown.',
              messages: [{
                role: 'user',
                content: [
                  `Generate 12 interview questions for a "${role}" position at "${company}".`,
                  `Job description excerpt:\n${jdExcerpt}`,
                  summaryText,
                  `Categories: 3 Behavioural, 3 Technical, 3 Situational, 3 Culture-fit.`,
                  `Return a JSON array of objects:`,
                  `[`,
                  `  {`,
                  `    "question": "The interview question?",`,
                  `    "type": "Behavioural|Technical|Situational|Culture-fit",`,
                  `    "suggestedAnswer": "3-4 sentence STAR-framework answer personalised to the candidate's background"`,
                  `  },`,
                  `  ...`,
                  `]`
                ].join('\n')
              }],
            }),
          });

          if (!claudeRes.ok) {
            console.error('Claude questions error:', claudeRes.status);
            return [];
          }

          const json = await claudeRes.json();
          let text = json.content[0].text.trim();

          // Extract JSON robustly
          let questions = [];
          const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
          if (fenced) { text = fenced[1].trim(); }
          const s = text.indexOf('[');
          if (s !== -1) text = text.slice(s, text.lastIndexOf(']') + 1);

          questions = JSON.parse(text);
          return Array.isArray(questions) ? questions : [];
        } catch (err) {
          console.error('Interview questions error:', err.message);
          return [];
        }
      })(),
    ]);

    const [brief, questions] = results;
    res.json({ brief, questions });

  } catch (err) {
    console.error('Interview prep error:', err);
    res.status(502).json({ error: 'Could not generate interview prep. Please try again.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  CAREER DATA VAULT
//  Persistent store for a user's complete career history.
//  Stored as a JSONB blob on the users table (no separate tables
//  needed — keeps the schema simple and the data portable).
//
//  Shape of career_vault JSON:
//  {
//    name, email, phone, location, linkedin, website, summary,
//    skills: [string, …],
//    jobs: [{ id, title, company, location, start, end, current, bullets:[…] }, …],
//    education: [{ id, degree, school, year, gpa }, …],
//    certs: [{ id, name, issuer, year }, …],
//    updatedAt: ISO string
//  }
// ══════════════════════════════════════════════════════════════

// GET /api/career — return the user's vault (null if empty)
app.get('/api/career', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT career_vault FROM users WHERE id = $1',
      [req.user.id]
    );
    const vault = result.rows[0]?.career_vault || null;
    res.json({ vault });
  } catch (err) {
    console.error('Career vault GET error:', err);
    res.status(500).json({ error: 'Could not load career vault.' });
  }
});

// POST /api/career — save/update the vault (full upsert)
app.post('/api/career', requireAuth, async (req, res) => {
  try {
    const vault = req.body?.vault;
    if (!vault || typeof vault !== 'object') {
      return res.status(400).json({ error: 'vault object is required.' });
    }
    // Stamp the update time server-side
    vault.updatedAt = new Date().toISOString();
    // Basic size guard (~500 KB raw)
    const raw = JSON.stringify(vault);
    if (raw.length > 500000) {
      return res.status(400).json({ error: 'Career vault data is too large (max 500 KB).' });
    }
    await pool.query(
      'UPDATE users SET career_vault = $1, updated_at = NOW() WHERE id = $2',
      [vault, req.user.id]
    );
    res.json({ ok: true, vault });
  } catch (err) {
    console.error('Career vault POST error:', err);
    res.status(500).json({ error: 'Could not save career vault.' });
  }
});


app.post('/api/improve-bullet', requireAuth, async (req, res) => {
  const { bullet, jobTitle, company } = req.body || {};
  if (!bullet || !bullet.trim()) return res.status(400).json({ error: 'bullet required' });
  if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI not configured' });
  const system = 'You are an expert resume writer. Improve this bullet point.\nRules: Start with strong past-tense verb. Add metric/number if possible. Max 25 words. Do NOT invent facts. Return ONLY the improved bullet.';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method:'POST', headers:{'x-api-key':CLAUDE_KEY,'anthropic-version':'2023-06-01','content-type':'application/json'}, body: JSON.stringify({ model:'claude-haiku-4-5-20251001', max_tokens:120, system, messages:[{role:'user',content:'Job: '+(jobTitle||'')+' at '+(company||'')+'\nBullet: '+bullet.trim()+'\nImprove it:'}]}) });
    if (!r.ok) return res.status(502).json({ error: 'AI error' });
    const j = await r.json();
    res.json({ improved: j.content[0].text.trim() });
  } catch(e) { res.status(500).json({ error: 'Could not improve bullet.' }); }
});

app.post('/api/generate-summary', requireAuth, async (req, res) => {
  const { vault } = req.body || {};
  if (!vault) return res.status(400).json({ error: 'vault required' });
  if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI not configured' });
  const jobs = (vault.jobs || []).slice(0,3).map(j => (j.title||'') + ' at ' + (j.company||'')).join('; ');
  const system = 'Write a 3-sentence professional resume summary. Sentence 1: years of experience + expertise. Sentence 2: top strengths or accomplishments. Sentence 3: what they bring next. No I/me. Max 65 words. Return ONLY the summary.';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method:'POST', headers:{'x-api-key':CLAUDE_KEY,'anthropic-version':'2023-06-01','content-type':'application/json'}, body: JSON.stringify({ model:'claude-haiku-4-5-20251001', max_tokens:200, system, messages:[{role:'user',content:'Level: '+(vault.careerLevel||'')+' Industry: '+(vault.industry||'')+'\nSkills: '+(vault.skills||'').slice(0,200)+'\nRoles: '+jobs+'\nWrite the summary:'}]}) });
    if (!r.ok) return res.status(502).json({ error: 'AI error' });
    const j = await r.json();
    res.json({ summary: j.content[0].text.trim() });
  } catch(e) { res.status(500).json({ error: 'Could not generate summary.' }); }
});

// ── Jobs API diagnostic endpoint ────────────────────────────────
// Visit /api/jobs-test in browser (while logged in) to check config + live call.
app.get('/api/jobs-test', requireAuth, async (req, res) => {
  const serperKey = process.env.SERPER_API_KEY;
  const rapidKey  = process.env.RAPIDAPI_KEY;
  const result = {
    keys: {
      SERPER_API_KEY: serperKey ? `set (${serperKey.slice(0,6)}…)` : 'NOT SET',
      RAPIDAPI_KEY:   rapidKey  ? `set (${rapidKey.slice(0,6)}…)`  : 'NOT SET',
    },
    tests: {}
  };

  if (serperKey) {
    // Test /jobs endpoint
    try {
      const r = await fetch('https://google.serper.dev/jobs', {
        method: 'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'business analyst canada', gl: 'ca', num: 3 }),
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json();
      result.tests.serper_jobs = r.ok
        ? { ok: true, status: r.status, jobCount: (d.jobs || []).length, rawKeys: Object.keys(d), firstJob: (d.jobs||[])[0]?.title || 'none', rawSnippet: JSON.stringify(d).slice(0, 400) }
        : { ok: false, status: r.status, rawSnippet: JSON.stringify(d).slice(0, 400) };
    } catch(e) { result.tests.serper_jobs = { ok: false, error: e.message }; }

    // Also test /search endpoint (backup strategy)
    try {
      const r = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: 'business analyst jobs canada', gl: 'ca', num: 3 }),
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json();
      result.tests.serper_search = r.ok
        ? { ok: true, status: r.status, organicCount: (d.organic||[]).length, rawKeys: Object.keys(d) }
        : { ok: false, status: r.status, rawSnippet: JSON.stringify(d).slice(0, 200) };
    } catch(e) { result.tests.serper_search = { ok: false, error: e.message }; }
  }

  if (rapidKey) {
    try {
      const r = await fetch('https://jsearch.p.rapidapi.com/search?query=software+engineer+canada&page=1&num_pages=1', {
        headers: { 'x-rapidapi-key': rapidKey, 'x-rapidapi-host': 'jsearch.p.rapidapi.com' },
        signal: AbortSignal.timeout(10000),
      });
      const d = await r.json();
      result.tests.jsearch = r.ok
        ? { ok: true, jobCount: (d.data || []).length, firstJob: (d.data||[])[0]?.job_title || 'none' }
        : { ok: false, status: r.status, body: JSON.stringify(d).slice(0, 200) };
    } catch(e) { result.tests.jsearch = { ok: false, error: e.message }; }
  }

  // Always test Remotive (free, no auth)
  try {
    const r = await fetch('https://remotive.com/api/remote-jobs?search=software+engineer&limit=2', { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    result.tests.remotive = r.ok
      ? { ok: true, jobCount: (d.jobs||[]).length }
      : { ok: false, status: r.status };
  } catch(e) { result.tests.remotive = { ok: false, error: e.message }; }

  res.json(result);
});

// ── Real Job Listings ───────────────────────────────────────────
// Priority: Serper.dev Google Jobs → JSearch (RapidAPI) → Remotive fallback
// Supports pagination via `start` param (0, 10, 20…).
app.post('/api/jobs-search', requireAuth, async (req, res) => {
  const { query, location, workType, datePosted = 'any', exp = 'any', start = 0 } = req.body || {};
  if (!query) return res.status(400).json({ error: 'query is required' });

  // Map date filter to Serper values
  const dateMap = { today: 'today', '3days': 'today', week: 'week', month: 'month' }; // Serper /jobs uses 'today' as closest for 3-day
  const tbsMap  = { today: 'qdr:d', '3days': 'qdr:d3', week: 'qdr:w', month: 'qdr:m' }; // for /search tbs param

  // Map experience level to query suffix
  const expSuffix = { entry: ' entry level junior', mid: ' mid level', senior: ' senior' }[exp] || '';

  const serperKey  = process.env.SERPER_API_KEY;
  const rapidKey   = process.env.RAPIDAPI_KEY;
  const errors     = []; // collect errors from each source for debugging

  // Detect ISO country code from a plain-text location string.
  // Canadian provinces and major cities are explicitly mapped to 'ca' so that
  // Serper uses the correct Google country and returns Canadian results.
  function countryCode(loc) {
    if (!loc) return null;
    const l = loc.toLowerCase().trim();
    const map = {
      // Canada — country, provinces, territories
      'canada':'ca','ontario':'ca','alberta':'ca','british columbia':'ca','bc':'ca',
      'quebec':'ca','manitoba':'ca','saskatchewan':'ca','nova scotia':'ca',
      'new brunswick':'ca','newfoundland':'ca','labrador':'ca','prince edward island':'ca',
      'pei':'ca','yukon':'ca','northwest territories':'ca','nwt':'ca','nunavut':'ca',
      // Canada — major cities
      'toronto':'ca','vancouver':'ca','calgary':'ca','edmonton':'ca','ottawa':'ca',
      'montreal':'ca','winnipeg':'ca','halifax':'ca','victoria':'ca','saskatoon':'ca',
      'regina':'ca','st. john\'s':'ca','kitchener':'ca','london ontario':'ca',
      'hamilton':'ca','brampton':'ca','mississauga':'ca','surrey':'ca','burnaby':'ca',
      // UK
      'uk':'gb','united kingdom':'gb','england':'gb','scotland':'gb','wales':'gb',
      'london':'gb','manchester':'gb','birmingham':'gb','edinburgh':'gb','glasgow':'gb',
      // Others
      'australia':'au','sydney':'au','melbourne':'au','brisbane':'au',
      'india':'in','germany':'de','france':'fr','netherlands':'nl',
      'usa':'us','united states':'us','america':'us','new york':'us','chicago':'us',
      'los angeles':'us','san francisco':'us','seattle':'us','austin':'us',
      'nigeria':'ng','lagos':'ng','abuja':'ng','south africa':'za','johannesburg':'za',
      'kenya':'ke','nairobi':'ke','ghana':'gh','accra':'gh',
      'ireland':'ie','dublin':'ie','new zealand':'nz','auckland':'nz',
      'singapore':'sg','pakistan':'pk','karachi':'pk','brazil':'br','sao paulo':'br',
      'mexico':'mx','uae':'ae','dubai':'ae','abu dhabi':'ae',
    };
    for (const [k, v] of Object.entries(map)) {
      if (l.includes(k)) return v;
    }
    return null;
  }

  // ── 1. Serper.dev ─────────────────────────────────────────────
  if (serperKey) {
    const gl = countryCode(location);

    // Known job board hostnames → display label
    // Priority sites (eluta, hiring.cafe, linkedin) are listed first for easy reference
    const BOARD_LABELS = {
      'eluta.ca':           'Eluta',
      'hiring.cafe':        'Hiring.cafe',
      'linkedin.com':       'LinkedIn',
      'indeed.com':         'Indeed', 'ca.indeed.com': 'Indeed',
      'glassdoor.com':      'Glassdoor', 'lever.co': 'Lever', 'greenhouse.io': 'Greenhouse',
      'workday.com':        'Workday', 'ashbyhq.com': 'Ashby', 'smartrecruiters.com': 'SmartRecruiters',
      'dover.com':          'Dover', 'jobs.google.com': 'Google Careers', 'careers.google.com': 'Google Careers',
      'ziprecruiter.com':   'ZipRecruiter', 'wellfound.com': 'Wellfound', 'monster.ca': 'Monster',
    };

    // Pick the best direct URL from a Serper job object.
    // Priority: non-Google applyOptions link → applyLink → link
    function pickBestUrl(j) {
      const opts = j.applyOptions || [];
      const direct = opts.find(o => o.link && !o.link.includes('google.com') && !o.link.includes('goo.gl'));
      return (direct && direct.link) || j.applyLink || j.link || null;
    }

    // Derive a readable board/platform label from a URL
    function platformLabel(url) {
      if (!url) return null;
      try {
        const host = new URL(url).hostname.replace('www.', '');
        for (const [k, v] of Object.entries(BOARD_LABELS)) { if (host.includes(k)) return v; }
        return host;
      } catch (e) { return null; }
    }

    // Detect aggregator/search-results pages masquerading as job postings.
    // Checks both title AND snippet because the snippet always betrays them
    // (e.g. "Browse 157 Costco, Business Analyst job openings from Remote").
    function isAggregatorResult(title, snippet) {
      const t = (title   || '');
      const s = (snippet || '');
      return (
        // Title patterns
        /\bjobs? (in|at|near|now available|available)\b/i.test(t) ||
        /\d[\d,]* .+ jobs?\b/i.test(t)                           ||
        /^(search|browse) \d/i.test(t)                           ||
        /\bjob listings?\b/i.test(t)                             ||
        // Snippet patterns — the dead giveaway
        /browse \d[\d,]* .+ jobs?/i.test(s)                      ||
        /search \d[\d,]* .+ jobs?/i.test(s)                      ||
        /\d[\d,]* .+ jobs? (now available|available in|in )/i.test(s) ||
        /discover .+ jobs? (in|at|near)/i.test(s)                ||
        /job openings? (from|in|at|on) /i.test(s)                ||
        /apply (now|today) for .+ jobs?/i.test(s)
      );
    }

    // Normalise a Serper /jobs result into a standard job object
    function normaliseSerperJob(j) {
      const ext  = j.detectedExtensions || j.detected_extensions || {};
      const opts = (j.applyOptions || []).map(o => ({ title: o.title, link: o.link }));
      const applyUrl = pickBestUrl(j);
      const via  = j.via || platformLabel(applyUrl);
      return {
        id:             j.jobId || j.job_id || (j.companyName + '|' + j.title),
        title:          j.title,
        company:        j.companyName || j.company_name || '',
        companyLogo:    null,
        location:       j.location || '',
        isRemote:       (j.location || '').toLowerCase().includes('remote') || workType === 'remote',
        applyUrl,
        applyOptions:   opts.filter(o => o.link && !o.link.includes('google.com')), // only direct links
        description:    (j.description || j.snippet || '').replace(/\s+/g, ' ').slice(0, 500),
        salary:         ext.salary || ext.salaryInfo || null,
        employmentType: ext.scheduleType || ext.schedule_type || null,
        posted:         ext.postedAt || ext.posted_at || null,
        source:         'Google Jobs',
        via,
      };
    }

    // Normalise a Serper /search organic result into a standard job object
    function normaliseOrganicResult(r, i) {
      const url = r.link || '';
      const via = platformLabel(url);
      // Strip "- LinkedIn" / "| Indeed" / "- Company Name" from end of title
      const cleanTitle = (r.title || '')
        .replace(/\s*[|\-–]\s*(LinkedIn|Indeed|Glassdoor|Workday|Lever|Greenhouse|Ashby|SmartRecruiters|ZipRecruiter|Monster).*$/i, '')
        .trim();
      // Google snippet format: "Company · Location · Full-time\nDescription…"
      let company = '';
      const snippetMeta = (r.snippet || '').match(/^([^·\n\|]+)\s*·/);
      if (snippetMeta) company = snippetMeta[1].trim();
      return {
        id:             'org-' + i + '-' + url.slice(-10),
        title:          cleanTitle || r.title || 'Job Opening',
        company,
        companyLogo:    null,
        location:       location || '',
        isRemote:       workType === 'remote' || (r.snippet || '').toLowerCase().includes('remote'),
        applyUrl:       url,
        applyOptions:   [],
        description:    (r.snippet || '').replace(/^[^·\n]+·[^·\n]+·[^·\n]*\n?/, '').trim(), // skip meta prefix
        salary:         null,
        employmentType: null,
        posted:         null,
        source:         'Google Jobs',
        via,
      };
    }

    // Helper: build common Serper /search body
    function serperSearchBody(q, extra = {}) {
      const body = { q, num: 20, ...extra };
      const glCode = gl || (location ? null : 'us');
      if (glCode) body.gl = glCode;
      if (!body.gl) delete body.gl;
      if (start > 0) body.start = start;
      if (tbsMap[datePosted]) body.tbs = tbsMap[datePosted];
      return body;
    }

    async function serperSearch(q, extraBody = {}) {
      const resp = await fetch('https://google.serper.dev/search', {
        method:  'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body:    JSON.stringify(serperSearchBody(q, extraBody)),
        signal:  AbortSignal.timeout(11000),
      });
      if (!resp.ok) throw new Error(`Serper /search HTTP ${resp.status}`);
      return resp.json();
    }

    // Build base query parts
    const baseQ   = query.trim() + expSuffix + (workType === 'remote' ? ' remote' : '') + (location ? ' ' + location.trim() : '');

    // ── Run all three Serper searches in PARALLEL ─────────────────
    // P1: Eluta.ca — Canadian job board, dedicated search, up to 10 results.
    // P2: Hiring.cafe + ATS boards — direct company postings + broader coverage.
    // P3: Google Jobs panel — LinkedIn/Indeed/Glassdoor aggregated feed.
    const [p1Result, p2Result, p3Result] = await Promise.allSettled([

      // P1 — Eluta.ca dedicated
      serperSearch(`${baseQ} site:eluta.ca`, { num: 20 }),

      // P2 — Hiring.cafe + broader ATS/job boards
      serperSearch(`${baseQ} (site:hiring.cafe OR site:jobs.lever.co OR site:boards.greenhouse.io OR site:ca.indeed.com OR site:ziprecruiter.com/jobs OR site:workday.com)`),

      // P3 — Google Jobs panel (LinkedIn, Indeed, Glassdoor all included)
      fetch('https://google.serper.dev/jobs', {
        method:  'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body:    JSON.stringify((() => {
          const b = { q: baseQ, num: 20 };
          if (start > 0) b.start = start;
          if (gl) b.gl = gl;
          if (dateMap[datePosted]) b.datePosted = dateMap[datePosted];
          return b;
        })()),
        signal: AbortSignal.timeout(10000),
      }).then(r => r.ok ? r.json() : Promise.reject(new Error(`/jobs HTTP ${r.status}`))),
    ]);

    // ── Extract jobs from each result ─────────────────────────────
    // Dedup key: normalised title+company
    const seen = new Set();
    function dedup(jobs) {
      return jobs.filter(j => {
        const k = ((j.title || '') + '|' + (j.company || '')).toLowerCase().replace(/\s+/g, ' ').trim();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }

    // Helper: normalise + filter aggregators in one step
    const cleanJobs = arr => arr.filter(j => !isAggregatorResult(j.title, j.description));

    // P1 — Eluta.ca dedicated
    let elutaJobs = [];
    if (p1Result.status === 'fulfilled') {
      const d = p1Result.value;
      const organic   = (d.organic || []).map(normaliseOrganicResult).filter(j => j.applyUrl);
      const jobsBlock = (d.jobs    || []).map(normaliseSerperJob);
      elutaJobs = cleanJobs([...organic, ...jobsBlock]);
      console.log(`Eluta.ca → ${elutaJobs.length} results`);
    } else {
      errors.push('Eluta search: ' + p1Result.reason?.message);
    }

    // P2 — Hiring.cafe + ATS boards
    let boardJobs = [];
    if (p2Result.status === 'fulfilled') {
      const d = p2Result.value;
      const organic   = (d.organic || []).map(normaliseOrganicResult).filter(j => j.applyUrl);
      const jobsBlock = (d.jobs    || []).map(normaliseSerperJob);
      boardJobs = cleanJobs([...jobsBlock, ...organic]);
      console.log(`Hiring.cafe + ATS boards → ${boardJobs.length} results`);
    } else {
      errors.push('Boards search: ' + p2Result.reason?.message);
    }

    // P3 — Google Jobs panel (LinkedIn, Indeed, Glassdoor all included)
    let googlePanelJobs = [];
    if (p3Result.status === 'fulfilled') {
      googlePanelJobs = cleanJobs((p3Result.value.jobs || []).map(normaliseSerperJob));
      console.log(`Google Jobs panel → ${googlePanelJobs.length} results`);
    } else {
      errors.push('Google Jobs panel: ' + p3Result.reason?.message);
    }

    // ── Merge: Eluta first, then Hiring.cafe/ATS, then Google Jobs panel ──
    const merged = dedup([...elutaJobs, ...boardJobs, ...googlePanelJobs]);
    if (merged.length > 0) {
      return res.json({ jobs: merged, source: 'google', hasMore: merged.length >= 15 });
    }
    errors.push('Serper: all strategies returned 0 results');
  }

  // ── 2. JSearch (RapidAPI) ─────────────────────────────────────
  if (rapidKey) {
    try {
      let searchQ = query.trim();
      if (workType === 'remote') searchQ += ' remote';
      if (location) searchQ += ' ' + location.trim(); // always include location for specificity

      const jDateMap = { today: 'today', '3days': 'today', week: 'week', month: 'month' };
      const params = new URLSearchParams({
        query:       searchQ + expSuffix,
        page:        String(Math.floor(start / 10) + 1),
        num_pages:   '2',
        date_posted: jDateMap[datePosted] || 'month',
      });
      if (workType === 'remote') params.set('remote_jobs_only', 'true');

      const jresp = await fetch(`https://jsearch.p.rapidapi.com/search?${params}`, {
        headers: { 'x-rapidapi-key': rapidKey, 'x-rapidapi-host': 'jsearch.p.rapidapi.com' },
        signal:  AbortSignal.timeout(10000),
      });
      if (!jresp.ok) throw new Error(`JSearch HTTP ${jresp.status}`);
      const jdata = await jresp.json();

      const jobs = (jdata.data || []).map(j => ({
        id:             j.job_id,
        title:          j.job_title,
        company:        j.employer_name,
        companyLogo:    j.employer_logo || null,
        location:       [j.job_city, j.job_state, j.job_country].filter(Boolean).join(', '),
        isRemote:       j.job_is_remote,
        applyUrl:       j.job_apply_link,
        applyOptions:   [],
        description:    (j.job_description || '').replace(/\s+/g, ' ').slice(0, 400),
        salary:         j.job_min_salary ? `$${Math.round(j.job_min_salary/1000)}k–$${Math.round(j.job_max_salary/1000)}k` : null,
        employmentType: j.job_employment_type || null,
        posted:         j.job_posted_at_datetime_utc || null,
        source:         'LinkedIn / Indeed',
        via:            null,
      }));

      return res.json({ jobs, source: 'jsearch', hasMore: jobs.length >= 10 });
    } catch (err) {
      console.error('JSearch error:', err.message);
      errors.push('JSearch: ' + err.message);
    }
  }

  // ── 3. Remotive (free, no-auth — remote jobs only) ────────────
  try {
    const rurl = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(query)}&limit=50`;
    const rresp = await fetch(rurl, { signal: AbortSignal.timeout(8000) });
    if (!rresp.ok) throw new Error(`Remotive HTTP ${rresp.status}`);
    const rdata = await rresp.json();

    let jobs = rdata.jobs || [];
    // ── Keyword relevance filter: Remotive search is loose, so only keep
    //    jobs whose TITLE contains at least one meaningful query keyword.
    const stopWords = new Set(['in','at','the','and','or','of','for','a','an','to','with','on','by','as','is','are','be','was','were','that','this','it']);
    const queryKeywords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2 && !stopWords.has(w));
    if (queryKeywords.length > 0) {
      const keyFiltered = jobs.filter(j => {
        const t = (j.title || '').toLowerCase();
        return queryKeywords.some(kw => t.includes(kw));
      });
      if (keyFiltered.length > 0) jobs = keyFiltered;
    }
    if (location) {
      const ll = location.toLowerCase();
      const filtered = jobs.filter(j =>
        (j.candidate_required_location || '').toLowerCase().includes(ll) ||
        ['worldwide', ''].includes((j.candidate_required_location || '').toLowerCase())
      );
      if (filtered.length >= 3) jobs = filtered;
    }

    const mapped = jobs.slice(start, start + 25).map(j => ({
      id:             String(j.id),
      title:          j.title,
      company:        j.company_name,
      companyLogo:    j.company_logo || null,
      location:       j.candidate_required_location || 'Remote',
      isRemote:       true,
      applyUrl:       j.url,
      applyOptions:   [],
      description:    (j.description || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').slice(0, 400),
      salary:         j.salary || null,
      employmentType: null,
      posted:         j.publication_date || null,
      source:         'Remotive',
      via:            null,
    }));

    return res.json({ jobs: mapped, source: 'remotive', hasMore: jobs.length > start + 25, _debug: errors.length ? errors : undefined });
  } catch (err) {
    console.error('Remotive error:', err.message);
    errors.push('Remotive: ' + err.message);
    // All sources failed — return empty with full debug info
    return res.json({ jobs: [], source: 'none', hasMore: false, _errors: errors });
  }
});

// ══════════════════════════════════════════════════════════════
//  AUTHENTIC JOBS — Direct ATS company job boards
//  Only returns results hosted on verified ATS platforms
//  (Greenhouse, Lever, Ashby, Workday, etc.) so every listing
//  is live and posted directly by the hiring company.
// ══════════════════════════════════════════════════════════════
app.post('/api/jobs-authentic', requireAuth, async (req, res) => {
  const { query, location, workType } = req.body || {};
  if (!query) return res.status(400).json({ error: 'query is required' });

  const serperKey = process.env.SERPER_API_KEY;
  if (!serperKey) return res.json({ jobs: [], source: 'none', reason: 'no-serper-key' });

  // Known ATS platforms whose public job boards are authoritative sources.
  // If a job lives here, it came directly from the company's hiring system.
  const VERIFIED_ATS_HOSTS = {
    'boards.greenhouse.io': 'Greenhouse',
    'jobs.lever.co': 'Lever',
    'apply.lever.co': 'Lever',
    'app.ashbyhq.com': 'Ashby',
    'jobs.ashbyhq.com': 'Ashby',
    'smartrecruiters.com': 'SmartRecruiters',
    'myworkdayjobs.com': 'Workday',
    'apply.workable.com': 'Workable',
    'jobs.workable.com': 'Workable',
    'bamboohr.com': 'BambooHR',
    'icims.com': 'iCIMS',
    'taleo.net': 'Taleo',
    'jobvite.com': 'Jobvite',
    'dover.com': 'Dover',
    'recruitee.com': 'Recruitee',
    'teamtailor.com': 'Teamtailor',
    'breezy.hr': 'Breezy HR',
    'pinpointhq.com': 'Pinpoint',
    'workday.com': 'Workday',
    'successfactors.com': 'SAP SuccessFactors',
    'hireez.com': 'HireEZ',
    'hiring.cafe': 'Hiring.cafe',
  };

  function detectATS(url) {
    if (!url) return null;
    try {
      const host = new URL(url).hostname.replace('www.', '');
      for (const [k, v] of Object.entries(VERIFIED_ATS_HOSTS)) {
        if (host.includes(k)) return v;
      }
    } catch {}
    return null;
  }

  // Build site: query targeting only ATS domains
  const atsSites = [
    'site:boards.greenhouse.io',
    'site:jobs.lever.co',
    'site:app.ashbyhq.com',
    'site:jobs.ashbyhq.com',
    'site:myworkdayjobs.com',
    'site:apply.workable.com',
    'site:smartrecruiters.com/jobs',
    'site:bamboohr.com/jobs',
    'site:dover.com/jobs',
    'site:recruitee.com',
    'site:teamtailor.com/jobs',
    'site:hiring.cafe',
  ].join(' OR ');

  let q = `${query.trim()} (${atsSites})`;
  if (workType === 'remote') q += ' remote';
  if (location) q += ' ' + location.trim();

  try {
    const sresp = await fetch('https://google.serper.dev/search', {
      method:  'POST',
      headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ q, num: 20 }),
      signal:  AbortSignal.timeout(12000),
    });
    if (!sresp.ok) throw new Error(`Serper HTTP ${sresp.status}`);
    const sdata = await sresp.json();

    const organic = sdata.organic || [];
    const jobs = organic
      .filter(r => r.link && detectATS(r.link))
      .map((r, i) => {
        const url  = r.link || '';
        const ats  = detectATS(url) || 'Direct';

        // Strip ATS/platform suffixes from title
        const cleanTitle = (r.title || '')
          .replace(/\s*[|\-–]\s*(Greenhouse|Lever|Ashby|Workday|SmartRecruiters|Workable|BambooHR|Jobvite|Recruitee|Teamtailor|Dover|iCIMS|Taleo).*$/i, '')
          .replace(/\s*\|\s*[^|]{1,60}$/, '') // strip trailing "| Company Name"
          .trim();

        // Derive company name from snippet or URL slug
        let company = '';
        const snippetMeta = (r.snippet || '').match(/^([^·•|\n]{3,50})\s*[·•|]/);
        if (snippetMeta) company = snippetMeta[1].trim();

        // Fallback: parse company slug from known URL patterns
        if (!company) {
          const ghMatch = url.match(/greenhouse\.io\/([^\/]+)/);
          if (ghMatch) company = ghMatch[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        }
        if (!company) {
          const lvMatch = url.match(/lever\.co\/([^\/]+)/);
          if (lvMatch) company = lvMatch[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        }
        if (!company) {
          const ashMatch = url.match(/ashbyhq\.com\/([^\/]+)/);
          if (ashMatch) company = ashMatch[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        }
        if (!company) {
          const wdMatch = url.match(/([^.]+)\.myworkdayjobs\.com/);
          if (wdMatch) company = wdMatch[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        }
        if (!company) {
          const hcMatch = url.match(/hiring\.cafe\/companies\/([^\/]+)/);
          if (hcMatch) company = hcMatch[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
        }

        const isRemote =
          workType === 'remote' ||
          (r.snippet || '').toLowerCase().includes('remote') ||
          (r.title   || '').toLowerCase().includes('remote');

        return {
          id:             'auth-' + i + '-' + url.slice(-10),
          title:          cleanTitle || r.title || 'Job Opening',
          company,
          companyLogo:    null,
          location:       location || (isRemote ? 'Remote' : ''),
          isRemote,
          applyUrl:       url,
          applyOptions:   [],
          description:    (r.snippet || '').replace(/\s+/g, ' ').trim(),
          salary:         null,
          employmentType: null,
          posted:         null,
          source:         ats,
          via:            ats,
          verified:       true,   // ← confirmed direct ATS source
        };
      });

    console.log(`Authentic /jobs → ${jobs.length} verified ATS listings for "${q.slice(0, 60)}"`);
    res.json({ jobs, source: 'authentic' });

  } catch (err) {
    console.error('Authentic jobs error:', err.message);
    res.json({ jobs: [], source: 'none', error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
//  CANADIAN GOVERNMENT & PROVINCIAL JOB BOARDS
//  Uses verified direct posting URLs (not aggregators).
//  Two focused Serper calls: federal + province-specific.
//  Results tagged gov:true, surfaced first in the UI.
// ══════════════════════════════════════════════════════════════
app.post('/api/jobs-gov-canada', requireAuth, async (req, res) => {
  const { query, location, workType } = req.body || {};
  if (!query) return res.status(400).json({ error: 'query is required' });

  const serperKey = process.env.SERPER_API_KEY;
  if (!serperKey) return res.json({ jobs: [], source: 'none', reason: 'no-serper-key' });

  // ── Verified direct posting domains — provinces + major cities ──────────
  const BOARD_LABELS = {
    // Federal
    'emploisfp-psjobs.cfp-psc.gc.ca': 'Government of Canada (GC Jobs)',
    'psjobs-emploisfp.psc-cfp.gc.ca': 'Government of Canada (GC Jobs)',
    'jobbank.gc.ca':                   'Job Bank Canada',
    // Ontario — Province
    'gojobs.gov.on.ca':                'Ontario Public Service',
    // Ontario — Cities
    'jobs.toronto.ca':                 'City of Toronto',
    'eos.toronto.ca':                  'City of Toronto',
    'jobs-emplois.ottawa.ca':          'City of Ottawa',
    'jobs.mississauga.ca':             'City of Mississauga',
    'brampton.ca':                     'City of Brampton',
    'hamilton.ca':                     'City of Hamilton',
    'kitchener.ca':                    'City of Kitchener',
    // Alberta — Province
    'jobpostings.alberta.ca':          'Government of Alberta',
    // Alberta — Cities
    'recruiting.calgary.ca':           'City of Calgary',
    'recruitment.edmonton.ca':         'City of Edmonton',
    'edmonton.taleo.net':              'City of Edmonton',
    // BC — Province
    'www2.gov.bc.ca':                  'BC Public Service',
    'bcpublicservice.hua.hrsmart.com': 'BC Public Service',
    // BC — Cities
    'jobs.vancouver.ca':               'City of Vancouver',
    'surrey.ca':                       'City of Surrey',
    'burnaby.ca':                      'City of Burnaby',
    // Quebec — Province
    'recrutement.carrieres.gouv.qc.ca':'Québec Public Service',
    'carrieres.gouv.qc.ca':            'Québec Public Service',
    // Quebec — Cities
    'montreal.ca':                     'City of Montreal',
    // Manitoba — Province
    'jobsearch.gov.mb.ca':             'Manitoba Government Jobs',
    // Manitoba — Cities
    'winnipeg.ca':                     'City of Winnipeg',
    // Saskatchewan — Province + Cities
    'govskpsc.taleo.net':              'Government of Saskatchewan',
    'saskjobs.ca':                     'Saskatchewan Jobs',
    'saskatoon.ca':                    'City of Saskatoon',
    'regina.ca':                       'City of Regina',
    // Nova Scotia — Province + City
    'jobs.novascotia.ca':              'Nova Scotia Government',
    'halifax.ca':                      'Halifax Regional Municipality',
    // New Brunswick
    'ere.gnb.ca':                      'Government of New Brunswick',
    // Newfoundland
    'careers.gov.nl.ca':               'Government of Newfoundland',
    // PEI
    'jobs.princeedwardisland.ca':      'PEI Government',
    // Yukon
    'jobs.yukon.ca':                   'Yukon Government',
    // NWT
    'nwtjobs.ca':                      'NWT Government',
    // Nunavut
    'recruitmentnu.ca':                'Government of Nunavut',
  };

  function detectBoard(url) {
    if (!url) return null;
    const u = url.toLowerCase();
    for (const [k, v] of Object.entries(BOARD_LABELS)) {
      if (u.includes(k)) return v;
    }
    return null;
  }

  // ── City/Province → site: operators (province + city combined when city detected)
  // Format: 'site:X OR site:Y' — keeps each query to max 2-3 operators so Google doesn't choke
  const locLower = (location || '').toLowerCase();
  const PROVINCE_SITE_MAP = [
    // Ontario — city-specific combos first, then province fallback
    { keys: ['toronto'],
      site: 'site:gojobs.gov.on.ca OR site:jobs.toronto.ca' },
    { keys: ['ottawa'],
      site: 'site:gojobs.gov.on.ca OR site:jobs-emplois.ottawa.ca' },
    { keys: ['mississauga'],
      site: 'site:gojobs.gov.on.ca OR site:jobs.mississauga.ca' },
    { keys: ['brampton'],
      site: 'site:gojobs.gov.on.ca OR site:brampton.ca' },
    { keys: ['hamilton'],
      site: 'site:gojobs.gov.on.ca OR site:hamilton.ca' },
    { keys: ['ontario','london, on','kitchener','windsor','barrie','kingston','sudbury'],
      site: 'site:gojobs.gov.on.ca' },
    // Alberta — city-specific combos first
    { keys: ['calgary'],
      site: 'site:jobpostings.alberta.ca OR site:recruiting.calgary.ca' },
    { keys: ['edmonton'],
      site: 'site:jobpostings.alberta.ca OR site:recruitment.edmonton.ca' },
    { keys: ['alberta','red deer','lethbridge','medicine hat','grande prairie'],
      site: 'site:jobpostings.alberta.ca' },
    // BC — city-specific combos first
    { keys: ['vancouver'],
      site: 'site:www2.gov.bc.ca OR site:jobs.vancouver.ca' },
    { keys: ['surrey'],
      site: 'site:www2.gov.bc.ca OR site:surrey.ca' },
    { keys: ['burnaby'],
      site: 'site:www2.gov.bc.ca OR site:burnaby.ca' },
    { keys: ['british columbia','bc','victoria','kelowna','abbotsford','coquitlam','richmond'],
      site: 'site:www2.gov.bc.ca' },
    // Quebec — city-specific combos first
    { keys: ['montreal'],
      site: 'site:recrutement.carrieres.gouv.qc.ca OR site:montreal.ca' },
    { keys: ['quebec','québec','laval','gatineau','longueuil','sherbrooke'],
      site: 'site:recrutement.carrieres.gouv.qc.ca' },
    // Manitoba — city-specific combos first
    { keys: ['winnipeg'],
      site: 'site:jobsearch.gov.mb.ca OR site:winnipeg.ca' },
    { keys: ['manitoba','brandon'],
      site: 'site:jobsearch.gov.mb.ca' },
    // Saskatchewan — city-specific combos first
    { keys: ['saskatoon'],
      site: 'site:govskpsc.taleo.net OR site:saskatoon.ca' },
    { keys: ['regina'],
      site: 'site:govskpsc.taleo.net OR site:regina.ca' },
    { keys: ['saskatchewan','prince albert'],
      site: 'site:govskpsc.taleo.net' },
    // Nova Scotia — city-specific combos first
    { keys: ['halifax'],
      site: 'site:jobs.novascotia.ca OR site:halifax.ca' },
    { keys: ['nova scotia','sydney','truro'],
      site: 'site:jobs.novascotia.ca' },
    { keys: ['new brunswick','fredericton','moncton','saint john','miramichi'],
      site: 'site:ere.gnb.ca' },
    { keys: ['newfoundland','labrador','st. john','corner brook','gander'],
      site: 'site:careers.gov.nl.ca' },
    { keys: ['prince edward island','pei','charlottetown','summerside'],
      site: 'site:jobs.princeedwardisland.ca' },
    { keys: ['yukon','whitehorse','watson lake'],
      site: 'site:jobs.yukon.ca' },
    { keys: ['northwest territories','nwt','yellowknife','hay river'],
      site: 'site:nwtjobs.ca' },
    { keys: ['nunavut','iqaluit','rankin inlet'],
      site: 'site:recruitmentnu.ca' },
  ];

  let provinceSite = null;
  for (const entry of PROVINCE_SITE_MAP) {
    if (entry.keys.some(k => locLower.includes(k))) {
      provinceSite = entry.site;
      break;
    }
  }

  // ── Build queries ────────────────────────────────────────────────────────
  // Federal: GC Jobs (direct public service postings) is the primary federal source
  const locSuffix = location ? ' ' + location.trim() : ' Canada';
  const remoteSuffix = workType === 'remote' ? ' remote' : '';
  // Restrict jobbank to /jobsearch/jobposting/* to avoid news/market-info pages
  const federalQuery    = `${query.trim()} (site:emploisfp-psjobs.cfp-psc.gc.ca OR site:jobbank.gc.ca/jobsearch/jobposting)${locSuffix}${remoteSuffix}`;
  const provincialQuery = provinceSite
    ? `${query.trim()} ${provinceSite}${locSuffix}${remoteSuffix}`
    : null;

  function serperFetch(q) {
    return fetch('https://google.serper.dev/search', {
      method:  'POST',
      headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
      body:    JSON.stringify({ q, num: 10, gl: 'ca', hl: 'en' }),
      signal:  AbortSignal.timeout(12000),
    });
  }

  // Titles that indicate non-job content (news, info pages, guides)
  const NON_JOB_TITLE_RE = /^search\b|^browse\b|^all jobs\b|^job listings\b|^careers home\b|^jobs at\b|search in\.\.\.|search results|\b(labour market (information|news|report|bulletin)|market news|market report|employment insurance|ei benefits|lmi insight|job bank news|news release|program guide|about us|contact us|accessibility|privacy policy|terms of (use|service)|current (openings|opportunities)$|job search portal|job board)\b/i;

  // URL patterns that indicate category/search pages rather than individual postings
  const NON_JOB_URL_RE = /\/(search|browse|careers\/?$|jobs\/?$|all-jobs\/?$|current-opportunities\/?$|job-listings\/?$|jobsearch\/?$|jobsearch\?(?!.*jobid)|en\/jobs\/?$)(\?|#|$)/i;

  function mapResults(organic, offset) {
    return (organic || [])
      .filter(r => r.link && detectBoard(r.link))
      .filter(r => !NON_JOB_TITLE_RE.test(r.title || ''))
      .filter(r => !NON_JOB_URL_RE.test(r.link || ''))
      .map((r, i) => {
        const url   = r.link || '';
        const board = detectBoard(url) || 'Canadian Government';
        const cleanTitle = (r.title || '')
          .replace(/\s*[|\-–]\s*(Job Bank|Government of Canada|GC Jobs|Ontario|Alberta|BC|Quebec|Manitoba|Saskatchewan|Nova Scotia|New Brunswick|Newfoundland|Yukon|Public Service|Canada\.ca|Jobs with the).*$/i, '')
          .replace(/\s*\|\s*[^|]{1,60}$/, '')
          .trim();
        const isRemote = workType === 'remote' ||
          (r.snippet || '').toLowerCase().includes('remote') ||
          (r.title   || '').toLowerCase().includes('remote');
        return {
          id:             'gov-' + (i + offset) + '-' + url.slice(-8),
          title:          cleanTitle || r.title || 'Government Position',
          company:        board,
          companyLogo:    null,
          location:       location || (isRemote ? 'Remote' : 'Canada'),
          isRemote,
          applyUrl:       url,
          applyOptions:   [],
          description:    (r.snippet || '').replace(/\s+/g, ' ').trim(),
          salary:         null,
          employmentType: null,
          posted:         null,
          source:         board,
          via:            board,
          verified:       true,
          gov:            true,
        };
      });
  }

  try {
    // Run federal + provincial in parallel
    const fetches = [serperFetch(federalQuery)];
    if (provincialQuery) fetches.push(serperFetch(provincialQuery));

    const responses = await Promise.all(fetches);
    let allJobs = [];

    for (let i = 0; i < responses.length; i++) {
      if (responses[i].ok) {
        const data = await responses[i].json();
        allJobs = allJobs.concat(mapResults(data.organic || [], allJobs.length));
      }
    }

    // Deduplicate by URL
    const seen = new Set();
    const jobs = allJobs.filter(j => {
      if (seen.has(j.applyUrl)) return false;
      seen.add(j.applyUrl);
      return true;
    });

    console.log(`GovCA → ${jobs.length} listings | federal: "${federalQuery.slice(0,60)}"${provincialQuery ? ` | provincial: "${provincialQuery.slice(0,50)}"` : ''}`);
    res.json({ jobs, source: 'gov-canada' });

  } catch (err) {
    console.error('Gov Canada jobs error:', err.message);
    res.json({ jobs: [], source: 'none', error: err.message });
  }
});

// ══════════════════════════════════════════════════════════════
//  SALARY NEGOTIATION
// ══════════════════════════════════════════════════════════════
app.post('/api/salary-negotiate', requireAuth, async (req, res) => {
  const { jobTitle, location, offeredSalary, currency, yearsExperience, jd } = req.body || {};

  // Input validation
  if (!jobTitle || !location || !offeredSalary || !currency) {
    return res.status(400).json({ error: 'jobTitle, location, offeredSalary, and currency are required.' });
  }

  const serperKey = process.env.SERPER_API_KEY;
  const year = new Date().getFullYear();
  let marketSnippets = [];

  // Step 1: Use Serper to search for market rates (optional — fail gracefully)
  if (serperKey) {
    try {
      const searchQuery = `"${jobTitle}" average salary ${location} ${year}`;
      const sresp = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: searchQuery, num: 5 }),
        signal: AbortSignal.timeout(8000),
      });

      if (sresp.ok) {
        const sdata = await sresp.json();
        marketSnippets = (sdata.organic || []).slice(0, 5).map(r => r.snippet || '').filter(Boolean);
      }
    } catch (err) {
      console.error('Serper search error in salary-negotiate:', err.message);
      // Continue without market data
    }
  }

  // Step 2: Call Claude with all inputs + snippets
  if (!CLAUDE_KEY) {
    return res.status(503).json({ error: 'AI service not configured. Please contact support.' });
  }

  try {
    const marketContext = marketSnippets.length
      ? `Market research data:\n${marketSnippets.join('\n')}`
      : 'No live market data available; use your training knowledge.';

    const userMsg = [
      `Job Title: ${jobTitle}`,
      `Location: ${location}`,
      `Offered Salary: ${offeredSalary} ${currency}`,
      `Years of Experience: ${yearsExperience || '(not specified)'}`,
      `Currency: ${currency}`,
      jd ? `Job Description:\n${jd}` : '(Job description not provided)',
      '',
      marketContext,
      '',
      `Analyze this salary offer and provide a comprehensive negotiation strategy. Return ONLY valid JSON, no markdown, with this exact structure:`,
      `{`,
      `  "marketRate": { "low": NUMBER, "mid": NUMBER, "high": NUMBER, "currency": "${currency}" },`,
      `  "assessment": "Below Market" | "At Market" | "Above Market",`,
      `  "assessmentDetail": "2-3 sentence explanation of the assessment",`,
      `  "counterOffer": NUMBER,`,
      `  "counterOfferRationale": "2-3 sentence justification for this counter-offer",`,
      `  "negotiationScript": {`,
      `    "opening": "Exact opening sentence to start negotiation",`,
      `    "counterStatement": "Exact words to state counter-offer",`,
      `    "valueStatement": "How to articulate unique value based on the JD",`,
      `    "handlePushback": "Response if they say budget is fixed",`,
      `    "acceptance": "Graceful acceptance if they meet halfway"`,
      `  },`,
      `  "additionalLeverage": ["option 1", "option 2", "option 3", "option 4"],`,
      `  "redFlags": []`,
      `}`
    ].join('\n');

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2000,
        system: 'You are an expert salary negotiation coach with 20+ years of HR and career coaching experience. Provide data-driven, strategic negotiation advice.',
        messages: [{ role: 'user', content: userMsg }],
      }),
    });

    if (!claudeRes.ok) {
      const err = await claudeRes.json().catch(() => ({}));
      const msg = (err.error && err.error.message) ? err.error.message : `AI error ${claudeRes.status}`;
      return res.status(502).json({ error: msg });
    }

    const json = await claudeRes.json();
    let text = json.content[0].text.trim();

    // Extract JSON robustly
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) { text = fenced[1].trim(); }
    const s = text.indexOf('{');
    if (s !== -1) text = text.slice(s, text.lastIndexOf('}') + 1);

    const negotiationData = JSON.parse(text);
    res.json(negotiationData);
  } catch (err) {
    console.error('Salary negotiation error:', err);
    res.status(502).json({ error: 'Failed to generate negotiation strategy. Please try again.' });
  }
});

// POST /api/hiring-manager/find-contacts
// Atomically claims the job (first-come-first-served), then
// researches ~5 likely decision-makers via Serper + Claude.
app.post('/api/hiring-manager/find-contacts', requireAuth, aiLimiter, async (req, res) => {
  const { company, role, jd, jobUrl } = req.body || {};
  const user = req.user;

  if (!company || !role) {
    return res.status(400).json({ error: 'Company and role are required.' });
  }

  const isOwner = OWNER_EMAIL && user.email === OWNER_EMAIL;
  const isPro = isOwner || (user.plan === 'pro' && ['active', 'beta'].includes(user.subscription_status));
  if (!isPro) {
    return res.status(402).json({
      error: 'upgrade_required',
      message: 'Email Hiring Manager requires an ApplyStack Pro subscription.',
    });
  }

  if (!CLAUDE_KEY) {
    return res.status(503).json({ error: 'AI service not configured. Please contact support.' });
  }

  const jobKey = computeJobKey({ jobUrl, company, role, jd });

  try {
    // Try to atomically claim the lock for this job.
    const insertResult = await pool.query(
      `INSERT INTO hiring_outreach_locks (job_key, job_url, company, role, locked_by_user_id, status)
       VALUES ($1, $2, $3, $4, $5, 'researching')
       ON CONFLICT (job_key) DO NOTHING
       RETURNING id`,
      [jobKey, jobUrl || null, company, role, user.id]
    );

    let lockRow;
    if (insertResult.rows.length === 0) {
      // Already exists — check who owns it.
      const existing = await pool.query(
        `SELECT locked_by_user_id, status, contacts FROM hiring_outreach_locks WHERE job_key = $1`,
        [jobKey]
      );
      lockRow = existing.rows[0];
      if (!lockRow) {
        return res.status(500).json({ error: 'Could not claim job lock. Please try again.' });
      }
      if (lockRow.locked_by_user_id !== user.id) {
        return res.status(409).json({
          error: 'locked',
          message: "This job has already been claimed by another ApplyStack user — it's first come, first served. Try this on a different role.",
        });
      }
      // Same user — if contacts already researched, return them as-is.
      if (lockRow.contacts) {
        return res.json({ jobKey, contacts: lockRow.contacts, locked: true });
      }
    }

    // Research decision-makers via Serper + Claude.
    const serperKey = process.env.SERPER_API_KEY;
    let researchContext = '';

    if (serperKey) {
      try {
        const searches = [
          `"${company}" "Talent Acquisition" OR "Recruiter" OR "Hiring Manager" LinkedIn`,
          `"${company}" "${role}" hiring manager OR recruiter LinkedIn`,
          `"${company}" HR team OR "People Operations" leadership`,
        ];
        for (const query of searches) {
          const sresp = await fetch('https://google.serper.dev/search', {
            method: 'POST',
            headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ q: query, num: 6 }),
            signal: AbortSignal.timeout(8000),
          });
          if (sresp.ok) {
            const sdata = await sresp.json();
            const snippets = (sdata.organic || []).slice(0, 6).map(r =>
              [r.title, r.snippet, r.link].filter(Boolean).join(' — ')
            );
            researchContext += snippets.join('\n') + '\n';
          }
        }
      } catch (e) {
        console.error('Serper search error in find-contacts:', e.message);
      }
    }

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1500,
        system: 'You are an expert recruiting researcher. Identify likely hiring decision-makers from search snippets and general knowledge. Return ONLY valid JSON, no markdown.',
        messages: [{
          role: 'user',
          content: [
            `Identify up to 5 people who are likely decision-makers, recruiters, or HR/Talent Acquisition contacts for a "${role}" role at "${company}".`,
            researchContext ? `Web research context (may be incomplete or outdated — use judgment):\n${researchContext}` : 'No web research was available — use your general knowledge of how companies of this type typically structure their hiring/recruiting teams, and suggest plausible titles/roles even if you cannot name specific individuals.',
            `For each person, return their likely full name (if found — otherwise null), job title, a short note on why they're relevant/how confident you are, and a source URL if one was found in the research context (otherwise null).`,
            `Do NOT invent an email address — leave that for the user to find.`,
            `Return exactly this JSON structure:`,
            `{`,
            `  "contacts": [`,
            `    { "name": "Full Name or null", "title": "Job title", "note": "Why relevant / confidence", "source": "URL or null" }`,
            `  ]`,
            `}`,
            `Return between 3 and 5 contacts, ordered by likely relevance (most relevant first).`,
          ].join('\n')
        }],
      }),
    });

    let contacts = [];
    if (claudeRes.ok) {
      const json = await claudeRes.json();
      let text = json.content[0].text.trim();
      const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (fenced) text = fenced[1].trim();
      const s = text.indexOf('{');
      if (s !== -1) text = text.slice(s, text.lastIndexOf('}') + 1);
      try {
        const parsed = JSON.parse(text);
        contacts = Array.isArray(parsed.contacts) ? parsed.contacts : [];
      } catch (e) {
        console.error('find-contacts JSON parse error:', e.message);
      }
    } else {
      console.error('Claude find-contacts error:', claudeRes.status);
    }

    // Persist the research results on the lock row.
    await pool.query(
      `UPDATE hiring_outreach_locks SET contacts = $1, status = 'researched' WHERE job_key = $2`,
      [JSON.stringify(contacts), jobKey]
    );

    res.json({ jobKey, contacts, locked: true });
  } catch (err) {
    console.error('find-contacts error:', err);
    res.status(502).json({ error: 'Could not research decision-makers. Please try again.' });
  }
});

// POST /api/hiring-manager/draft-email
// Drafts a personalised outreach email to the selected contact.
app.post('/api/hiring-manager/draft-email', requireAuth, aiLimiter, async (req, res) => {
  const { jobKey, company, role, jd, resumeText, contact, userName } = req.body || {};
  const user = req.user;

  if (!jobKey || !company || !role || !contact || !contact.title) {
    return res.status(400).json({ error: 'jobKey, company, role, and contact are required.' });
  }

  const isOwner = OWNER_EMAIL && user.email === OWNER_EMAIL;
  const isPro = isOwner || (user.plan === 'pro' && ['active', 'beta'].includes(user.subscription_status));
  if (!isPro) {
    return res.status(402).json({
      error: 'upgrade_required',
      message: 'Email Hiring Manager requires an ApplyStack Pro subscription.',
    });
  }

  if (!CLAUDE_KEY) {
    return res.status(503).json({ error: 'AI service not configured. Please contact support.' });
  }

  try {
    // Confirm this user owns the lock for this job.
    const lockResult = await pool.query(
      `SELECT locked_by_user_id FROM hiring_outreach_locks WHERE job_key = $1`,
      [jobKey]
    );
    const lockRow = lockResult.rows[0];
    if (!lockRow || lockRow.locked_by_user_id !== user.id) {
      return res.status(403).json({ error: 'You do not hold the claim on this job.' });
    }

    const jdExcerpt = (jd || '').slice(0, 2000);
    const resumeExcerpt = (resumeText || '').slice(0, 3500);
    const name = (userName || '').trim() || user.email;
    const contactName = (contact.name || '').trim();

    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1200,
        system: 'You are an expert career coach writing a cold outreach email on behalf of a job candidate, in their voice (first person). Return ONLY valid JSON, no markdown.',
        messages: [{
          role: 'user',
          content: [
            `Write a concise, compelling cold outreach email from "${name}" to ${contactName ? contactName + ', ' : ''}${contact.title} at "${company}", regarding the "${role}" role.`,
            `Job description excerpt:\n${jdExcerpt}`,
            `Candidate's resume excerpt:\n${resumeExcerpt}`,
            `The email should:`,
            `- Open with a brief, genuine reason for reaching out to this specific person`,
            `- Make a tight case for fit, referencing 2-3 specific resume strengths that map to the JD's requirements`,
            `- Be warm but professional, 130-200 words for the body`,
            `- End with a clear, low-pressure call to action (e.g. a quick chat or considering the attached application)`,
            `- Sign off with "${name}"`,
            `- NOT use generic filler like "I am writing to express my interest" — be specific and human`,
            `Return exactly this JSON structure:`,
            `{ "subject": "Short, specific subject line", "body": "Full email body as plain text with \\n\\n between paragraphs" }`,
          ].join('\n')
        }],
      }),
    });

    if (!claudeRes.ok) {
      console.error('Claude draft-email error:', claudeRes.status);
      return res.status(502).json({ error: 'Could not draft email. Please try again.' });
    }

    const json = await claudeRes.json();
    let text = json.content[0].text.trim();
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenced) text = fenced[1].trim();
    const s = text.indexOf('{');
    if (s !== -1) text = text.slice(s, text.lastIndexOf('}') + 1);

    const draft = JSON.parse(text);

    await pool.query(
      `UPDATE hiring_outreach_locks SET draft = $1, status = 'drafted' WHERE job_key = $2`,
      [JSON.stringify({ ...draft, contact }), jobKey]
    );

    res.json({ subject: draft.subject, body: draft.body });
  } catch (err) {
    console.error('draft-email error:', err);
    res.status(502).json({ error: 'Could not draft email. Please try again.' });
  }
});

// POST /api/hiring-manager/send
// Sends the user-approved email via Resend, Reply-To the user's email.
app.post('/api/hiring-manager/send', requireAuth, aiLimiter, async (req, res) => {
  const { jobKey, to, subject, body, userName } = req.body || {};
  const user = req.user;

  if (!jobKey || !to || !subject || !body) {
    return res.status(400).json({ error: 'jobKey, to, subject, and body are required.' });
  }

  const isOwner = OWNER_EMAIL && user.email === OWNER_EMAIL;
  const isPro = isOwner || (user.plan === 'pro' && ['active', 'beta'].includes(user.subscription_status));
  if (!isPro) {
    return res.status(402).json({
      error: 'upgrade_required',
      message: 'Email Hiring Manager requires an ApplyStack Pro subscription.',
    });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to).trim())) {
    return res.status(400).json({ error: 'Please enter a valid recipient email address.' });
  }

  const safeSubject = String(subject).replace(/[\r\n]/g, ' ').slice(0, 200);

  try {
    const lockResult = await pool.query(
      `SELECT locked_by_user_id FROM hiring_outreach_locks WHERE job_key = $1`,
      [jobKey]
    );
    const lockRow = lockResult.rows[0];
    if (!lockRow || lockRow.locked_by_user_id !== user.id) {
      return res.status(403).json({ error: 'You do not hold the claim on this job.' });
    }

    // Sanitize the display name (strip header-breaking chars before using it in From:)
    const rawName = (userName || '').trim() || user.email;
    const name = rawName.replace(/[<>"\r\n]/g, '').slice(0, 60) || 'A Candidate';

    const htmlBody = String(body)
      .split(/\n\s*\n/)
      .map(p => `<p style="margin:0 0 14px;">${p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br/>')}</p>`)
      .join('');

    await sendEmail(String(to).trim(), safeSubject, htmlBody, {
      from: `${name} via ApplyStack <hello@applystack.ai>`,
      replyTo: user.email,
    });

    await pool.query(
      `UPDATE hiring_outreach_locks SET status = 'sent', sent_at = NOW() WHERE job_key = $1`,
      [jobKey]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('hiring-manager send error:', err);
    res.status(502).json({ error: 'Could not send email. Please try again.' });
  }
});



// ══════════════════════════════════════════════════════════════
//  PORTFOLIO FETCH
//  Server-side fetches a portfolio website URL, strips HTML to
//  plain text, and returns content suitable for vault sync or
//  direct resume building.  No board-specific strategies needed
//  — portfolio sites are plain HTML pages, not JS SPAs.
// ══════════════════════════════════════════════════════════════
app.post('/api/portfolio/fetch', requireAuth, async (req, res) => {
  const { url } = req.body || {};
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'url is required' });
  }
  const cleanUrl = url.trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    return res.status(400).json({ error: 'Only http/https URLs are supported.' });
  }

  try {
    const r = await timedFetch(cleanUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
    });

    if (!r.ok) {
      return res.status(502).json({ error: `Portfolio page returned ${r.status}. Check the URL and try again.` });
    }

    const html = await r.text();
    let text = htmlToText(html);

    if (text.length < 100) {
      return res.status(422).json({ error: 'This page does not contain enough readable text. It may be fully JavaScript-rendered. Try sharing a plain About or CV page instead.' });
    }

    // Allow up to 30 000 chars — portfolios have more content than JDs
    if (text.length > 30000) text = text.slice(0, 30000) + '\n[…truncated]';
    res.json({ text });

  } catch (err) {
    if (err.name === 'AbortError') {
      return res.status(504).json({ error: 'The portfolio page took too long to load. Try a different URL.' });
    }
    console.error('portfolio/fetch error:', err);
    res.status(502).json({ error: 'Could not fetch the portfolio URL. Check that it is publicly accessible.' });
  }
});

// ══════════════════════════════════════════════════════════════
//  JOB APPLICATION TRACKER
// ══════════════════════════════════════════════════════════════
function dbRowToEntry(row) {
  return {
    id:                   row.id,
    company:              row.company,
    role:                 row.role,
    date:                 row.date || '',
    status:               row.status || 'Applied',
    notes:                row.notes || '',
    statusDate:           row.status_date || null,
    applicationMethod:    row.application_method || '',
    followUpDate:         row.follow_up_date || '',
    salaryRange:          row.salary_range || '',
    jobUrl:               row.job_url || '',
    atsScore:             row.ats_score != null ? row.ats_score : null,
    jd:                   row.jd || '',
    recruiterName:        row.recruiter_name || '',
    recruiterEmail:       row.recruiter_email || '',
    recruiterPhone:       row.recruiter_phone || '',
    recruiterLinkedin:    row.recruiter_linkedin || '',
    resumeFileName:       row.resume_file_name || null,
    resumeFileData:       row.resume_file_data || null,
    coverLetterFileName:  row.cover_letter_file_name || null,
    coverLetterFileData:  row.cover_letter_file_data || null,
    template:             row.template || '',
    templateLabel:        row.template_label || '',
    profile:              row.profile || '',
    profileLabel:         row.profile_label || '',
  };
}

// GET /api/tracker — list all entries for the authenticated user
app.get('/api/tracker', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM job_applications WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json({ entries: result.rows.map(dbRowToEntry) });
  } catch (e) {
    console.error('GET /api/tracker error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/tracker — create a new entry
app.post('/api/tracker', requireAuth, async (req, res) => {
  try {
    const e = req.body || {};
    if (!e.company || !e.role) return res.status(400).json({ error: 'company and role are required' });
    const id = e.id || Date.now().toString();
    const result = await pool.query(
      `INSERT INTO job_applications
         (id, user_id, company, role, date, status, notes, status_date,
          application_method, follow_up_date, salary_range, job_url,
          ats_score, jd, recruiter_name, recruiter_email, recruiter_phone,
          recruiter_linkedin, resume_file_name, resume_file_data,
          cover_letter_file_name, cover_letter_file_data,
          template, template_label, profile, profile_label)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [
        id, req.user.id, e.company, e.role, e.date || null,
        e.status || 'Applied', e.notes || null, e.statusDate || null,
        e.applicationMethod || null, e.followUpDate || null,
        e.salaryRange || null, e.jobUrl || null,
        e.atsScore != null ? e.atsScore : null, e.jd || null,
        e.recruiterName || null, e.recruiterEmail || null,
        e.recruiterPhone || null, e.recruiterLinkedin || null,
        e.resumeFileName || null, e.resumeFileData || null,
        e.coverLetterFileName || null, e.coverLetterFileData || null,
        e.template || null, e.templateLabel || null,
        e.profile || null, e.profileLabel || null,
      ]
    );
    const row = result.rows[0];
    res.json({ entry: row ? dbRowToEntry(row) : { ...dbRowToEntry({ id, user_id: req.user.id, company: e.company, role: e.role }), ...e } });
  } catch (e) {
    console.error('POST /api/tracker error:', e);
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/tracker/:id — update an existing entry
app.put('/api/tracker/:id', requireAuth, async (req, res) => {
  try {
    const e = req.body || {};
    const result = await pool.query(
      `UPDATE job_applications
       SET company=$1, role=$2, date=$3, status=$4, notes=$5, status_date=$6,
           application_method=$7, follow_up_date=$8, salary_range=$9,
           job_url=$10, ats_score=$11, jd=$12,
           recruiter_name=$13, recruiter_email=$14, recruiter_phone=$15,
           recruiter_linkedin=$16, resume_file_name=$17, resume_file_data=$18,
           cover_letter_file_name=$19, cover_letter_file_data=$20,
           template=$21, template_label=$22, profile=$23, profile_label=$24,
           updated_at=NOW()
       WHERE id=$25 AND user_id=$26
       RETURNING *`,
      [
        e.company, e.role, e.date || null,
        e.status || 'Applied', e.notes || null, e.statusDate || null,
        e.applicationMethod || null, e.followUpDate || null,
        e.salaryRange || null, e.jobUrl || null,
        e.atsScore != null ? e.atsScore : null, e.jd || null,
        e.recruiterName || null, e.recruiterEmail || null,
        e.recruiterPhone || null, e.recruiterLinkedin || null,
        e.resumeFileName || null, e.resumeFileData || null,
        e.coverLetterFileName || null, e.coverLetterFileData || null,
        e.template || null, e.templateLabel || null,
        e.profile || null, e.profileLabel || null,
        req.params.id, req.user.id,
      ]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Entry not found' });
    res.json({ entry: dbRowToEntry(result.rows[0]) });
  } catch (e) {
    console.error('PUT /api/tracker error:', e);
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/tracker/:id — remove an entry
app.delete('/api/tracker/:id', requireAuth, async (req, res) => {
  try {
    await pool.query(
      'DELETE FROM job_applications WHERE id=$1 AND user_id=$2',
      [req.params.id, req.user.id]
    );
    res.json({ ok: true });
  } catch (e) {
    console.error('DELETE /api/tracker error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════
//  AUTO-APPLY ORCHESTRATION ENDPOINT
//  Called by autoapply.html to run a full search→score→tailor
//  pipeline server-side. Returns a queue of job objects with
//  ats_score and resume_html pre-built, ready to apply.
// ══════════════════════════════════════════════════════════════

// POST /api/autoapply/run
// Body: { keywords, location, source, maxDays, atsThresh, maxApps }
// Returns: { jobs: [ { ...jobFields, state, atsScore, resumeHtml, reason } ] }
app.post('/api/autoapply/run', requireAuth, aiLimiter, async (req, res) => {
  try {
    const {
      keywords, location,
      source    = 'all',
      maxDays   = 3,
      atsThresh = 65,
      maxApps   = 10,
    } = req.body || {};

    if (!keywords) return res.status(400).json({ error: 'keywords is required' });
    if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI service not configured' });

    const userId = req.user.id;

    // 1. Career vault
    const profileRow = await pool.query('SELECT career_vault FROM users WHERE id = $1', [userId]);
    const vault = profileRow.rows[0]?.career_vault || null;

    // 2. Already-applied dedup set
    const trackerRows = await pool.query(
      'SELECT company, role FROM job_applications WHERE user_id = $1', [userId]
    );
    const appliedSet = new Set(
      trackerRows.rows.map(r => `${r.company.toLowerCase()}|${r.role.toLowerCase()}`)
    );

    // 3. Job search — reuse existing jobs-search endpoint logic
    // Build a minimal search request and call the existing handler inline
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - Math.min(maxDays, 30));

    // Fetch jobs via internal call to /api/jobs-search
    const searchBody = { query: keywords, location, source, maxResults: maxApps * 4 };
    const searchReq = { body: searchBody, user: req.user, headers: req.headers };

    // We call the Government of Canada / job search APIs directly here
    // using a simplified fetch to our own endpoint
    const selfSearch = await fetch(`${APP_URL}/api/jobs-search`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${req.headers.authorization?.slice(7) || ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(searchBody),
    });
    const searchData = selfSearch.ok ? await selfSearch.json() : { jobs: [] };
    const rawJobs = (searchData.jobs || searchData.results || []).slice(0, maxApps * 3);

    const output = [];
    let processedApply = 0;

    for (const rj of rawJobs) {
      if (processedApply >= maxApps) break;

      const dkey = `${(rj.company || '').toLowerCase()}|${(rj.title || '').toLowerCase()}`;

      // Duplicate check
      if (appliedSet.has(dkey)) {
        output.push({ ...rj, state: 'duplicate', reason: 'Already applied', atsScore: null, resumeHtml: null });
        continue;
      }

      // Age check
      if (rj.posted_at) {
        const posted = new Date(rj.posted_at);
        if (posted < cutoffDate) {
          const daysOld = Math.round((Date.now() - posted) / 86400000);
          output.push({ ...rj, state: 'skipped', reason: `Posted ${daysOld} days ago`, atsScore: null, resumeHtml: null });
          continue;
        }
      }

      // ATS score
      let atsScore = null;
      const jdText = rj.description || rj.jd || '';
      const profileText = vault ? JSON.stringify(vault) : '';

      if (jdText && profileText) {
        try {
          const scoreAi = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'claude-haiku-4-5-20251001', max_tokens: 256,
              system: 'ATS scoring engine. Return only JSON: {"score":<0-100>}',
              messages: [{ role: 'user', content: `JD:\n${jdText.slice(0,2000)}\nRESUME:\n${profileText.slice(0,2000)}` }],
            }),
          });
          const sd = await scoreAi.json();
          const raw = sd.content?.[0]?.text || '{}';
          try { atsScore = JSON.parse(raw).score; } catch {}
        } catch {}
      }

      if (atsScore !== null && atsScore < atsThresh) {
        output.push({ ...rj, state: 'skipped', reason: `ATS score ${atsScore} < ${atsThresh}`, atsScore, resumeHtml: null });
        processedApply++;
        continue;
      }

      // Build resume
      let resumeHtml = null;
      if (vault && jdText) {
        try {
          const buildAi = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'claude-haiku-4-5-20251001', max_tokens: 1500,
              system: 'Resume engine. Return a tailored resume as an HTML fragment starting with <div class="resume">. After the HTML output SCORE:<0-100>.',
              messages: [{ role: 'user', content: `VAULT:\n${JSON.stringify(vault).slice(0,3000)}\nJOB (${rj.company}—${rj.title}):\n${jdText.slice(0,2000)}` }],
            }),
          });
          const bd = await buildAi.json();
          const full = bd.content?.[0]?.text || '';
          const sm = full.match(/SCORE:(\d+)/);
          if (sm && !atsScore) atsScore = parseInt(sm[1], 10);
          resumeHtml = full.replace(/\nSCORE:\d+.*$/s, '').trim();
          // Final ATS recheck after build
          if (atsScore !== null && atsScore < atsThresh) {
            output.push({ ...rj, state: 'skipped', reason: `ATS score ${atsScore} < ${atsThresh}`, atsScore, resumeHtml: null });
            processedApply++;
            continue;
          }
        } catch {}
      }

      output.push({ ...rj, state: 'ready', atsScore, resumeHtml });
      processedApply++;
    }

    // Update tailoring count
    const tailored = output.filter(j => j.resumeHtml).length;
    if (tailored > 0) {
      pool.query('UPDATE users SET tailoring_count = tailoring_count + $1 WHERE id = $2', [tailored, userId]).catch(() => {});
    }

    res.json({
      jobs:    output,
      summary: {
        total:    output.length,
        ready:    output.filter(j => j.state === 'ready').length,
        skipped:  output.filter(j => j.state === 'skipped').length,
        duplicate:output.filter(j => j.state === 'duplicate').length,
      },
    });
  } catch (e) {
    console.error('POST /api/autoapply/run error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════
//  MUSE AI CONNECTOR
//  Endpoints called by Meta's Muse agent to perform autonomous
//  job-search, resume-build, and application-logging tasks.
//
//  Auth:  Every Muse request carries  X-Muse-Key: <key>
//         Users generate their key at  GET/POST /api/muse/key
//         (requires normal JWT auth).
// ══════════════════════════════════════════════════════════════

// ── Key management (user-facing, JWT auth) ─────────────────────

// POST /api/muse/key — generate or rotate a Muse API key
app.post('/api/muse/key', requireAuth, async (req, res) => {
  try {
    const newKey = 'muse_' + crypto.randomBytes(24).toString('hex');
    await pool.query(
      `INSERT INTO muse_api_keys (user_id, api_key)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET api_key = $2, created_at = NOW(), last_used = NULL`,
      [req.user.id, newKey]
    );
    res.json({ api_key: newKey });
  } catch (e) {
    console.error('POST /api/muse/key error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/muse/key — view current key (masked) + last_used
app.get('/api/muse/key', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT api_key, created_at, last_used FROM muse_api_keys WHERE user_id = $1',
      [req.user.id]
    );
    if (!r.rows.length) return res.json({ api_key: null });
    const row = r.rows[0];
    // Return full key so the user can copy it once; they can rotate anytime
    res.json({ api_key: row.api_key, created_at: row.created_at, last_used: row.last_used });
  } catch (e) {
    console.error('GET /api/muse/key error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ── Muse connector endpoints (X-Muse-Key auth) ─────────────────

// GET /api/muse/candidate-profile
// Returns the user's Career Vault (master profile) so Muse can
// build a targeted resume without asking the user to paste it again.
app.get('/api/muse/candidate-profile', requireMuseAuth, async (req, res) => {
  try {
    const r = await pool.query('SELECT career_vault, email FROM users WHERE id = $1', [req.user.user_id || req.user.id]);
    const user = r.rows[0];
    if (!user || !user.career_vault) {
      return res.status(404).json({
        error: 'No candidate profile found. Ask the user to complete their Career Vault in ApplyStack first.',
      });
    }
    res.json({ profile: user.career_vault, email: user.email });
  } catch (e) {
    console.error('GET /api/muse/candidate-profile error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/ats-score  (Bearer token auth — used by autoapply.html)
// Same logic as /api/muse/ats-score but authenticated via JWT instead of Muse key.
// Body: { jd: string, resume: string }
app.post('/api/ats-score', requireAuth, async (req, res) => {
  try {
    const { jd, resume } = req.body || {};
    if (!jd || !resume) return res.status(400).json({ error: 'jd and resume are required' });
    if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI service not configured' });

    const systemPrompt = `You are an ATS (Applicant Tracking System) scoring engine.
Given a job description and resume text, return ONLY valid JSON in this exact shape:
{
  "score": <integer 0-100>,
  "matched": [<keywords found in both JD and resume>],
  "missing": [<important JD keywords absent from resume>],
  "verdict": "<one sentence summary>"
}
No markdown, no extra text — raw JSON only.`;

    const userMsg = `JOB DESCRIPTION:\n${jd.slice(0, 4000)}\n\nRESUME:\n${resume.slice(0, 4000)}`;

    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 512,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMsg }],
      }),
    });
    const aiData = await aiRes.json();
    const raw = aiData.content?.[0]?.text || '{}';
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = { score: 0, matched: [], missing: [], verdict: raw }; }
    res.json(parsed);
  } catch (e) {
    console.error('POST /api/ats-score error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/muse/ats-score
// Body: { jd: string, resume_text: string }
// Returns: { score: number, matched: string[], missing: string[], verdict: string }
app.post('/api/muse/ats-score', requireMuseAuth, async (req, res) => {
  try {
    const { jd, resume_text } = req.body || {};
    if (!jd || !resume_text) return res.status(400).json({ error: 'jd and resume_text are required' });
    if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI service not configured' });

    const systemPrompt = `You are an ATS (Applicant Tracking System) scoring engine.
Given a job description and resume text, return ONLY valid JSON in this exact shape:
{
  "score": <integer 0-100>,
  "matched": [<keywords found in both JD and resume>],
  "missing": [<important JD keywords absent from resume>],
  "verdict": "<one sentence summary>"
}
No markdown, no extra text — raw JSON only.`;

    const userMsg = `JOB DESCRIPTION:\n${jd.slice(0, 4000)}\n\nRESUME:\n${resume_text.slice(0, 4000)}`;

    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 512,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMsg }],
      }),
    });
    const aiData = await aiRes.json();
    if (aiData.error) throw new Error(`AI error: ${aiData.error.message || JSON.stringify(aiData.error)}`);
    let raw = aiData.content?.[0]?.text || '{}';
    // Strip markdown code fences (some model versions wrap JSON in ```json ... ```)
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = { score: 0, matched: [], missing: [], verdict: raw }; }
    res.json(parsed);
  } catch (e) {
    console.error('POST /api/muse/ats-score error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/muse/build-resume
// Body: { jd: string, company?: string, role?: string }
// Uses the user's Career Vault to tailor a resume; returns HTML string + ATS score.
app.post('/api/muse/build-resume', requireMuseAuth, async (req, res) => {
  try {
    const { jd, company, role } = req.body || {};
    if (!jd) return res.status(400).json({ error: 'jd (job description) is required' });
    if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI service not configured' });

    // 1. Fetch candidate profile
    const userId = req.user.user_id || req.user.id;
    const r = await pool.query('SELECT career_vault FROM users WHERE id = $1', [userId]);
    const vault = r.rows[0]?.career_vault;
    if (!vault) {
      return res.status(404).json({
        error: 'No Career Vault found. The user must complete their profile in ApplyStack first.',
      });
    }

    // 2. Build resume via Claude
    const systemPrompt = `You are ApplyStack's resume tailoring engine.
Given a candidate's Career Vault and a job description, produce a tailored, ATS-optimised resume in clean HTML.
Rules:
- Use only information from the Career Vault — never invent facts.
- Rewrite bullet points to mirror the JD's language and keywords.
- Keep to one page worth of content (≈ 600–700 words).
- Output ONLY the resume HTML fragment (no <html>/<body> wrapper). Start with <div class="resume">.
- After the HTML, on a new line, output SCORE:<integer 0-100> representing ATS alignment.`;

    const userMsg = `CAREER VAULT:\n${JSON.stringify(vault).slice(0, 5000)}\n\nJOB DESCRIPTION (${company || 'Company'} — ${role || 'Role'}):\n${jd.slice(0, 3000)}`;

    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 2048,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMsg }],
      }),
    });
    const aiData = await aiRes.json();
    if (aiData.error) throw new Error(`AI error: ${aiData.error.message || JSON.stringify(aiData.error)}`);
    const fullText = aiData.content?.[0]?.text || '';

    // Split HTML from SCORE line
    const scoreMatch = fullText.match(/SCORE:(\d+)/);
    const atsScore = scoreMatch ? parseInt(scoreMatch[1], 10) : null;
    const resumeHtml = fullText.replace(/\nSCORE:\d+.*$/s, '').trim();

    // 3. Increment tailoring count
    pool.query('UPDATE users SET tailoring_count = tailoring_count + 1 WHERE id = $1', [userId]).catch(() => {});

    res.json({ resume_html: resumeHtml, ats_score: atsScore, company, role });
  } catch (e) {
    console.error('POST /api/muse/build-resume error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/muse/cover-letter
// Body: { jd: string, company?: string, role?: string, resume_html?: string }
// Uses Career Vault (+ optional resume_html for tone reference) to write a tailored cover letter.
app.post('/api/muse/cover-letter', requireMuseAuth, async (req, res) => {
  try {
    const { jd, company, role, resume_html } = req.body || {};
    if (!jd) return res.status(400).json({ error: 'jd (job description) is required' });
    if (!CLAUDE_KEY) return res.status(503).json({ error: 'AI service not configured' });

    const userId = req.user.user_id || req.user.id;
    const r = await pool.query('SELECT career_vault FROM users WHERE id = $1', [userId]);
    const vault = r.rows[0]?.career_vault;
    if (!vault) {
      return res.status(404).json({
        error: 'No Career Vault found. The user must complete their profile in ApplyStack first.',
      });
    }

    const systemPrompt = `You are ApplyStack's cover letter writer.
Given a candidate's Career Vault and a job description, write a compelling, personalised cover letter.
Rules:
- Use only information from the Career Vault — never invent facts or companies.
- Address it to the hiring team at the specified company.
- Three paragraphs: (1) why this role excites them and their top relevant credential, (2) two specific achievements that match the JD's key requirements, (3) a brief confident close with availability to discuss.
- Tone: professional but warm — not stiff, not overly casual.
- Output ONLY the letter HTML fragment. Start with <div class="cover-letter">. No <html>/<body> wrapper.`;

    const resumeRef = resume_html
      ? `\n\nRESUME REFERENCE (for tone/style):\n${resume_html.replace(/<[^>]+>/g, ' ').slice(0, 1500)}`
      : '';
    const userMsg = `CAREER VAULT:\n${JSON.stringify(vault).slice(0, 4000)}\n\nJOB DESCRIPTION (${company || 'Company'} — ${role || 'Role'}):\n${jd.slice(0, 3000)}${resumeRef}`;

    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': CLAUDE_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMsg }],
      }),
    });
    const aiData = await aiRes.json();
    if (aiData.error) throw new Error(`AI error: ${aiData.error.message || JSON.stringify(aiData.error)}`);
    const coverLetterHtml = aiData.content?.[0]?.text?.trim() || '';

    res.json({ cover_letter_html: coverLetterHtml, company, role });
  } catch (e) {
    console.error('POST /api/muse/cover-letter error:', e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/muse/applied-jobs
// Returns list of jobs already applied to — Muse uses this to avoid duplicates.
// Query params: ?days=<n>  (default 90 — only return jobs applied within last n days)
app.get('/api/muse/applied-jobs', requireMuseAuth, async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days || '90', 10), 365);
    const userId = req.user.user_id || req.user.id;
    const r = await pool.query(
      `SELECT id, company, role, date, status, job_url, ats_score, created_at
         FROM job_applications
        WHERE user_id = $1
          AND created_at >= NOW() - ($2 || ' days')::INTERVAL
        ORDER BY created_at DESC`,
      [userId, days]
    );
    res.json({
      count: r.rows.length,
      jobs: r.rows.map(row => ({
        id:        row.id,
        company:   row.company,
        role:      row.role,
        date:      row.date,
        status:    row.status,
        job_url:   row.job_url,
        ats_score: row.ats_score,
        applied_at: row.created_at,
      })),
    });
  } catch (e) {
    console.error('GET /api/muse/applied-jobs error:', e);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/muse/log-application
// Body: { company, role, job_url?, jd?, ats_score?, resume_html?, date?, notes? }
// Muse calls this after successfully submitting an application.
app.post('/api/muse/log-application', requireMuseAuth, async (req, res) => {
  try {
    const userId = req.user.user_id || req.user.id;
    const e = req.body || {};
    if (!e.company || !e.role) return res.status(400).json({ error: 'company and role are required' });

    const id = 'muse_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const today = new Date().toISOString().slice(0, 10);

    const result = await pool.query(
      `INSERT INTO job_applications
         (id, user_id, company, role, date, status, notes,
          application_method, job_url, ats_score, jd,
          resume_file_name, resume_file_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        id, userId,
        e.company, e.role,
        e.date || today,
        e.status || 'Applied',
        e.notes || 'Applied automatically via Muse AI Agent',
        'Muse AI',
        e.job_url || null,
        e.ats_score != null ? e.ats_score : null,
        e.jd || null,
        e.resume_html ? 'muse-resume.html' : null,
        e.resume_html || null,
      ]
    );

    res.json({ ok: true, entry: dbRowToEntry(result.rows[0]) });
  } catch (e) {
    console.error('POST /api/muse/log-application error:', e);
    res.status(500).json({ error: e.message });
  }
});

// SPA fallback moved to end of file — after all API routes

// ── Helpers ────────────────────────────────────────────────────
function safeUser(u) {
  const isOwner = OWNER_EMAIL && u.email && u.email.toLowerCase() === OWNER_EMAIL;
  return {
    id:                  u.id,
    email:               u.email,
    plan:                u.plan,
    tailoring_count:     u.tailoring_count,
    subscription_status: u.subscription_status,
    is_owner:            isOwner || false,
    referral_code:       u.referral_code || null,
    referral_credits:    u.referral_credits || 0,
  };
}

// ══════════════════════════════════════════════════════════════
//  APPLY AGENT — Autonomous job search, score, build & notify
// ══════════════════════════════════════════════════════════════

// ── Nodemailer (Gmail) setup ──────────────────────────────────
let agentMailer = null;
try {
  const nodemailer = require('nodemailer');
  if (process.env.GMAIL_USER && process.env.GMAIL_PASS) {
    agentMailer = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS },
    });
    console.log('ApplyAgent mailer ready (Gmail)');
  }
} catch(e) { console.warn('nodemailer not installed — agent emails disabled'); }

async function sendAgentEmail(to, subject, html) {
  if (!agentMailer) return false;
  try {
    await agentMailer.sendMail({
      from: `"ApplyAgent 🤖" <${process.env.GMAIL_USER}>`,
      to, subject, html,
    });
    return true;
  } catch(e) { console.error('Agent email error:', e.message); return false; }
}

// ── Agent loop ────────────────────────────────────────────────

// ════════════════════════════════════════════════════════════════
// AGENT MULTI-SOURCE JOB SEARCH HELPERS
// ════════════════════════════════════════════════════════════════

function parseRSS(xml, sourceName) {
  const jobs = [];
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  for (const m of items) {
    const block = m[1];
    const get = (tag) => {
      const r = block.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>|<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return r ? (r[1] || r[2] || '').trim() : '';
    };
    const rawTitle = get('title');
    const link     = get('link') || get('guid');
    const desc     = get('description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 800);
    const pub      = get('pubDate');
    const company  = get('source') || get('author') || '';
    if (!rawTitle || !link) continue;
    // Strip " - Company" suffix common in Indeed/RSS titles
    const title = rawTitle.replace(/\s*[-–|]\s*[^-–|]{3,}$/, '').trim();
    jobs.push({ title, company, applyUrl: link, description: desc, source: sourceName,
      postedDate: pub ? new Date(pub).toISOString() : null, location: null });
  }
  return jobs;
}

async function searchIndeedRSS(title, location) {
  const q = encodeURIComponent(title);
  const l = encodeURIComponent(location || 'Canada');
  const url = `https://ca.indeed.com/rss?q=${q}&l=${l}&sort=date&limit=25`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Indeed RSS HTTP ${r.status}`);
  const xml = await r.text();
  return parseRSS(xml, 'Indeed');
}

async function searchWWR(title) {
  const url = 'https://weworkremotely.com/remote-jobs.rss';
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`WWR RSS HTTP ${r.status}`);
  const xml = await r.text();
  return parseRSS(xml, 'WeWorkRemotely');
}

async function searchRemoteCo(title) {
  const url = 'https://remote.co/remote-jobs/feed/';
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Remote.co RSS HTTP ${r.status}`);
  const xml = await r.text();
  return parseRSS(xml, 'Remote.co');
}

async function searchRemoteOK(title) {
  const tag = encodeURIComponent(title.split(' ')[0].toLowerCase());
  const r = await fetch(`https://remoteok.com/api?tag=${tag}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) throw new Error(`RemoteOK HTTP ${r.status}`);
  const data = await r.json();
  return (Array.isArray(data) ? data : []).filter(j => j.position).map(j => ({
    title: j.position, company: j.company || '',
    location: j.location || 'Remote', applyUrl: j.url || `https://remoteok.com/remote-jobs/${j.id}`,
    description: (j.description || j.tags?.join(', ') || '').replace(/<[^>]+>/g, '').slice(0, 800),
    source: 'RemoteOK', postedDate: j.date ? new Date(j.date * 1000).toISOString() : null,
  }));
}

async function searchArbeitnow(title, location) {
  const q = encodeURIComponent(title);
  const r = await fetch(`https://www.arbeitnow.com/api/job-board-api?search=${q}`, {
    signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) throw new Error(`Arbeitnow HTTP ${r.status}`);
  const data = await r.json();
  return (data.data || []).map(j => ({
    title: j.title, company: j.company_name || '',
    location: j.location || (j.remote ? 'Remote' : ''),
    applyUrl: j.url || '', description: (j.description || '').replace(/<[^>]+>/g, '').slice(0, 800),
    source: 'Arbeitnow', postedDate: j.created_at ? new Date(j.created_at * 1000).toISOString() : null,
  }));
}

async function searchTheMuse(title) {
  const q = encodeURIComponent(title);
  const r = await fetch(`https://www.themuse.com/api/public/jobs?category=${q}&page=0&descending=true`, {
    signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) throw new Error(`TheMuse HTTP ${r.status}`);
  const data = await r.json();
  return (data.results || []).map(j => ({
    title: j.name || '', company: j.company?.name || '',
    location: (j.locations || []).map(l => l.name).join(', '),
    applyUrl: j.refs?.landing_page || '',
    description: (j.contents || '').replace(/<[^>]+>/g, '').slice(0, 800),
    source: 'TheMuse', postedDate: j.publication_date || null,
  }));
}

async function searchRemotive(title) {
  const r = await fetch(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(title)}&limit=25`, {
    signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) throw new Error(`Remotive HTTP ${r.status}`);
  const data = await r.json();
  return (data.jobs || []).map(j => ({
    title: j.title, company: j.company_name || '',
    location: 'Remote', applyUrl: j.url || '',
    description: (j.description || '').replace(/<[^>]+>/g, '').slice(0, 800),
    source: 'Remotive', postedDate: j.publication_date || null,
  }));
}

async function searchJobBank(title, location) {
  const cheerio = require('cheerio');
  const q = encodeURIComponent(title);
  const l = encodeURIComponent(location || '');
  const url = `https://www.jobbank.gc.ca/jobsearch/jobsearch?searchstring=${q}&locationstring=${l}&sort=M`;
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`JobBank HTTP ${r.status}`);
  const html = await r.text();
  const $ = cheerio.load(html);
  const jobs = [];
  $('article.resultJobItem').each((_, el) => {
    const titleEl = $(el).find('span.noctitle, .title a').first();
    const title   = titleEl.text().trim();
    const link    = $(el).find('a[href]').first().attr('href') || '';
    const company = $(el).find('.business').text().trim();
    const loc     = $(el).find('.location').text().trim();
    const desc    = $(el).find('.summary').text().trim().slice(0, 800);
    const pub     = $(el).find('time').attr('datetime') || null;
    if (!title) return;
    jobs.push({
      title, company, location: loc,
      applyUrl: link.startsWith('http') ? link : `https://www.jobbank.gc.ca${link}`,
      description: desc, source: 'JobBank',
      postedDate: pub ? new Date(pub).toISOString() : null,
    });
  });
  return jobs;
}

async function searchEluta(title, location) {
  const cheerio = require('cheerio');
  const q = encodeURIComponent(title);
  const l = encodeURIComponent((location || '').split(',')[0].trim());
  const url = `https://www.eluta.ca/search?q=${q}&l=${l}`;
  const r = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(12000)
  });
  if (!r.ok) throw new Error(`Eluta HTTP ${r.status}`);
  const html = await r.text();
  const $ = cheerio.load(html);
  const jobs = [];
  $('.result, .job-result, article.job').each((_, el) => {
    const link    = $(el).find('a[href]').first();
    const jobTitle = link.text().trim() || $(el).find('h2, h3, .job-title').first().text().trim();
    const href    = link.attr('href') || '';
    const company = $(el).find('.company, .employer').text().trim();
    const loc     = $(el).find('.location, .city').text().trim();
    const desc    = $(el).find('.summary, .description, p').first().text().trim().slice(0, 800);
    if (!jobTitle) return;
    jobs.push({
      title: jobTitle, company, location: loc || location || 'Canada',
      applyUrl: href.startsWith('http') ? href : `https://www.eluta.ca${href}`,
      description: desc, source: 'Eluta', postedDate: null,
    });
  });
  return jobs;
}

async function searchAllJobSources(title, location, serperKey) {
  console.log(`[Agent] Searching ${title} in ${location} across all sources…`);
  const searches = [
    searchIndeedRSS(title, location).catch(e => { console.error('[Agent] Indeed RSS:', e.message); return []; }),
    searchWWR(title).catch(e => { console.error('[Agent] WWR:', e.message); return []; }),
    searchRemoteCo(title).catch(e => { console.error('[Agent] Remote.co:', e.message); return []; }),
    searchRemoteOK(title).catch(e => { console.error('[Agent] RemoteOK:', e.message); return []; }),
    searchArbeitnow(title, location).catch(e => { console.error('[Agent] Arbeitnow:', e.message); return []; }),
    searchTheMuse(title).catch(e => { console.error('[Agent] TheMuse:', e.message); return []; }),
    searchRemotive(title).catch(e => { console.error('[Agent] Remotive:', e.message); return []; }),
    searchJobBank(title, location).catch(e => { console.error('[Agent] JobBank:', e.message); return []; }),
    searchEluta(title, location).catch(e => { console.error('[Agent] Eluta:', e.message); return []; }),
  ];

  if (serperKey) {
    searches.push(
      fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: `${title} jobs ${location || 'Canada'}`, num: 20, gl: 'ca', hl: 'en' }),
        signal: AbortSignal.timeout(10000),
      }).then(async r => {
        if (!r.ok) return [];
        const d = await r.json();
        return (d.organic || []).map(j => ({
          title: j.title.replace(/\s*[-|].*$/, '').trim(),
          company: j.site || '',
          location: location || 'Canada',
          applyUrl: j.link || '',
          description: (j.snippet || '').slice(0, 800),
          source: 'Serper',
          postedDate: null,
        }));
      }).catch(e => { console.error('[Agent] Serper:', e.message); return []; })
    );
  }

  const results = await Promise.all(searches);
  const all = results.flat();
  console.log(`[Agent] Raw results: ${all.length} jobs across ${results.filter(r => r.length > 0).length} sources`);
  return all;
}

function computeLocalScore(job, queryKeywords, vaultSkills, locationPref) {
  // Title match: 0-40
  const titleLow = (job.title || '').toLowerCase();
  const titleHits = queryKeywords.filter(k => titleLow.includes(k)).length;
  const titleScore = queryKeywords.length > 0 ? (titleHits / queryKeywords.length) * 40 : 20;

  // Skill keyword density in description: 0-30
  const descLow = (job.description || '').toLowerCase();
  const skillHits = vaultSkills.filter(s => s.length > 3 && descLow.includes(s.toLowerCase())).length;
  const descScore = vaultSkills.length > 0 ? Math.min((skillHits / Math.min(vaultSkills.length, 20)) * 30, 30) : 10;

  // Location match: 0 or 20
  const locLow = (job.location || '').toLowerCase();
  const prefLow = (locationPref || '').toLowerCase().split(',')[0].trim();
  const locScore = !locationPref || locLow.includes('remote') || locLow.includes(prefLow) || prefLow.includes(locLow) ? 20 : 5;

  // Recency: 0-10
  let recency = 5;
  if (job.postedDate) {
    const days = (Date.now() - new Date(job.postedDate).getTime()) / 86400000;
    recency = days <= 1 ? 10 : days <= 3 ? 8 : days <= 7 ? 6 : days <= 14 ? 3 : 1;
  }

  return Math.round(titleScore + descScore + locScore + recency);
}

async function runAgentForUser(userId) {
  try {
    // Allow manual run even if not active, but require job_title
    const cfgRow = await pool.query(`SELECT * FROM agent_configs WHERE user_id=$1`, [userId]);
    if (!cfgRow.rows.length) return { skipped: true, reason: 'No configuration saved yet. Please fill in your job title and save first.' };
    const cfg = cfgRow.rows[0];
    if (!cfg.job_title || !cfg.job_title.trim()) return { skipped: true, reason: 'Please enter a job title before running the agent.' };
    const userRow = await pool.query(`SELECT * FROM users WHERE id=$1`, [userId]);
    if (!userRow.rows.length) return { skipped: true, reason: 'user not found' };
    const user = userRow.rows[0];
    const vault = user.career_vault;
    if (!vault) return { skipped: true, reason: 'No Career Vault found. Go to Resume Builder → Career Vault tab and fill in your profile first.' };

    const queuedRows = await pool.query(
      `SELECT job_url, company, role FROM agent_queue WHERE user_id=$1 AND found_at > NOW() - INTERVAL '30 days'`, [userId]);
    const appliedRows = await pool.query(
      `SELECT job_url, company, role FROM job_applications WHERE user_id=$1`, [userId]);
    const seenKeys = new Set([
      ...queuedRows.rows.map(r => `${(r.company||'').toLowerCase()}|${(r.role||'').toLowerCase()}`),
      ...appliedRows.rows.map(r => `${(r.company||'').toLowerCase()}|${(r.role||'').toLowerCase()}`),
    ]);

    // ── Multi-source job search + composite ranking ──────────────
    const serperKey  = process.env.SERPER_API_KEY;
    const stopWords  = new Set(['in','at','the','and','or','of','for','a','an','to','with','on','by','as','is','are']);
    const queryKeywords = cfg.job_title.toLowerCase().split(/\s+/).filter(w => w.length > 2 && !stopWords.has(w));
    const rawVaultSkills = vault?.skills;
    const skillsArr = Array.isArray(rawVaultSkills)
      ? rawVaultSkills
      : typeof rawVaultSkills === 'string'
        ? rawVaultSkills.split(',').map(s => s.trim()).filter(Boolean)
        : [];
    const vaultSkills = [
      ...skillsArr,
      ...(vault?.experience || []).flatMap(e => (e.highlights || [])),
    ].map(s => s.toLowerCase()).filter((s, i, a) => s.length > 3 && a.indexOf(s) === i).slice(0, 50);

    // Search all sources in parallel
    let allRaw = await searchAllJobSources(cfg.job_title, cfg.location || '', serperKey);

    // Dedup by URL + company|title key (merge with already-seen)
    const seenUrls = new Set();
    allRaw = allRaw.filter(j => {
      const urlKey   = (j.applyUrl || '').split('?')[0].toLowerCase();
      const titleKey = `${(j.company||'').toLowerCase()}|${(j.title||'').toLowerCase()}`;
      if (seenUrls.has(urlKey) || seenKeys.has(titleKey)) return false;
      seenUrls.add(urlKey);
      return true;
    });

    // Title relevance filter — must contain at least one query keyword
    if (queryKeywords.length > 0) {
      allRaw = allRaw.filter(j => queryKeywords.some(k => (j.title||'').toLowerCase().includes(k)));
    }

    // Search-page filter — remove aggregation/listing pages masquerading as jobs
    // e.g. "81 business analyst jobs in Calgary" / "77 Openings This Week" / "Job Description and Salary"
    const SEARCH_PAGE_RE = /^\d+\s|jobs in |openings (this|in)|job description|job listings?|salary in |\d+ openings|updated for \d{4}/i;
    const SEARCH_SUFFIX_RE = /\bjobs in\b/i;
    allRaw = allRaw.filter(j => {
      const t = (j.title || '').trim();
      if (SEARCH_PAGE_RE.test(t)) return false;         // starts with number OR contains red-flag phrase
      if (SEARCH_SUFFIX_RE.test(t) && t.length > 40) return false; // long "X jobs in City" title
      return true;
    });

    console.log(`[Agent] ${allRaw.length} real job postings after search-page filter`);

    if (allRaw.length === 0) {
      await pool.query(`UPDATE agent_configs SET last_run_at=NOW() WHERE user_id=$1`, [userId]);
      return { found: 0, queued: 0 };
    }

    // Local scoring (cheap, no API) on ALL results
    const localScored = allRaw.map(j => {
      const titleLow  = (j.title || '').toLowerCase();
      const descLow   = (j.description || '').toLowerCase();
      const locLow    = (j.location || '').toLowerCase();
      const prefLow   = (cfg.location || '').toLowerCase().split(',')[0].trim();

      const titleHits = queryKeywords.filter(k => titleLow.includes(k)).length;
      const titleScore = queryKeywords.length > 0 ? (titleHits / queryKeywords.length) * 40 : 20;

      const skillHits  = vaultSkills.filter(s => descLow.includes(s)).length;
      const descScore  = vaultSkills.length > 0 ? Math.min((skillHits / Math.min(vaultSkills.length, 20)) * 30, 30) : 10;

      const locScore   = !prefLow || locLow.includes('remote') || locLow.includes(prefLow) || prefLow.includes(locLow) ? 20 : 5;

      let recency = 5;
      if (j.postedDate) {
        const days = (Date.now() - new Date(j.postedDate).getTime()) / 86400000;
        recency = days <= 1 ? 10 : days <= 3 ? 8 : days <= 7 ? 6 : days <= 14 ? 3 : 1;
      }
      return { ...j, localScore: Math.round(titleScore + descScore + locScore + recency) };
    }).sort((a, b) => b.localScore - a.localScore);

    // Top 20 go to Claude ATS scoring; rest stored with localScore as ats_score
    const candidates = localScored.slice(0, 20);


    const queued = [];
    const resumeText = JSON.stringify(vault);

    // Build resume HTML from vault data (real name/contact/experience) + AI-tailored summary
    async function buildAgentResumeHtml(job, jd) {
      const p = vault?.personal || {};
      const name = p.name || '';
      const email = p.email || '';
      const phone = p.phone || '';
      const location = p.location || p.city || '';
      const linkedin = p.linkedin || '';
      const titleLine = p.title || job.title || '';
      const rawSkills = vault?.skills;
      const skillsArr = Array.isArray(rawSkills)
        ? rawSkills : typeof rawSkills === 'string'
        ? rawSkills.split(',').map(s => s.trim()).filter(Boolean) : [];
      const experience = vault?.experience || [];
      const education = vault?.education || [];

      // AI: tailored professional summary only (fast, focused)
      let summary = p.summary || p.about || '';
      if (CLAUDE_KEY && jd) {
        try {
          const sumRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 200,
              system: 'Write a 2-3 sentence professional summary for this candidate tailored to the job. Use ONLY facts from the profile — never invent details. Plain text only, no HTML.',
              messages: [{ role: 'user', content: `CANDIDATE: ${name}, ${titleLine}. Skills: ${skillsArr.slice(0,10).join(', ')}. Experience: ${experience.slice(0,2).map(e=>`${e.role||e.title} at ${e.company}`).join('; ')}.\n\nJOB: ${job.company} — ${job.title}\nJD EXCERPT: ${jd.slice(0,800)}` }] }),
            signal: AbortSignal.timeout(12000),
          });
          if (sumRes.ok) { const sd = await sumRes.json(); summary = sd.content?.[0]?.text || summary; }
        } catch {}
      }

      const contactLine = [email, phone, location, linkedin].filter(Boolean).join(' &nbsp;|&nbsp; ');
      const expHtml = experience.map(exp => {
        const bullets = (exp.highlights || exp.bullets || []).map(h => `<li style="margin:2px 0">${h}</li>`).join('');
        return `<div style="margin-bottom:10px">
          <div style="display:flex;justify-content:space-between;align-items:baseline">
            <strong>${exp.role || exp.title || ''}</strong>
            <span style="font-size:9pt;color:#555">${exp.startDate||''} – ${exp.endDate||'Present'}</span>
          </div>
          <div style="font-style:italic;color:#333;font-size:9.5pt">${exp.company||''}</div>
          ${bullets ? `<ul style="margin:4px 0 0 16px;padding:0;font-size:9.5pt">${bullets}</ul>` : ''}
        </div>`;
      }).join('');
      const eduHtml = education.map(edu => `
        <div style="margin-bottom:6px;display:flex;justify-content:space-between;align-items:baseline">
          <div><strong>${edu.degree||''}</strong>${edu.field||edu.major ? ' · '+(edu.field||edu.major) : ''}<br><span style="color:#333;font-size:9.5pt">${edu.school||edu.institution||''}</span></div>
          <span style="font-size:9pt;color:#555">${edu.year||edu.endDate||''}</span>
        </div>`).join('');

      const sec = (title, body) => body ? `<div style="margin-bottom:14px">
        <div style="font-size:11pt;font-weight:700;text-transform:uppercase;letter-spacing:.8px;border-bottom:1.5px solid #000;padding-bottom:2px;margin-bottom:7px">${title}</div>
        ${body}</div>` : '';

      return `<div style="font-family:Calibri,Georgia,serif;max-width:760px;margin:0 auto;padding:28px 36px;color:#1a1a1a;font-size:10.5pt;line-height:1.45">
        <div style="text-align:center;margin-bottom:16px;padding-bottom:12px;border-bottom:2px solid #000">
          <div style="font-size:17pt;font-weight:700;letter-spacing:1px;text-transform:uppercase">${name}</div>
          ${titleLine ? `<div style="font-size:10pt;color:#444;margin-top:3px">${titleLine}</div>` : ''}
          ${contactLine ? `<div style="font-size:9pt;color:#555;margin-top:4px">${contactLine}</div>` : ''}
        </div>
        ${sec('Professional Summary', summary ? `<p style="margin:0">${summary}</p>` : '')}
        ${sec('Professional Experience', expHtml)}
        ${sec('Skills', skillsArr.length ? `<div style="font-size:9.5pt">${skillsArr.join(' &nbsp;·&nbsp; ')}</div>` : '')}
        ${sec('Education', eduHtml)}
      </div>`;
    }

    for (const job of candidates) {
      let atsScore = null, resumeHtml = null, coverHtml = null;
      if (CLAUDE_KEY && job.description) {
        try {
          const scoreRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 256,
              system: 'Return ONLY valid JSON: {"score":<0-100>}',
              messages: [{ role: 'user', content: `JD:\n${job.description.slice(0,2000)}\n\nRESUME:\n${resumeText.slice(0,2000)}` }] }),
            signal: AbortSignal.timeout(15000),
          });
          if (scoreRes.ok) { const sd = await scoreRes.json(); try { atsScore = JSON.parse(sd.content?.[0]?.text||'{}').score??null; } catch {} }
        } catch {}
        if (atsScore !== null && atsScore < cfg.min_ats) continue;

        // Build resume from real vault data + AI summary
        try { resumeHtml = await buildAgentResumeHtml(job, job.description); } catch(e) { console.error('buildAgentResumeHtml error:', e.message); }

        // Cover letter — use real name and job details
        try {
          const p = vault?.personal || {};
          const clRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 800,
              system: 'Write a concise tailored cover letter (3 paragraphs). Use ONLY facts from the candidate profile — never invent details. Address it to the hiring team at the company. Output clean HTML paragraphs only (no <html>/<body>, just <p> tags).',
              messages: [{ role: 'user', content: `CANDIDATE NAME: ${p.name||'[Name]'}. PROFILE SUMMARY: ${p.summary||p.about||''}. SKILLS: ${(Array.isArray(vault?.skills)?vault.skills:String(vault?.skills||'')).slice(0,200)}. RECENT ROLE: ${(vault?.experience||[])[0]?.role||''} at ${(vault?.experience||[])[0]?.company||''}.\n\nJOB: ${job.title} at ${job.company}\nJD: ${(job.description||'').slice(0,1200)}` }] }),
            signal: AbortSignal.timeout(20000),
          });
          if (clRes.ok) { const cld = await clRes.json(); coverHtml = cld.content?.[0]?.text||null; }
        } catch {}
      }
      const qId = crypto.randomUUID();
      const jobStatus = (cfg.auto_approve && atsScore >= (cfg.min_ats || 65)) ? 'approved' : 'pending';
      await pool.query(
        `INSERT INTO agent_queue (id,user_id,company,role,job_url,location,jd,ats_score,resume_html,cover_letter_html,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [qId,userId,job.company||'Unknown',job.title,job.applyUrl||null,job.location||null,job.description||null,atsScore,resumeHtml,coverHtml,jobStatus]
      );
      queued.push({ id:qId, company:job.company, role:job.title, atsScore, applyUrl:job.applyUrl });
      seenKeys.add(`${(job.company||'').toLowerCase()}|${(job.title||'').toLowerCase()}`);
    }

    await pool.query(`UPDATE agent_configs SET last_run_at=NOW() WHERE user_id=$1`, [userId]);

    if (queued.length > 0) {
      const notifyEmail = cfg.notify_email || user.email;
      const jobRows = queued.map(j => `<tr><td style="padding:10px;border-bottom:1px solid #e2e8f0;"><strong>${j.role}</strong><br><span style="color:#64748b;">${j.company}</span></td><td style="padding:10px;text-align:center;border-bottom:1px solid #e2e8f0;"><span style="background:${j.atsScore>=75?'#dcfce7':'#fffbeb'};color:${j.atsScore>=75?'#166534':'#854d0e'};padding:3px 10px;border-radius:50px;font-size:13px;font-weight:700;">${j.atsScore!=null?j.atsScore+'%':'—'}</span></td><td style="padding:10px;text-align:center;border-bottom:1px solid #e2e8f0;"><a href="${process.env.APP_URL||'https://tailorcv-onb9.onrender.com'}/agent.html?tab=pending" style="background:#4f6ef7;color:#fff;padding:6px 14px;border-radius:6px;text-decoration:none;font-size:13px;font-weight:700;">Review</a></td></tr>`).join('');
      const emailHtml = `<div style="font-family:Inter,sans-serif;max-width:600px;margin:0 auto;"><div style="background:linear-gradient(135deg,#1e3a5f,#4f6ef7);padding:24px;border-radius:12px;margin-bottom:24px;"><h1 style="color:#fff;margin:0;">🤖 ApplyAgent Daily Digest</h1><p style="color:rgba(255,255,255,0.8);margin:8px 0 0;">Found <strong>${queued.length} new ${cfg.job_title} job${queued.length>1?'s':''}</strong></p></div><table style="width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;"><thead><tr style="background:#f1f5f9;"><th style="padding:10px;text-align:left;font-size:12px;color:#64748b;">Job</th><th style="padding:10px;text-align:center;font-size:12px;color:#64748b;">ATS</th><th style="padding:10px;text-align:center;font-size:12px;color:#64748b;">Action</th></tr></thead><tbody>${jobRows}</tbody></table><div style="text-align:center;margin-top:20px;"><a href="${process.env.APP_URL||'https://tailorcv-onb9.onrender.com'}/agent.html?tab=pending" style="background:linear-gradient(135deg,#4f6ef7,#7c3aed);color:#fff;padding:14px 32px;border-radius:50px;text-decoration:none;font-weight:700;">Open ApplyAgent →</a></div></div>`;
      await sendAgentEmail(notifyEmail, `🤖 ApplyAgent found ${queued.length} ${cfg.job_title} job${queued.length>1?'s':''}`, emailHtml);
    }
    return { found: allRaw.length, queued: queued.length };
  } catch(e) { console.error('runAgentForUser error:', e); return { error: e.message }; }
}

// ── Agent chat ──────────────────────────────────────────────────────
app.post('/api/agent/chat', requireAuth, async (req, res) => {
  const userId = req.user.id;
  const { message, history = [], pageContext = {} } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message required' });

  try {
    const [cfgR, userR, qR] = await Promise.all([
      pool.query('SELECT * FROM agent_configs WHERE user_id=$1', [userId]),
      pool.query('SELECT career_vault FROM users WHERE id=$1', [userId]),
      pool.query('SELECT status, COUNT(*) as n FROM agent_queue WHERE user_id=$1 GROUP BY status', [userId]),
    ]);
    const cfg = cfgR.rows[0] || {};
    const vault = userR.rows[0]?.career_vault || {};
    const qStats = {};
    qR.rows.forEach(r => qStats[r.status] = parseInt(r.n));

    const rawSkills = vault?.skills;
    const skillsStr = Array.isArray(rawSkills)
      ? rawSkills.slice(0,15).join(', ')
      : (typeof rawSkills === 'string' ? rawSkills.slice(0,200) : '');
    const profileSummary = vault
      ? `Name: ${vault.personal?.name||'Unknown'}, Title: ${vault.personal?.title||''}, Skills: ${skillsStr||'not set'}`
      : 'No profile set';

    // Build job list from client-sent page context
    const visibleJobs = (pageContext.jobs || []).slice(0, 25);
    const jobListStr = visibleJobs.length > 0
      ? `JOBS VISIBLE (${pageContext.currentTab||'pending'} tab):\n${visibleJobs.map((j,i)=>`${i+1}. [ID:${j.id}] ${j.role} @ ${j.company} | ATS:${j.ats_score!=null?j.ats_score+'%':'?'} | ${j.location||'Remote'} | status:${j.status}`).join('\n')}`
      : `No jobs currently visible in the ${pageContext.currentTab||'pending'} tab.`;

    const systemPrompt = `You are ApplyAgent, an intelligent job search co-pilot inside ApplyStack.
You help users find jobs, review their queue, understand ATS scores, and navigate their job search.

USER CONFIG: Job title: ${cfg.job_title||'not set'} | Location: ${cfg.location||'not set'} | Min ATS: ${cfg.min_ats||65} | Agent active: ${cfg.active?'YES':'NO'}
QUEUE TOTALS: Pending: ${qStats.pending||0} | Approved: ${qStats.approved||0} | Applied: ${qStats.applied||0} | Rejected: ${qStats.rejected||0}
CURRENT TAB: ${pageContext.currentTab||'pending'}
${jobListStr}
PROFILE: ${profileSummary}

You can control the page. When an action would help the user, append ONE action tag AFTER your reply text using this exact format:
<action>{"type":"TYPE",...}</action>

Available page actions (use the job ID from the list above when targeting a specific job):
- {"type":"run_agent"} — search for new jobs now
- {"type":"switch_tab","tab":"pending"} — switch queue tab (pending|approved|applied|rejected)
- {"type":"filter_jobs","query":"keyword"} — filter visible jobs to ones matching the keyword
- {"type":"approve_job","id":"JOB_ID"} — approve a specific job by its ID
- {"type":"reject_job","id":"JOB_ID"} — skip/reject a specific job by its ID
- {"type":"approve_all_above","min_score":75} — approve ALL pending jobs with ATS score >= value
- {"type":"open_config"} — scroll to agent config form
- {"type":"refresh"} — reload the queue

Rules:
- Be concise and direct. Under 150 words unless detail is requested.
- When the user says "approve all above X%" or similar, use approve_all_above with that number.
- When filtering, use the keyword the user mentions (company name, job title, skill, etc).
- Only include an action tag when it genuinely helps — don't add one for every message.
- If a user asks what jobs are pending, describe them from the job list above; don't just say "check the tab".`;

    const msgs = [...history.slice(-8), { role: 'user', content: message }];
    const aiResp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': CLAUDE_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 600, system: systemPrompt, messages: msgs }),
      signal: AbortSignal.timeout(20000),
    });
    if (!aiResp.ok) return res.status(500).json({ error: 'AI unavailable' });
    const aiData = await aiResp.json();
    let reply = aiData.content?.[0]?.text || "I had trouble with that. Try again?";
    let action = null;

    // Parse <action>{...}</action> tag
    const aMatch = reply.match(/<action>([\s\S]*?)<\/action>/);
    if (aMatch) {
      try { action = JSON.parse(aMatch[1].trim()); } catch(_) {}
      reply = reply.replace(aMatch[0], '').trim();
    }

    res.json({ reply, action });
  } catch(e) {
    console.error('Agent chat error:', e.message, e.stack);
    res.status(500).json({ error: 'Chat failed: ' + e.message });
  }
});

setInterval(async () => {
  try {
    const rows = await pool.query(`SELECT user_id FROM agent_configs WHERE active=true AND (last_run_at IS NULL OR last_run_at < NOW() - INTERVAL '23 hours')`);
    for (const row of rows.rows) {
      console.log(`Agent: running for user ${row.user_id}`);
      const result = await runAgentForUser(row.user_id);
      console.log(`Agent: user ${row.user_id} →`, result);
    }
  } catch(e) { console.error('Agent scheduler error:', e.message); }
}, 60 * 60 * 1000);

app.get('/api/agent/config', requireAuth, async (req, res) => {
  const r = await pool.query(`SELECT * FROM agent_configs WHERE user_id=$1`, [req.user.id]);
  res.json(r.rows[0] || null);
});

app.post('/api/agent/config', requireAuth, async (req, res) => {
  const { job_title, location, min_ats, max_days, schedule, active, auto_approve, notify_email } = req.body || {};
  await pool.query(`INSERT INTO agent_configs (user_id,job_title,location,min_ats,max_days,schedule,active,auto_approve,notify_email,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) ON CONFLICT (user_id) DO UPDATE SET job_title=$2,location=$3,min_ats=$4,max_days=$5,schedule=$6,active=$7,auto_approve=$8,notify_email=$9,updated_at=NOW()`,
    [req.user.id, job_title||'', location||null, min_ats||65, max_days||7, schedule||'daily', active||false, auto_approve||false, notify_email||null]);
  const r = await pool.query(`SELECT * FROM agent_configs WHERE user_id=$1`, [req.user.id]);
  res.json(r.rows[0]);
});

app.get('/api/agent/queue', requireAuth, async (req, res) => {
  try {
    const status = req.query.status || 'pending';
    if (req.query.count === '1') {
      const r = await pool.query(`SELECT COUNT(*)::int AS count FROM agent_queue WHERE user_id=$1 AND status=$2`, [req.user.id, status]);
      return res.json({ count: r.rows[0].count });
    }
    const r = await pool.query(`SELECT id,company,role,job_url,location,ats_score,status,pin_question,found_at,applied_at,resume_html,cover_letter_html FROM agent_queue WHERE user_id=$1 AND status=$2 ORDER BY found_at DESC LIMIT 50`, [req.user.id, status]);
    res.json({ items: r.rows });
  } catch(e) {
    console.error('GET /api/agent/queue error:', e.message);
    res.status(500).json({ error: e.message, items: [] });
  }
});

app.post('/api/agent/queue/add', requireAuth, async (req, res) => {
  try {
    const { role, company, location, job_url, jd } = req.body || {};
    if (!role || !company) return res.status(400).json({ error: 'role and company are required' });
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO agent_queue (id, user_id, role, company, location, job_url, jd, status, found_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', NOW())`,
      [id, req.user.id, role, company, location || null, job_url || null, jd || null]
    );
    res.json({ ok: true, id });
  } catch (e) {
    console.error('POST /api/agent/queue/add error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/agent/approve/:id', requireAuth, async (req, res) => {
  const r = await pool.query(`UPDATE agent_queue SET status='approved',reviewed_at=NOW() WHERE id=$1 AND user_id=$2 RETURNING *`, [req.params.id, req.user.id]);
  if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

app.post('/api/agent/apply/:id', requireAuth, async (req, res) => {
  const r = await pool.query(`UPDATE agent_queue SET status='applied',applied_at=NOW(),reviewed_at=NOW() WHERE id=$1 AND user_id=$2 RETURNING *`, [req.params.id, req.user.id]);
  if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
  const job = r.rows[0];
  const appId = crypto.randomUUID();
  await pool.query(`INSERT INTO job_applications (id,user_id,company,role,date,status,application_method,job_url,ats_score,jd,resume_file_name,resume_file_data,cover_letter_file_name,cover_letter_file_data) VALUES ($1,$2,$3,$4,$5,'Applied','ApplyAgent',$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
    [appId,req.user.id,job.company,job.role,new Date().toISOString().slice(0,10),job.job_url||null,job.ats_score||null,job.jd||null,job.resume_html?'agent-resume.html':null,job.resume_html||null,job.cover_letter_html?'agent-cover-letter.html':null,job.cover_letter_html||null]).catch(()=>{});
  res.json({ ok: true });
});

app.post('/api/agent/reject/:id', requireAuth, async (req, res) => {
  await pool.query(`UPDATE agent_queue SET status='rejected',reviewed_at=NOW(),notes=$3 WHERE id=$1 AND user_id=$2`, [req.params.id, req.user.id, req.body?.notes||null]);
  res.json({ ok: true });
});

app.post('/api/agent/run', requireAuth, async (req, res) => {
  res.json(await runAgentForUser(req.user.id));
});

// ── SPA fallback (must be last — after all API routes) ─────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => console.log(`ApplyStack running on port ${PORT}`));
