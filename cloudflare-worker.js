/**
 * Testphile Leaderboard + Channel-Membership Worker
 * D1 fix v2 — INSERT OR IGNORE
 * ------------------------------------------------------------------
 * FREE server on Cloudflare Workers. Serves the APIs the Testphile
 * mini app needs (GitHub Pages has no backend, so these go here):
 *
 *   GET  /api/leaderboard              -> list of tests that have a leaderboard
 *   GET  /api/leaderboard?testId=X     -> that test's per-chapter leaderboard
 *   POST /api/leaderboard              -> upsert a student's score for a test
 *   GET  /api/channel-member?user_id=&channel=  -> Telegram membership check
 *   GET  /api/ping                     -> health check
 *
 * Storage: Cloudflare KV (LEADERBOARD namespace).
 *   - lb:test:<testId>  -> JSON { userId: entry }  (per-test leaderboard)
 *   - lb:tests          -> JSON [testId, ...]       (index of tests with attempts)
 *
 * SETUP (2 min, fully free, no credit card):
 *   1. npm i -g wrangler
 *   2. wrangler kv namespace create LEADERBOARD -> copy id into wrangler.toml
 *   3. wrangler secret put TELEGRAM_BOT_TOKEN   (optional, for gating)
 *   4. wrangler deploy
 */

const KV_TEST_PREFIX = 'lb:test:';
const KV_TESTS_INDEX = 'lb:tests';

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store',
    },
  });
}

async function getTestBucket(kv, testId) {
  const raw = await kv.get(KV_TEST_PREFIX + testId, 'json');
  return raw && typeof raw === 'object' ? raw : {};
}

async function putTestBucket(kv, testId, bucket) {
  await kv.put(KV_TEST_PREFIX + testId, JSON.stringify(bucket));
  // maintain index of tests that have attempts
  const ids = (await kv.get(KV_TESTS_INDEX, 'json')) || [];
  if (ids.indexOf(testId) === -1) {
    ids.push(testId);
    await kv.put(KV_TESTS_INDEX, JSON.stringify(ids));
  }
}

function sanitizeName(name) {
  return String(name || 'Student').replace(/[<>]/g, '').slice(0, 40);
}

// GET /api/leaderboard  -> list of tests that have a leaderboard
async function handleLeaderboardList(kv) {
  const ids = (await kv.get(KV_TESTS_INDEX, 'json')) || [];
  const tests = [];
  for (const testId of ids) {
    const bucket = await getTestBucket(kv, testId);
    const entries = Object.values(bucket);
    const top = entries.slice().sort((a, b) => (b.score || 0) - (a.score || 0))[0] || {};
    tests.push({
      testId,
      testTitle: top.testTitle || 'Test',
      participants: entries.length,
      topScore: top.score || 0,
      topName: top.name || '',
    });
  }
  tests.sort((a, b) => (b.topScore || 0) - (a.topScore || 0));
  return json(200, { ok: true, tests });
}

// GET /api/leaderboard?testId=X -> that test's leaderboard
async function handleLeaderboardGet(kv, testId) {
  const bucket = await getTestBucket(kv, testId);
  const entries = Object.values(bucket).sort(
    (a, b) => (b.score || 0) - (a.score || 0) || (b.accuracy || 0) - (a.accuracy || 0)
  );
  return json(200, {
    ok: true,
    testId,
    testTitle: entries[0] ? entries[0].testTitle : 'Test',
    entries,
  });
}

// POST /api/leaderboard { testId, userId, name, score, accuracy, ... }
async function handleLeaderboardPost(kv, body) {
  const userId = String(body.userId || '').trim();
  const testId = String(body.testId || '').trim();
  if (!userId || userId.length > 80) {
    return json(400, { ok: false, error: 'Invalid userId' });
  }
  if (!testId || testId.length > 120) {
    return json(400, { ok: false, error: 'Invalid testId' });
  }
  const name = sanitizeName(body.name);
  const testTitle = String(body.testTitle || 'Test').replace(/[<>]/g, '').slice(0, 80);
  let score = Number(body.score) || 0;
  let accuracy = Number(body.accuracy) || 0;

  const bucket = await getTestBucket(kv, testId);
  const prev = bucket[userId] || {};
  const prevBest = Number(prev.score) || 0;
  const kept = score >= prevBest ? score : prevBest;
  bucket[userId] = {
    userId,
    name,
    testTitle,
    score: kept,
    accuracy: score >= prevBest ? accuracy : prev.accuracy || accuracy,
    updatedAt: Date.now(),
  };
  await putTestBucket(kv, testId, bucket);
  return json(200, { ok: true, entry: bucket[userId] });
}

async function handleChannelMember(env, url) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const userId = url.searchParams.get('user_id') || '';
  const channel = (url.searchParams.get('channel') || 'Testphile').replace(/^@/, '');

  if (!token) {
    return json(200, { ok: false, configured: false, error: 'Server bot token not configured' });
  }
  if (!/^\d+$/.test(userId)) {
    return json(200, { ok: false, error: 'Invalid user_id' });
  }
  const botUrl = `https://api.telegram.org/bot${token}/getChatMember?chat_id=@${channel}&user_id=${userId}`;
  try {
    const r = await fetch(botUrl, { headers: { 'User-Agent': 'testphile' } });
    const data = await r.json();
    if (!data.ok) {
      const desc = data.description || 'not_member';
      return json(200, { ok: true, isMember: false, reason: desc, error: desc });
    }
    const status = (data.result || {}).status;
    const isMember = ['creator', 'administrator', 'member', 'restricted'].includes(status);
    return json(200, { ok: true, isMember, status });
  } catch (e) {
    return json(200, { ok: false, isMember: false, error: String(e), reason: String(e) });
  }
}


// =========================================================================
// D1 DATABASE (additive — does NOT affect existing KV leaderboard)
// Captures: who opened the bot, who took which test, all results.
// No login/registration needed — Telegram user ID is auto-captured.
// =========================================================================

async function initDb(db) {
  if (!db) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS users (
    telegram_id TEXT PRIMARY KEY,
    first_name TEXT,
    username TEXT,
    channel_member INTEGER DEFAULT 0,
    first_seen TEXT,
    last_active TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS bot_opens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT,
    first_name TEXT,
    opened_at TEXT
  )`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT,
    test_id TEXT,
    test_title TEXT,
    score REAL,
    max_score REAL,
    accuracy REAL,
    correct INTEGER,
    wrong INTEGER,
    attempted_at TEXT
  )`).run();
}

async function trackBotOpen(db, telegramId, firstName, username) {
  if (!db || !telegramId) return;
  try { await initDb(db); } catch (e) { return; }
  const now = new Date().toISOString();
  // Insert user if not exists, else update
  await db.prepare(`INSERT OR IGNORE INTO users (telegram_id, first_name, username, first_seen, last_active) VALUES (?, ?, ?, ?, ?)`).run(telegramId, firstName || '', username || '', now, now);
  await db.prepare(`UPDATE users SET first_name = ?, username = ?, last_active = ? WHERE telegram_id = ?`).run(firstName || '', username || '', now, telegramId);
  // Record bot open
  await db.prepare(`INSERT INTO bot_opens (telegram_id, first_name, opened_at) VALUES (?, ?, ?)`).run(telegramId, firstName || '', now);
}

async function trackAttempt(db, telegramId, testId, testTitle, score, maxScore, accuracy, correct, wrong) {
  if (!db || !telegramId) return;
  try { await initDb(db); } catch (e) { return; }
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO attempts (telegram_id, test_id, test_title, score, max_score, accuracy, correct, wrong, attempted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(telegramId, testId, testTitle, score, maxScore, accuracy, correct, wrong, now);
  // Update user last_active
  await db.prepare(`UPDATE users SET last_active = ? WHERE telegram_id = ?`).run(now, telegramId);
}

async function updateChannelMember(db, telegramId, isMember) {
  if (!db || !telegramId) return;
  await db.prepare(`UPDATE users SET channel_member = ? WHERE telegram_id = ?`).run(isMember ? 1 : 0, telegramId);
}

async function getAllData(db) {
  if (!db) return { ok: false, error: 'D1 not bound' };
  try {
    await initDb(db);
  } catch (e) {
    return { ok: false, error: 'initDb failed: ' + String(e) };
  }
  const users = await db.prepare(`SELECT * FROM users ORDER BY last_active DESC`).all();
  const opens = await db.prepare(`SELECT * FROM bot_opens ORDER BY opened_at DESC LIMIT 500`).all();
  const attempts = await db.prepare(`SELECT * FROM attempts ORDER BY attempted_at DESC LIMIT 500`).all();
  const stats = {
    totalUsers: users.length,
    totalOpens: opens.length,
    totalAttempts: attempts.length,
  };
  return { ok: true, stats, users, opens, attempts };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
    }

    const kv = env.KV || null;
    if (!kv) {
      return json(500, { ok: false, error: 'KV namespace not bound' });
    }

    if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
      const testId = url.searchParams.get('testId');
      if (testId) {
        return handleLeaderboardGet(kv, testId);
      }
      return handleLeaderboardList(kv);
    }
    if (url.pathname === '/api/leaderboard' && request.method === 'POST') {
      try {
        const body = await request.json();
        return await handleLeaderboardPost(kv, body);
      } catch (e) {
        return json(400, { ok: false, error: 'Invalid JSON: ' + e.message });
      }
    }
    if (url.pathname === '/api/channel-member' && request.method === 'GET') {
      return handleChannelMember(env, url);
    }
    // ===== D1 DATABASE ROUTES (additive — existing routes untouched) =====
    // POST /api/d1/track-open  { telegram_id, first_name, username }
    if (url.pathname === '/api/d1/track-open' && request.method === 'POST') {
      try {
        const body = await request.json();
        const db = env.DB || null;
        if (db) await initDb(db);
        await trackBotOpen(db, String(body.telegram_id || ''), body.first_name || '', body.username || '');
        return json(200, { ok: true });
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }
    // POST /api/d1/track-attempt  { telegram_id, test_id, test_title, score, max_score, accuracy, correct, wrong }
    if (url.pathname === '/api/d1/track-attempt' && request.method === 'POST') {
      try {
        const body = await request.json();
        const db = env.DB || null;
        if (db) await initDb(db);
        await trackAttempt(db, String(body.telegram_id || ''), String(body.test_id || ''), String(body.test_title || ''),
          Number(body.score) || 0, Number(body.max_score) || 0, Number(body.accuracy) || 0,
          Number(body.correct) || 0, Number(body.wrong) || 0);
        return json(200, { ok: true });
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }
    // POST /api/d1/track-member  { telegram_id, is_member }
    if (url.pathname === '/api/d1/track-member' && request.method === 'POST') {
      try {
        const body = await request.json();
        const db = env.DB || null;
        if (db) await initDb(db);
        await updateChannelMember(db, String(body.telegram_id || ''), !!body.is_member);
        return json(200, { ok: true });
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }
    // GET /api/d1/data  -> all captured data (users, opens, attempts, stats)
    if (url.pathname === '/api/d1/data' && request.method === 'GET') {
      const db = env.DB || null;
      if (!db) return json(200, { ok: false, error: 'D1 not bound' });
      try {
        await initDb(db);
        return await getAllData(db);
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }

    if (url.pathname === '/api/ping') {
      return json(200, { ok: true, mode: 'cloudflare_worker' });
    }

    return json(404, { ok: false, error: 'Unknown route' });
  },
};
