import { DurableObject } from "cloudflare:workers";
import {
  SESSION_COOKIE_NAME,
  buildClearSessionCookie,
  buildSessionCookie,
  generateId,
  generateToken,
  hashPassword,
  parseCookie,
  sha256Hex,
  timingSafeEqual,
  verifyPassword,
} from "./worker-crypto.js";
import { generateVapidKeyPair, isAllowedPushEndpoint, sendWebPush } from "./worker-push.js";
import { handleSeoRoute } from "./worker-seo.js";

const DEFAULT_FREE_QUOTA_BYTES = 3 * 1024 * 1024 * 1024; // 3 GB / month
const MAX_DEVICES_PER_USER = 15;
const MAX_WS_MESSAGE_BYTES = 32 * 1024; // 32 KB signaling cap
const LOFTLINK_BUILD = "20261209-154600";

function json(data, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

function getCurrentMonthKey() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function getNextMonthResetIso() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0));
  return next.toISOString();
}

function getQuotaLimitBytes(env) {
  const parsed = parseInt(env?.FREE_MONTHLY_QUOTA_BYTES || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_FREE_QUOTA_BYTES;
}

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 160;
}

function sanitizeDeviceName(raw, fallback = "My Device") {
  const cleaned = String(raw || "").trim().replace(/\s+/g, " ").slice(0, 40);
  return cleaned || fallback;
}

function getClientIp(request) {
  return request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
}

const ALLOWED_ORIGIN_HOSTS = new Set([
  "loftlink.dondlingergc.com",
  "skydrop.dondlingergc.com",
  "localhost",
  "127.0.0.1",
]);

const ALLOWED_TELEMETRY_EVENTS = new Set([
  "gateway_view",
  "mode_select",
  "tunnel_created",
  "tunnel_connected",
  "receiver_join_attempt",
  "transfer_complete",
  "multipeer_hub_open",
  "multipeer_qr_generated",
  "multipeer_receiver_scan",
  "multipeer_download_started",
  "fleet_transfer_complete",
  "app_share",
]);

function isAllowedBrowserOrigin(request) {
  const secFetchSite = (request.headers.get("Sec-Fetch-Site") || "").toLowerCase();
  if (secFetchSite === "same-origin") return true;
  const raw = request.headers.get("Origin") || request.headers.get("Referer");
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return ALLOWED_ORIGIN_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function passesCsrfCheck(request) {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") {
    return true;
  }
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return ALLOWED_ORIGIN_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

// ============================================================================
// AuthDO — Global SQLite Durable Object for Accounts, Devices & Gumroad Billing
// ============================================================================
export class AuthDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.initialized = false;
  }

  ensureSchema() {
    if (this.initialized) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'free',
        gumroad_subscription_id TEXT,
        gumroad_license_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'web',
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS qr_logins (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS login_attempts (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        device_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_entitlements (
        email TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        gumroad_subscription_id TEXT,
        gumroad_license_key TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id, last_seen_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
    `);
    this.initialized = true;
  }

  checkRateLimit(key, maxAttempts = 5, windowMs = 15 * 60 * 1000) {
    const now = Date.now();
    const rows = this.sql.exec(`SELECT count, window_start FROM login_attempts WHERE key = ?`, key).toArray();
    if (rows.length === 0) return { allowed: true };
    const row = rows[0];
    if (now - row.window_start > windowMs) {
      this.sql.exec(`DELETE FROM login_attempts WHERE key = ?`, key);
      return { allowed: true };
    }
    if (row.count >= maxAttempts) {
      const retrySec = Math.ceil((windowMs - (now - row.window_start)) / 1000);
      return { allowed: false, retrySec };
    }
    return { allowed: true };
  }

  recordFailedAttempt(key, windowMs = 15 * 60 * 1000) {
    const now = Date.now();
    // Periodically prune expired entries to prevent unbounded SQLite growth under scan traffic
    this.sql.exec(`DELETE FROM login_attempts WHERE window_start < ?`, now - 60 * 60 * 1000);
    const rows = this.sql.exec(`SELECT count, window_start FROM login_attempts WHERE key = ?`, key).toArray();
    if (rows.length === 0 || now - rows[0].window_start > windowMs) {
      this.sql.exec(
        `INSERT OR REPLACE INTO login_attempts (key, count, window_start) VALUES (?, 1, ?)`,
        key,
        now
      );
    } else {
      this.sql.exec(
        `UPDATE login_attempts SET count = count + 1 WHERE key = ?`,
        key
      );
    }
  }

  clearFailedAttempts(key) {
    this.sql.exec(`DELETE FROM login_attempts WHERE key = ?`, key);
  }

  consumeRateLimit(key, maxAttempts = 20, windowMs = 15 * 60 * 1000) {
    const check = this.checkRateLimit(key, maxAttempts, windowMs);
    if (!check.allowed) return check;
    this.recordFailedAttempt(key, windowMs);
    return { allowed: true };
  }

  async resolveSession(request) {
    const rawToken = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
    if (!rawToken) return null;
    const tokenHash = await sha256Hex(rawToken);
    const nowIso = new Date().toISOString();
    const rows = this.sql
      .exec(
        `SELECT s.token_hash, s.device_id, u.id, u.email, u.display_name, u.tier, u.email_verified, u.created_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
        tokenHash,
        nowIso
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0];
    this.sql.exec(`UPDATE devices SET last_seen_at = ? WHERE id = ? AND user_id = ?`, nowIso, row.device_id, row.id);
    return {
      tokenHash: row.token_hash,
      deviceId: row.device_id,
      user: {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
        tier: row.tier,
        emailVerified: Boolean(row.email_verified),
        createdAt: row.created_at,
      },
    };
  }

  getUserDevices(userId) {
    return this.sql
      .exec(
        `SELECT d.id, d.name, d.platform, d.created_at, d.last_seen_at,
                CASE WHEN p.device_id IS NOT NULL THEN 1 ELSE 0 END AS has_push
         FROM devices d
         LEFT JOIN push_subscriptions p ON p.device_id = d.id AND p.user_id = d.user_id
         WHERE d.user_id = ?
         ORDER BY d.last_seen_at DESC`,
        userId
      )
      .toArray()
      .map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        createdAt: d.created_at,
        lastSeenAt: d.last_seen_at,
        hasPush: Boolean(d.has_push),
      }));
  }

  async createDeviceSession(userId, deviceName, platform, isHttps) {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const deviceId = generateId("dev");
    const safeName = sanitizeDeviceName(deviceName, "My Device");
    const safePlatform = String(platform || "web").slice(0, 32);

    // Enforce bounded device count per account (evict oldest idle devices first)
    const existingDevices = this.sql
      .exec(`SELECT id FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC`, userId)
      .toArray();
    if (existingDevices.length >= MAX_DEVICES_PER_USER) {
      const toEvict = existingDevices.slice(MAX_DEVICES_PER_USER - 1);
      for (const stale of toEvict) {
        this.sql.exec(`DELETE FROM sessions WHERE device_id = ? AND user_id = ?`, stale.id, userId);
        this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ? AND user_id = ?`, stale.id, userId);
        this.sql.exec(`DELETE FROM devices WHERE id = ? AND user_id = ?`, stale.id, userId);
      }
    }

    this.sql.exec(
      `INSERT INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
      deviceId,
      userId,
      safeName,
      safePlatform,
      nowIso,
      nowIso
    );

    const rawToken = generateToken(32);
    const tokenHash = await sha256Hex(rawToken);
    this.sql.exec(
      `INSERT INTO sessions (token_hash, user_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
      tokenHash,
      userId,
      deviceId,
      nowIso,
      expiresIso
    );
    this.sql.exec(`UPDATE users SET last_seen_at = ? WHERE id = ?`, nowIso, userId);

    return {
      deviceId,
      cookie: buildSessionCookie(rawToken, isHttps),
    };
  }

  async syncTierToFleet(userId, tier) {
    try {
      const stub = this.env.FLEET_DO.get(this.env.FLEET_DO.idFromName(userId));
      await stub.fetch("https://fleet.internal/internal/set-tier", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier }),
      });
    } catch {
      // Non-fatal; FleetDO also refreshes on session sync
    }
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const path = url.pathname;
    const isHttps = url.protocol === "https:";
    const checkoutUrl = this.env.GUMROAD_CHECKOUT_URL || "https://snaptempo.gumroad.com/l/loftlink-unlimited";
    const annualCheckoutUrl = this.env.GUMROAD_ANNUAL_CHECKOUT_URL || "https://snaptempo.gumroad.com/l/loftlink-annual";

    // Internal session check for Worker WS upgrade / Fleet API
    if (path === "/internal/validate-session" && request.method === "GET") {
      const session = await this.resolveSession(request);
      if (!session) return json({ authenticated: false }, 401);
      return json({
        authenticated: true,
        user: session.user,
        deviceId: session.deviceId,
      });
    }

    // Internal IP rate-limit guard for Worker edge endpoints (e.g. /api/turn)
    if (path === "/internal/rate-limit" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ allowed: false }, 400);
      }
      const key = String(body.key || "").slice(0, 120);
      const maxAttempts = Math.max(1, Math.min(500, Number(body.maxAttempts) || 20));
      const windowMs = Math.max(1000, Math.min(3600000, Number(body.windowMs) || 15 * 60 * 1000));
      if (!key) return json({ allowed: false }, 400);
      const res = this.consumeRateLimit(key, maxAttempts, windowMs);
      return json(res, res.allowed ? 200 : 429);
    }

    // CSRF Origin check for mutating cookie-authenticated browser routes (excludes webhooks/admin)
    if (
      !path.startsWith("/api/webhooks/") &&
      !path.startsWith("/api/admin/") &&
      !path.startsWith("/internal/") &&
      !passesCsrfCheck(request)
    ) {
      return json({ error: "Cross-origin request blocked." }, 403);
    }

    // GET /api/auth/me
    if (path === "/api/auth/me" && request.method === "GET") {
      const session = await this.resolveSession(request);
      if (!session) {
        return json({ authenticated: false, checkoutUrl, annualCheckoutUrl });
      }
      const devices = this.getUserDevices(session.user.id);
      const currentDevice = devices.find((d) => d.id === session.deviceId) || null;
      return json({
        authenticated: true,
        user: session.user,
        currentDevice,
        devices,
        checkoutUrl,
        annualCheckoutUrl,
      });
    }

    // POST /api/auth/register
    if (path === "/api/auth/register" && request.method === "POST") {
      const ip = getClientIp(request);
      const ipCheck = this.checkRateLimit(`reg:ip:${ip}`, 10, 15 * 60 * 1000);
      if (!ipCheck.allowed) {
        return json({ error: `Too many signups. Try again in ${ipCheck.retrySec}s.` }, 429);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON payload." }, 400);
      }

      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      if (!isValidEmail(email)) {
        return json({ error: "Please enter a valid email address." }, 400);
      }
      if (password.length < 6 || password.length > 128) {
        return json({ error: "Password must be at least 6 characters." }, 400);
      }

      const existing = this.sql.exec(`SELECT id FROM users WHERE email = ?`, email).toArray();
      if (existing.length > 0) {
        return json({ error: "An account with this email already exists. Switch to Sign In." }, 409);
      }

      const userId = generateId("usr");
      const displayName = sanitizeDeviceName(body.displayName || email.split("@")[0], "User");
      const passwordHash = await hashPassword(password);
      const nowIso = new Date().toISOString();

      // Auto-claim any pre-signup Gumroad purchase matching this email
      const pendingRows = this.sql
        .exec(
          `SELECT tier, gumroad_subscription_id, gumroad_license_key FROM pending_entitlements WHERE email = ?`,
          email
        )
        .toArray();
      const initialTier = pendingRows.length > 0 ? pendingRows[0].tier : "free";
      const pendingSubId = pendingRows.length > 0 ? pendingRows[0].gumroad_subscription_id : null;
      const pendingLicenseKey = pendingRows.length > 0 ? pendingRows[0].gumroad_license_key : null;

      this.sql.exec(
        `INSERT INTO users (id, email, email_verified, display_name, password_hash, tier, gumroad_subscription_id, gumroad_license_key, created_at, last_seen_at)
         VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
        userId,
        email,
        displayName,
        passwordHash,
        initialTier,
        pendingSubId,
        pendingLicenseKey,
        nowIso,
        nowIso
      );

      if (pendingRows.length > 0) {
        this.sql.exec(`DELETE FROM pending_entitlements WHERE email = ?`, email);
        await this.syncTierToFleet(userId, initialTier);
      }

      const { deviceId, cookie } = await this.createDeviceSession(
        userId,
        body.deviceName,
        body.platform,
        isHttps
      );

      const devices = this.getUserDevices(userId);
      const currentDevice = devices.find((d) => d.id === deviceId) || null;
      return json(
        {
          authenticated: true,
          user: { id: userId, email, displayName, tier: initialTier, emailVerified: false, createdAt: nowIso },
          currentDevice,
          devices,
          checkoutUrl,
          annualCheckoutUrl,
        },
        200,
        { "Set-Cookie": cookie }
      );
    }

    // POST /api/auth/login
    if (path === "/api/auth/login" && request.method === "POST") {
      const ip = getClientIp(request);
      const ipCheck = this.checkRateLimit(`login:ip:${ip}`, 12, 15 * 60 * 1000);
      if (!ipCheck.allowed) {
        return json({ error: `Too many login attempts. Try again in ${ipCheck.retrySec}s.` }, 429);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON payload." }, 400);
      }

      const email = normalizeEmail(body.email);
      const password = String(body.password || "");
      const emailCheck = this.checkRateLimit(`login:email:${email}`, 5, 15 * 60 * 1000);
      if (!emailCheck.allowed) {
        return json({ error: `Account temporarily locked. Try again in ${emailCheck.retrySec}s.` }, 429);
      }

      const rows = this.sql.exec(`SELECT * FROM users WHERE email = ?`, email).toArray();
      if (rows.length === 0) {
        this.recordFailedAttempt(`login:ip:${ip}`);
        this.recordFailedAttempt(`login:email:${email}`);
        return json({ error: "Invalid email or password." }, 401);
      }

      const userRow = rows[0];
      const ok = await verifyPassword(password, userRow.password_hash);
      if (!ok) {
        this.recordFailedAttempt(`login:ip:${ip}`);
        this.recordFailedAttempt(`login:email:${email}`);
        return json({ error: "Invalid email or password." }, 401);
      }

      this.clearFailedAttempts(`login:email:${email}`);
      const { deviceId, cookie } = await this.createDeviceSession(
        userRow.id,
        body.deviceName,
        body.platform,
        isHttps
      );

      await this.syncTierToFleet(userRow.id, userRow.tier);
      const devices = this.getUserDevices(userRow.id);
      const currentDevice = devices.find((d) => d.id === deviceId) || null;
      return json(
        {
          authenticated: true,
          user: {
            id: userRow.id,
            email: userRow.email,
            displayName: userRow.display_name,
            tier: userRow.tier,
            emailVerified: Boolean(userRow.email_verified),
            createdAt: userRow.created_at,
          },
          currentDevice,
          devices,
          checkoutUrl,
          annualCheckoutUrl,
        },
        200,
        { "Set-Cookie": cookie }
      );
    }

    // POST /api/auth/logout
    if (path === "/api/auth/logout" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (session) {
        this.sql.exec(`DELETE FROM sessions WHERE token_hash = ?`, session.tokenHash);
      }
      return json(
        { ok: true },
        200,
        { "Set-Cookie": buildClearSessionCookie(isHttps) }
      );
    }

    // POST /api/auth/change-password — Authenticated password update + revoke other sessions
    if (path === "/api/auth/change-password" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);

      const rl = this.checkRateLimit(`chpwd:${session.user.id}`, 5, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ error: `Too many password attempts. Try again in ${rl.retrySec}s.` }, 429);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON payload." }, 400);
      }
      const currentPassword = String(body.currentPassword || "");
      const newPassword = String(body.newPassword || "");
      if (newPassword.length < 6 || newPassword.length > 128) {
        return json({ error: "New password must be at least 6 characters." }, 400);
      }

      const rows = this.sql.exec(`SELECT password_hash FROM users WHERE id = ?`, session.user.id).toArray();
      if (rows.length === 0) return json({ error: "Account not found." }, 404);
      const valid = await verifyPassword(currentPassword, rows[0].password_hash);
      if (!valid) {
        this.recordFailedAttempt(`chpwd:${session.user.id}`);
        return json({ error: "Current password is incorrect." }, 401);
      }

      this.clearFailedAttempts(`chpwd:${session.user.id}`);
      const newHash = await hashPassword(newPassword);
      this.sql.exec(`UPDATE users SET password_hash = ? WHERE id = ?`, newHash, session.user.id);
      this.sql.exec(
        `DELETE FROM sessions WHERE user_id = ? AND token_hash != ?`,
        session.user.id,
        session.tokenHash
      );
      return json({ ok: true });
    }

    // POST /api/auth/delete-account — Self-service full account erasure
    if (path === "/api/auth/delete-account" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);

      const rl = this.checkRateLimit(`delacct:${session.user.id}`, 5, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ error: `Too many attempts. Try again in ${rl.retrySec}s.` }, 429);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON payload." }, 400);
      }
      const password = String(body.password || "");
      const rows = this.sql.exec(`SELECT password_hash, email FROM users WHERE id = ?`, session.user.id).toArray();
      if (rows.length === 0) return json({ error: "Account not found." }, 404);
      const valid = await verifyPassword(password, rows[0].password_hash);
      if (!valid) {
        this.recordFailedAttempt(`delacct:${session.user.id}`);
        return json({ error: "Password is incorrect." }, 401);
      }
      this.clearFailedAttempts(`delacct:${session.user.id}`);

      this.sql.exec(`DELETE FROM sessions WHERE user_id = ?`, session.user.id);
      this.sql.exec(`DELETE FROM push_subscriptions WHERE user_id = ?`, session.user.id);
      this.sql.exec(`DELETE FROM devices WHERE user_id = ?`, session.user.id);
      this.sql.exec(`DELETE FROM qr_logins WHERE user_id = ?`, session.user.id);
      this.sql.exec(`DELETE FROM pending_entitlements WHERE email = ?`, rows[0].email);
      this.sql.exec(`DELETE FROM users WHERE id = ?`, session.user.id);

      return json(
        { ok: true },
        200,
        { "Set-Cookie": buildClearSessionCookie(isHttps) }
      );
    }

    // POST /api/auth/devices/rename
    if (path === "/api/auth/devices/rename" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const targetId = String(body.deviceId || session.deviceId);
      const newName = sanitizeDeviceName(body.name, "");
      if (!newName) return json({ error: "Device name cannot be empty." }, 400);
      this.sql.exec(
        `UPDATE devices SET name = ? WHERE id = ? AND user_id = ?`,
        newName,
        targetId,
        session.user.id
      );
      return json({ ok: true, devices: this.getUserDevices(session.user.id) });
    }

    // DELETE /api/auth/devices/:id
    if (path.startsWith("/api/auth/devices/") && request.method === "DELETE") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);
      const targetId = decodeURIComponent(path.slice("/api/auth/devices/".length));
      this.sql.exec(`DELETE FROM sessions WHERE device_id = ? AND user_id = ?`, targetId, session.user.id);
      this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ? AND user_id = ?`, targetId, session.user.id);
      this.sql.exec(`DELETE FROM devices WHERE id = ? AND user_id = ?`, targetId, session.user.id);
      return json({ ok: true, devices: this.getUserDevices(session.user.id) });
    }

    // POST /api/auth/qr-login/create — 1-Tap QR Device Add (60s single-use token)
    if (path === "/api/auth/qr-login/create" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);

      const rl = this.consumeRateLimit(`qrcreate:${session.user.id}`, 20, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ error: `Too many QR codes requested. Try again in ${rl.retrySec}s.` }, 429);
      }

      const now = new Date();
      const expires = new Date(now.getTime() + 90 * 1000).toISOString();
      const rawCode = generateToken(24);
      const codeHash = await sha256Hex(rawCode);

      // Clean expired codes
      this.sql.exec(`DELETE FROM qr_logins WHERE expires_at < ? OR used = 1`, now.toISOString());
      this.sql.exec(
        `INSERT INTO qr_logins (code_hash, user_id, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)`,
        codeHash,
        session.user.id,
        expires,
        now.toISOString()
      );

      return json({
        ok: true,
        code: rawCode,
        expiresAt: expires,
      });
    }

    // POST /api/auth/qr-login/claim — Phone scans QR and instantly joins account fleet
    if (path === "/api/auth/qr-login/claim" && request.method === "POST") {
      const ip = getClientIp(request);
      const rl = this.consumeRateLimit(`qrclaim:ip:${ip}`, 20, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ error: `Too many pairing attempts. Try again in ${rl.retrySec}s.` }, 429);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const rawCode = String(body.code || "").trim();
      if (!rawCode) return json({ error: "Missing QR login code." }, 400);

      const codeHash = await sha256Hex(rawCode);
      const nowIso = new Date().toISOString();
      const rows = this.sql
        .exec(
          `SELECT q.code_hash, q.user_id, u.email, u.display_name, u.tier, u.email_verified, u.created_at
           FROM qr_logins q
           JOIN users u ON u.id = q.user_id
           WHERE q.code_hash = ? AND q.used = 0 AND q.expires_at > ?`,
          codeHash,
          nowIso
        )
        .toArray();

      if (rows.length === 0) {
        return json({ error: "QR link expired or already used. Tap '+ Add Device' on your PC for a fresh code." }, 400);
      }

      const row = rows[0];
      this.sql.exec(`UPDATE qr_logins SET used = 1 WHERE code_hash = ?`, codeHash);

      const { deviceId, cookie } = await this.createDeviceSession(
        row.user_id,
        body.deviceName,
        body.platform,
        isHttps
      );
      await this.syncTierToFleet(row.user_id, row.tier);

      const devices = this.getUserDevices(row.user_id);
      const currentDevice = devices.find((d) => d.id === deviceId) || null;
      return json(
        {
          authenticated: true,
          user: {
            id: row.user_id,
            email: row.email,
            displayName: row.display_name,
            tier: row.tier,
            emailVerified: Boolean(row.email_verified),
            createdAt: row.created_at,
          },
          currentDevice,
          devices,
          checkoutUrl,
          annualCheckoutUrl,
        },
        200,
        { "Set-Cookie": cookie }
      );
    }

    // POST /api/auth/license — Fallback Gumroad license key verification
    if (path === "/api/auth/license" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);

      const rl = this.consumeRateLimit(`license:${session.user.id}`, 10, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ error: `Too many license attempts. Try again in ${rl.retrySec}s.` }, 429);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const licenseKey = String(body.licenseKey || "").trim();
      if (!licenseKey || licenseKey.length < 8) {
        return json({ error: "Please paste a valid Gumroad license key." }, 400);
      }

      const productId = (this.env.GUMROAD_PRODUCT_ID || "").trim();
      const annualProd = (this.env.GUMROAD_ANNUAL_PRODUCT_ID || "").trim();
      const candidateProductIds = [productId, annualProd].filter(Boolean);
      if (candidateProductIds.length === 0) {
        return json({ error: "Gumroad product ID is not configured yet on this server." }, 503);
      }

      // Enforce 1-account-per-key
      const claimed = this.sql
        .exec(`SELECT id FROM users WHERE gumroad_license_key = ? AND id != ?`, licenseKey, session.user.id)
        .toArray();
      if (claimed.length > 0) {
        return json({ error: "This license key is already bound to another LoftLink account." }, 409);
      }

      let verifyData = null;
      for (const pid of candidateProductIds) {
        const form = new URLSearchParams();
        form.set("product_id", pid);
        form.set("license_key", licenseKey);
        form.set("increment_uses_count", "false");

        const verifyRes = await fetch("https://api.gumroad.com/v2/licenses/verify", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        });
        const candidateData = await verifyRes.json();
        if (candidateData?.success) {
          verifyData = candidateData;
          break;
        }
        verifyData = candidateData;
      }
      const purchase = verifyData?.purchase || {};
      const active =
        Boolean(verifyData?.success) &&
        !purchase.refunded &&
        !purchase.chargebacked &&
        !purchase.subscription_ended_at &&
        !purchase.subscription_failed_at;

      if (!active) {
        return json({ error: "License key is invalid, refunded, or subscription ended." }, 400);
      }

      this.sql.exec(
        `UPDATE users SET tier = 'unlimited', gumroad_license_key = ?, gumroad_subscription_id = ? WHERE id = ?`,
        licenseKey,
        purchase.subscription_id || null,
        session.user.id
      );
      await this.syncTierToFleet(session.user.id, "unlimited");
      return json({ ok: true, tier: "unlimited" });
    }

    // POST /api/webhooks/gumroad — Gumroad Ping Webhook (auto-unlock / auto-revoke)
    if (path === "/api/webhooks/gumroad" && request.method === "POST") {
      const expectedSecret = (this.env.GUMROAD_WEBHOOK_SECRET || "").trim();
      const providedSecret = url.searchParams.get("secret") || "";
      if (!expectedSecret || !(await timingSafeEqual(providedSecret, expectedSecret))) {
        return json({ error: "Forbidden" }, 403);
      }

      let params;
      const contentType = request.headers.get("Content-Type") || "";
      if (contentType.includes("application/json")) {
        params = await request.json();
      } else {
        const fd = await request.formData();
        params = Object.fromEntries(fd.entries());
      }

      const email = normalizeEmail(params.email);
      const productId = String(params.product_id || "").trim();
      const resourceName = String(params.resource_name || "sale").toLowerCase();
      const licenseKey = String(params.license_key || "").trim() || null;
      const subId = String(params.subscription_id || "").trim() || null;

      const expectedProd = (this.env.GUMROAD_PRODUCT_ID || "").trim();
      const annualProd = (this.env.GUMROAD_ANNUAL_PRODUCT_ID || "").trim();
      const proProd = (this.env.GUMROAD_PRO_PRODUCT_ID || "").trim();
      const allowedProducts = new Set([expectedProd, annualProd, proProd].filter(Boolean));
      if (allowedProducts.size > 0 && !allowedProducts.has(productId)) {
        return json({ ok: true, ignored: "product_mismatch" });
      }

      let newTier = null;
      if (resourceName === "sale" || resourceName === "subscription_restarted") {
        newTier = proProd && productId === proProd ? "pro" : "unlimited";
      } else if (
        resourceName === "subscription_ended" ||
        resourceName === "refund" ||
        resourceName === "dispute" ||
        params.refunded === "true"
      ) {
        newTier = "free";
      }

      const rows = this.sql.exec(`SELECT id, tier FROM users WHERE email = ?`, email).toArray();
      if (rows.length === 0) {
        if (newTier === "free") {
          this.sql.exec(`DELETE FROM pending_entitlements WHERE email = ?`, email);
          return json({ ok: true, note: "pending_entitlement_cleared" });
        }
        if (newTier) {
          this.sql.exec(
            `INSERT OR REPLACE INTO pending_entitlements (email, tier, gumroad_subscription_id, gumroad_license_key, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
            email,
            newTier,
            subId,
            licenseKey,
            new Date().toISOString()
          );
          return json({ ok: true, note: "pending_entitlement_saved", tier: newTier });
        }
        return json({ ok: true, note: "user_not_registered_yet" });
      }
      const userId = rows[0].id;
      if (rows[0].tier === "founder") {
        return json({ ok: true, userId, tier: "founder", note: "founder_tier_protected" });
      }

      if (newTier) {
        this.sql.exec(
          `UPDATE users SET tier = ?, gumroad_subscription_id = COALESCE(?, gumroad_subscription_id), gumroad_license_key = COALESCE(?, gumroad_license_key) WHERE id = ?`,
          newTier,
          subId,
          licenseKey,
          userId
        );
        this.sql.exec(`DELETE FROM pending_entitlements WHERE email = ?`, email);
        await this.syncTierToFleet(userId, newTier);
      }

      return json({ ok: true, userId, tier: newTier });
    }

    // ========================================================================
    // Web Push Subscriptions & Wake-to-Receive Dispatch
    // ========================================================================
    if (path === "/api/push/vapid-public-key" && request.method === "GET") {
      const publicKey = (this.env.VAPID_PUBLIC_KEY || "").trim();
      return json({ configured: Boolean(publicKey), publicKey });
    }

    if (path === "/api/push/subscribe" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const endpoint = String(body.endpoint || "").trim();
      const p256dh = String(body.keys?.p256dh || body.p256dh || "").trim();
      const auth = String(body.keys?.auth || body.auth || "").trim();
      if (!endpoint || !p256dh || !auth || p256dh.length > 256 || auth.length > 128) {
        return json({ error: "Incomplete push subscription payload." }, 400);
      }
      if (!isAllowedPushEndpoint(endpoint)) {
        return json({ error: "Unsupported Web Push endpoint host." }, 400);
      }
      const nowIso = new Date().toISOString();
      this.sql.exec(
        `INSERT OR REPLACE INTO push_subscriptions (device_id, user_id, endpoint, p256dh, auth, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        session.deviceId,
        session.user.id,
        endpoint,
        p256dh,
        auth,
        nowIso
      );
      return json({ ok: true, devices: this.getUserDevices(session.user.id) });
    }

    if (path === "/api/push/subscribe" && request.method === "DELETE") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);
      this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ? AND user_id = ?`, session.deviceId, session.user.id);
      return json({ ok: true, devices: this.getUserDevices(session.user.id) });
    }

    if (path === "/api/push/test" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);
      const rl = this.consumeRateLimit(`pushtest:${session.user.id}`, 15, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ ok: false, error: `Too many test pushes. Try again in ${rl.retrySec}s.` }, 429);
      }
      const subRows = this.sql
        .exec(
          `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE device_id = ? AND user_id = ?`,
          session.deviceId,
          session.user.id
        )
        .toArray();
      if (subRows.length === 0) {
        return json({ ok: false, error: "This device is not subscribed to Push Alerts yet." }, 400);
      }
      const pushRes = await sendWebPush(
        subRows[0],
        {
          title: "LoftLink • Push Alerts Active ✅",
          body: "Wake notifications are working on this device.",
          url: "/peers",
          senderDeviceId: session.deviceId,
        },
        this.env
      );
      if (pushRes.expired) {
        this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ? AND user_id = ?`, session.deviceId, session.user.id);
      }
      return json({
        ok: pushRes.ok,
        status: pushRes.status,
        endpointHost: pushRes.endpointHost,
        error: pushRes.ok ? null : pushRes.error,
      });
    }

    if (path === "/api/fleet/wake" && request.method === "POST") {
      const session = await this.resolveSession(request);
      if (!session) return json({ error: "Unauthorized" }, 401);
      const rl = this.consumeRateLimit(`wake:${session.user.id}`, 30, 15 * 60 * 1000);
      if (!rl.allowed) {
        return json({ ok: false, error: `Too many wake pings. Try again in ${rl.retrySec}s.` }, 429);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const targetDeviceId = String(body.targetDeviceId || "").trim();
      const fileCount = Math.max(0, Math.floor(Number(body.fileCount) || 0));
      const totalBytes = Math.max(0, Math.floor(Number(body.totalBytes) || 0));
      if (!targetDeviceId) return json({ error: "Missing targetDeviceId" }, 400);

      const senderRows = this.sql
        .exec(`SELECT name FROM devices WHERE id = ? AND user_id = ?`, session.deviceId, session.user.id)
        .toArray();
      const senderName = senderRows.length > 0 ? senderRows[0].name : "Your Device";

      const subRows = this.sql
        .exec(
          `SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE device_id = ? AND user_id = ?`,
          targetDeviceId,
          session.user.id
        )
        .toArray();

      if (subRows.length === 0) {
        return json({
          ok: true,
          pushed: false,
          hasSubscription: false,
          reason: "Target device has not enabled Push Alerts yet. Open LoftLink on that device (from Home Screen on iPhone) and tap Enable Push Alerts.",
        });
      }

      const mbText =
        totalBytes >= 1024 * 1024 * 1024
          ? `${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
          : totalBytes >= 1024 * 1024
          ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`
          : `${Math.max(1, Math.round(totalBytes / 1024))} KB`;

      const title =
        fileCount > 0
          ? `LoftLink • ${fileCount} file${fileCount === 1 ? "" : "s"} from ${senderName}`
          : `LoftLink • Wake Ping from ${senderName}`;
      const pushBody =
        fileCount > 0
          ? `${mbText} queued in basket — tap to open LoftLink & receive over local Wi-Fi.`
          : `${senderName} pinged you — tap to open LoftLink and connect over local Wi-Fi.`;

      const pushRes = await sendWebPush(
        subRows[0],
        {
          title,
          body: pushBody,
          url: `/peers?receiveFrom=${encodeURIComponent(session.deviceId)}`,
          senderDeviceId: session.deviceId,
          senderName,
          fileCount,
          totalBytes,
        },
        this.env
      );

      if (pushRes.expired) {
        this.sql.exec(`DELETE FROM push_subscriptions WHERE device_id = ? AND user_id = ?`, targetDeviceId, session.user.id);
      }

      return json({
        ok: true,
        pushed: pushRes.ok,
        hasSubscription: !pushRes.expired,
        status: pushRes.status,
        endpointHost: pushRes.endpointHost,
        reason: pushRes.ok
          ? `Push delivered (${pushRes.status} via ${pushRes.endpointHost})!`
          : pushRes.error || `Push delivery failed (HTTP ${pushRes.status}).`,
      });
    }

    // ========================================================================
    // Operator Admin Endpoints (Bearer ADMIN_API_KEY required, constant-time)
    // ========================================================================
    if (path.startsWith("/api/admin/")) {
      const expectedKey = (this.env.ADMIN_API_KEY || "").trim();
      const authHeader = request.headers.get("Authorization") || "";
      const providedKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!expectedKey || !(await timingSafeEqual(providedKey, expectedKey))) {
        return json({ error: "Forbidden" }, 403);
      }

      // GET /api/admin/generate-vapid
      if (path === "/api/admin/generate-vapid" && request.method === "GET") {
        const pair = await generateVapidKeyPair();
        return json({ ok: true, ...pair });
      }

      // POST /api/admin/test-push — Empirical end-to-end RFC 8291 push verification
      if (path === "/api/admin/test-push" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
        const deviceId = String(body.deviceId || "").trim();
        const subRows = this.sql
          .exec(`SELECT device_id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE device_id = ?`, deviceId)
          .toArray();
        if (subRows.length === 0) return json({ ok: false, error: "No push_subscriptions row for deviceId" }, 404);
        const pushRes = await sendWebPush(
          subRows[0],
          {
            title: body.title || "LoftLink • Push Diagnostics ✅",
            body: body.body || "End-to-end RFC 8291 push verified!",
            url: "/peers",
            senderDeviceId: deviceId,
          },
          this.env
        );
        return json({ ok: pushRes.ok, ...pushRes });
      }

      // GET /api/admin/users
      if (path === "/api/admin/users" && request.method === "GET") {
        const users = this.sql
          .exec(
            `SELECT id, email, display_name, tier, email_verified, created_at, last_seen_at
             FROM users ORDER BY created_at DESC`
          )
          .toArray()
          .map((u) => ({
            id: u.id,
            email: u.email,
            displayName: u.display_name,
            tier: u.tier,
            emailVerified: Boolean(u.email_verified),
            createdAt: u.created_at,
            lastSeenAt: u.last_seen_at,
            devices: this.getUserDevices(u.id),
          }));
        return json({ ok: true, count: users.length, users });
      }

      // POST /api/admin/set-tier
      if (path === "/api/admin/set-tier" && request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400);
        }
        const allowedTiers = new Set(["free", "unlimited", "pro", "founder"]);
        const tier = String(body.tier || "").trim().toLowerCase();
        if (!allowedTiers.has(tier)) {
          return json({ error: "Invalid tier. Must be free, unlimited, pro, or founder." }, 400);
        }

        let rows = [];
        if (body.userId) {
          rows = this.sql.exec(`SELECT id, email, display_name FROM users WHERE id = ?`, String(body.userId)).toArray();
        } else if (body.email) {
          rows = this.sql.exec(`SELECT id, email, display_name FROM users WHERE email = ?`, normalizeEmail(body.email)).toArray();
        }
        if (rows.length === 0) {
          return json({ error: "User not found." }, 404);
        }

        const user = rows[0];
        this.sql.exec(`UPDATE users SET tier = ? WHERE id = ?`, tier, user.id);
        await this.syncTierToFleet(user.id, tier);
        return json({
          ok: true,
          user: { id: user.id, email: user.email, displayName: user.display_name, tier },
        });
      }

      // POST /api/admin/reset-password — Operator-assisted password recovery (revokes old sessions)
      if (path === "/api/admin/reset-password" && request.method === "POST") {
        let body;
        try {
          body = await request.json();
        } catch {
          return json({ error: "Invalid JSON" }, 400);
        }
        const newPassword = String(body.newPassword || "");
        if (newPassword.length < 6 || newPassword.length > 128) {
          return json({ error: "newPassword must be 6-128 characters." }, 400);
        }
        let rows = [];
        if (body.userId) {
          rows = this.sql.exec(`SELECT id, email, display_name FROM users WHERE id = ?`, String(body.userId)).toArray();
        } else if (body.email) {
          rows = this.sql.exec(`SELECT id, email, display_name FROM users WHERE email = ?`, normalizeEmail(body.email)).toArray();
        }
        if (rows.length === 0) {
          return json({ error: "User not found." }, 404);
        }
        const user = rows[0];
        const newHash = await hashPassword(newPassword);
        this.sql.exec(`UPDATE users SET password_hash = ? WHERE id = ?`, newHash, user.id);
        this.sql.exec(`DELETE FROM sessions WHERE user_id = ?`, user.id);
        this.clearFailedAttempts(`login:email:${user.email}`);
        return json({
          ok: true,
          user: { id: user.id, email: user.email, displayName: user.display_name },
          sessionsRevoked: true,
        });
      }

      // DELETE /api/admin/users/:id
      if (path.startsWith("/api/admin/users/") && request.method === "DELETE") {
        const targetUserId = decodeURIComponent(path.slice("/api/admin/users/".length));
        this.sql.exec(`DELETE FROM sessions WHERE user_id = ?`, targetUserId);
        this.sql.exec(`DELETE FROM push_subscriptions WHERE user_id = ?`, targetUserId);
        this.sql.exec(`DELETE FROM devices WHERE user_id = ?`, targetUserId);
        this.sql.exec(`DELETE FROM qr_logins WHERE user_id = ?`, targetUserId);
        this.sql.exec(`DELETE FROM users WHERE id = ?`, targetUserId);
        return json({ ok: true, deletedUserId: targetUserId });
      }

      return json({ error: "Not found" }, 404);
    }

    return json({ error: "Not found" }, 404);
  }
}

// ============================================================================
// FleetDO — Per-User Hibernating WebSocket Signaling & Sharded Quota Lease
// ============================================================================
export class FleetDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.initialized = false;
  }

  ensureSchema() {
    if (this.initialized) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS quota_state (
        month TEXT PRIMARY KEY,
        bytes_used INTEGER NOT NULL DEFAULT 0,
        transfers INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.initialized = true;
  }

  getTier(fallback = "free") {
    const rows = this.sql.exec(`SELECT value FROM fleet_meta WHERE key = 'tier'`).toArray();
    return rows.length > 0 ? rows[0].value : fallback;
  }

  setTier(tier) {
    this.sql.exec(`INSERT OR REPLACE INTO fleet_meta (key, value) VALUES ('tier', ?)`, String(tier || "free"));
  }

  getQuotaSnapshot(tierOverride = null) {
    const month = getCurrentMonthKey();
    const tier = tierOverride || this.getTier("free");
    const limitBytes = getQuotaLimitBytes(this.env);
    const rows = this.sql.exec(`SELECT bytes_used, transfers FROM quota_state WHERE month = ?`, month).toArray();
    const bytesUsed = rows.length > 0 ? Number(rows[0].bytes_used) : 0;
    const transfers = rows.length > 0 ? Number(rows[0].transfers) : 0;
    const isUnlimited = tier === "unlimited" || tier === "pro" || tier === "founder";
    return {
      tier,
      isUnlimited,
      month,
      bytesUsed,
      transfers,
      limitBytes: isUnlimited ? 0 : limitBytes,
      remainingBytes: isUnlimited ? -1 : Math.max(0, limitBytes - bytesUsed),
      resetsAt: getNextMonthResetIso(),
      checkoutUrl: this.env.GUMROAD_CHECKOUT_URL || "https://snaptempo.gumroad.com/l/loftlink-unlimited",
    };
  }

  getOnlineDeviceIds() {
    const sockets = this.ctx.getWebSockets();
    const ids = new Set();
    for (const ws of sockets) {
      const tags = this.ctx.getTags(ws);
      if (tags && tags.length > 0) ids.add(tags[0]);
    }
    return Array.from(ids);
  }

  broadcastPresence() {
    const onlineDeviceIds = this.getOnlineDeviceIds();
    const payload = JSON.stringify({
      type: "presence",
      onlineDeviceIds,
      ts: Date.now(),
    });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Ignore dead sockets
      }
    }
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/internal/set-tier" && request.method === "POST") {
      const body = await request.json();
      if (body.tier) this.setTier(body.tier);
      return json({ ok: true, tier: this.getTier() });
    }

    if (path === "/api/fleet/quota" && request.method === "GET") {
      const tierHeader = request.headers.get("X-LoftLink-Tier");
      if (tierHeader) this.setTier(tierHeader);
      return json(this.getQuotaSnapshot(tierHeader));
    }

    if (path === "/api/fleet/lease" && request.method === "POST") {
      const tierHeader = request.headers.get("X-LoftLink-Tier");
      if (tierHeader) this.setTier(tierHeader);

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      const totalBytes = Math.max(0, Math.floor(Number(body.totalBytes) || 0));
      const fileCount = Math.max(1, Math.floor(Number(body.fileCount) || 1));
      const snap = this.getQuotaSnapshot(tierHeader);

      if (!snap.isUnlimited && snap.bytesUsed + totalBytes > snap.limitBytes) {
        return json(
          {
            allowed: false,
            error: "Monthly 3 GB free transfer limit reached. Upgrade to LoftLink Unlimited ($4/mo) or wait for next month's reset.",
            quota: snap,
          },
          402
        );
      }

      const nowIso = new Date().toISOString();
      this.sql.exec(
        `INSERT INTO quota_state (month, bytes_used, transfers, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(month) DO UPDATE SET
           bytes_used = bytes_used + excluded.bytes_used,
           transfers = transfers + excluded.transfers,
           updated_at = excluded.updated_at`,
        snap.month,
        totalBytes,
        fileCount,
        nowIso
      );

      return json({
        allowed: true,
        quota: this.getQuotaSnapshot(tierHeader),
      });
    }

    if (path === "/api/fleet/ws") {
      const upgradeHeader = request.headers.get("Upgrade");
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
        return new Response("Expected WebSocket upgrade", { status: 426 });
      }
      const deviceId = request.headers.get("X-LoftLink-Device-Id");
      const tierHeader = request.headers.get("X-LoftLink-Tier");
      if (!deviceId) return new Response("Missing device ID", { status: 400 });
      if (tierHeader) this.setTier(tierHeader);

      // Evict stale duplicate sockets for the same deviceId (eliminates iOS wake collisions)
      for (const existing of this.ctx.getWebSockets(deviceId)) {
        try {
          existing.close(4000, "Replaced by newer connection");
        } catch {
          // Ignore
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [deviceId]);

      // Notify all awake devices immediately
      this.broadcastPresence();
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: "Not found" }, 404);
  }

  async webSocketMessage(ws, message) {
    this.ensureSchema();
    const tags = this.ctx.getTags(ws);
    const fromDeviceId = tags && tags.length > 0 ? tags[0] : null;
    if (!fromDeviceId) return;
    if (typeof message !== "string" || message.length > MAX_WS_MESSAGE_BYTES) return;

    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong", onlineDeviceIds: this.getOnlineDeviceIds(), ts: Date.now() }));
      } catch {
        // Ignore
      }
      return;
    }

    // Relay targeted WebRTC signaling frames (offer, answer, ice, reconnect)
    const toDeviceId = msg.toDeviceId;
    if (!toDeviceId || typeof toDeviceId !== "string") return;

    const allowedTypes = new Set(["offer", "answer", "ice", "reconnect"]);
    if (!allowedTypes.has(msg.type)) return;

    const outbound = JSON.stringify({
      type: msg.type,
      fromDeviceId,
      payload: msg.payload ?? null,
    });

    for (const targetWs of this.ctx.getWebSockets(toDeviceId)) {
      try {
        targetWs.send(outbound);
      } catch {
        // Ignore
      }
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      // Ignore
    }
    this.broadcastPresence();
  }

  async webSocketError(ws) {
    try {
      ws.close();
    } catch {
      // Ignore
    }
    this.broadcastPresence();
  }
}

// ============================================================================
// Main Worker Entrypoint
// ============================================================================
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Canonical 301 redirect from legacy skydrop.dondlingergc.com -> loftlink.dondlingergc.com
    // (Leave /api/* working on both hosts so webhooks/telemetry never break)
    if (url.hostname === "skydrop.dondlingergc.com" && !url.pathname.startsWith("/api/")) {
      const target = new URL(request.url);
      target.hostname = "loftlink.dondlingergc.com";
      return Response.redirect(target.toString(), 301);
    }

    // 1. Auth, Push, Wake, Admin & Gumroad Webhook Routes -> AuthDO("global")
    if (
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/api/push/") ||
      url.pathname === "/api/fleet/wake" ||
      url.pathname.startsWith("/api/admin/") ||
      url.pathname === "/api/webhooks/gumroad"
    ) {
      const authStub = env.AUTH_DO.get(env.AUTH_DO.idFromName("global"));
      return await authStub.fetch(request);
    }

    // 2. Per-User Fleet Routes -> Validate HttpOnly Cookie in AuthDO, then route to FleetDO(userId)
    if (url.pathname.startsWith("/api/fleet/")) {
      if (!passesCsrfCheck(request)) {
        return json({ error: "Cross-origin request blocked." }, 403);
      }
      const authStub = env.AUTH_DO.get(env.AUTH_DO.idFromName("global"));
      const authRes = await authStub.fetch("https://auth.internal/internal/validate-session", {
        method: "GET",
        headers: { Cookie: request.headers.get("Cookie") || "" },
      });
      if (!authRes.ok) {
        return json({ error: "Unauthorized" }, 401);
      }
      const authData = await authRes.json();
      const userId = authData.user.id;
      const fleetStub = env.FLEET_DO.get(env.FLEET_DO.idFromName(userId));

      const fwdHeaders = new Headers(request.headers);
      fwdHeaders.set("X-LoftLink-User-Id", userId);
      fwdHeaders.set("X-LoftLink-Device-Id", authData.deviceId);
      fwdHeaders.set("X-LoftLink-Tier", authData.user.tier || "free");

      const fwdReq = new Request(request.url, {
        method: request.method,
        headers: fwdHeaders,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      });
      return await fleetStub.fetch(fwdReq);
    }

    // 3. Cloudflare TURN ICE Credentials Relay (Used strictly by Quick Drop 1-on-1 Tunnel)
    if (url.pathname === "/api/turn") {
      try {
        if (!isAllowedBrowserOrigin(request)) {
          return json({ error: "Forbidden origin" }, 403);
        }

        const ip = getClientIp(request);
        const authStub = env.AUTH_DO.get(env.AUTH_DO.idFromName("global"));
        const rlRes = await authStub.fetch("https://auth.internal/internal/rate-limit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: `turn:ip:${ip}`, maxAttempts: 20, windowMs: 15 * 60 * 1000 }),
        });
        if (!rlRes.ok) {
          return json({ error: "Too many TURN credential requests. Please wait a few minutes." }, 429);
        }

        const token = (env.TURN_API_TOKEN || "").trim();
        if (!token) {
          return json({ iceServers: [], warning: "TURN_API_TOKEN secret not set; using STUN only" }, 200);
        }
        const turnResponse = await fetch(
          "https://rtc.live.cloudflare.com/v1/turn/keys/d2a03c2ffa31eacbbb620039e0e66e20/credentials/generate-ice-servers",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ ttl: 3600 }),
          }
        );

        if (!turnResponse.ok) {
          throw new Error(`Cloudflare TURN API failed: ${turnResponse.status}`);
        }

        const data = await turnResponse.json();
        return json(data, 200);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    // 4. Cloudflare D1 Edge Telemetry Beacon Ingestion
    if (url.pathname === "/api/telemetry" && request.method === "POST") {
      try {
        if (!isAllowedBrowserOrigin(request)) {
          return json({ error: "Forbidden origin" }, 403);
        }
        if (!env.DB) {
          return json({ warning: "D1 binding DB not attached" }, 200);
        }

        const rawBody = await request.text();
        if (!rawBody || rawBody.length > 8192) {
          return json({ error: "Payload too large" }, 413);
        }

        const data = JSON.parse(rawBody);
        const eventType = String(data.event_type || "").trim();
        if (!ALLOWED_TELEMETRY_EVENTS.has(eventType)) {
          return json({ error: "Unsupported event_type" }, 400);
        }

        const city = request.cf?.city || "Unknown";
        const country = request.cf?.country || "XX";
        const colo = request.cf?.colo || "UNKNOWN";
        const ua = request.headers.get("user-agent") || "";
        const ip = request.headers.get("cf-connecting-ip") || "";

        let ipHash = "unknown";
        if (ip) {
          const fullHash = await sha256Hex(ip + "_loftlink_salt_2026");
          ipHash = fullHash.substring(0, 16);
        }

        const eventId = crypto.randomUUID();
        const timestamp = new Date().toISOString();

        await env.DB.prepare(
          `INSERT INTO events (
            id, timestamp, session_id, event_type, mode, peer_id,
            file_count, total_bytes, duration_ms, device, country, city, colo, ip_hash, metadata
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            eventId,
            timestamp,
            data.session_id ? String(data.session_id).slice(0, 80) : null,
            eventType,
            data.mode ? String(data.mode).slice(0, 40) : null,
            data.peer_id ? String(data.peer_id).slice(0, 80) : null,
            Math.max(0, parseInt(data.file_count, 10) || 0),
            Math.max(0, parseInt(data.total_bytes, 10) || 0),
            Math.max(0, parseInt(data.duration_ms, 10) || 0),
            ua.substring(0, 255),
            country,
            city,
            colo,
            ipHash,
            data.metadata ? (typeof data.metadata === "string" ? data.metadata.slice(0, 1024) : JSON.stringify(data.metadata).slice(0, 1024)) : null
          )
          .run();

        return json({ success: true, event_id: eventId }, 200);
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    // 5. Telemetry Stats / Health Pulse endpoint (Bearer ADMIN_API_KEY required)
    if (url.pathname === "/api/telemetry/stats") {
      const expectedKey = (env.ADMIN_API_KEY || "").trim();
      const authHeader = request.headers.get("Authorization") || "";
      const providedKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!expectedKey || !(await timingSafeEqual(providedKey, expectedKey))) {
        return json({ error: "Forbidden" }, 403);
      }

      try {
        if (!env.DB) {
          return json({ error: "DB binding not available" }, 500);
        }

        const totalRow = await env.DB.prepare(`SELECT COUNT(*) as total_events FROM events`).first();
        const modesRows = await env.DB.prepare(
          `SELECT mode, COUNT(*) as count FROM events WHERE mode IS NOT NULL GROUP BY mode`
        ).all();
        const recentEvents = await env.DB.prepare(
          `SELECT event_type, mode, country, city, timestamp FROM events ORDER BY timestamp DESC LIMIT 25`
        ).all();
        const transferTotals = await env.DB.prepare(
          `SELECT SUM(file_count) as total_files, SUM(total_bytes) as total_bytes FROM events WHERE event_type = 'transfer_complete'`
        ).first();

        return json(
          {
            status: "ok",
            brand: "LoftLink",
            total_events: totalRow?.total_events || 0,
            modes: modesRows?.results || [],
            transfers: {
              files_beamed: transferTotals?.total_files || 0,
              bytes_beamed: transferTotals?.total_bytes || 0,
            },
            recent: recentEvents?.results || [],
          },
          200
        );
      } catch (err) {
        return json({ error: err.message }, 500);
      }
    }

    // 5b. Edge Build Version endpoint (drives PWA forced cache-nuke & auto-reload)
    if (url.pathname === "/api/version" && request.method === "GET") {
      return json(
        { version: LOFTLINK_BUILD, brand: "LoftLink" },
        200,
        { "Cache-Control": "no-cache, no-store, must-revalidate" }
      );
    }

    // 5c. Edge-rendered SEO landing pages, sitemap.xml & robots.txt
    if (request.method === "GET" || request.method === "HEAD") {
      const seoRes = handleSeoRoute(url.pathname);
      if (seoRes) return seoRes;
    }

    // 6. Default: Serve Blazor WASM SPA assets (no-store on shell & SW so PWA updates land immediately)
    const assetRes = await env.ASSETS.fetch(request);
    const p = url.pathname;
    if (
      p === "/" ||
      p === "/index.html" ||
      p === "/peers" ||
      p === "/multipeer" ||
      p === "/tunnel" ||
      p === "/service-worker.js" ||
      p === "/service-worker-assets.js" ||
      p === "/manifest.webmanifest" ||
      p === "/skydrop.styles.css"
    ) {
      const headers = new Headers(assetRes.headers);
      headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
      return new Response(assetRes.body, {
        status: assetRes.status,
        statusText: assetRes.statusText,
        headers,
      });
    }
    return assetRes;
  },
};
