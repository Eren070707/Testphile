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

// --- Serve test files from private GitHub repo ---
// GET /api/gh-file?path=tests/XX/YY/file.json
// Fetches file content from private repo via GitHub API with token
async function handleGitHubFile(env, url) {
  const relPath = url.searchParams.get('path') || '';
  if (!relPath || relPath.length > 300) {
    return json(400, { ok: false, error: 'Invalid path' });
  }
  const token = env.GITHUB_TOKEN;
  const owner = env.GITHUB_OWNER || 'Eren070707';
  const repo = env.GITHUB_REPO || 'Testphile';
  const branch = env.GITHUB_BRANCH || 'main';
  if (!token) {
    return json(500, { ok: false, error: 'GITHUB_TOKEN not set on worker' });
  }
  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/contents/${relPath}?ref=${branch}`;
    const r = await fetch(url, {
      headers: {
        'Authorization': 'Bearer ' + token,
        'User-Agent': 'testphile-worker',
        'Accept': 'application/vnd.github.v3+json',
      },
    });
    if (r.status === 404) {
      return json(404, { ok: false, error: 'File not found in repo' });
    }
    if (!r.ok) {
      return json(500, { ok: false, error: 'GitHub API error: HTTP ' + r.status });
    }
    const data = await r.json();
    if (data.encoding === 'base64' && data.content) {
      const content = atob(data.content);
      const isJson = relPath.endsWith('.json');
      const ct = isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8';
      return new Response(content, {
        status: 200,
        headers: {
          'Content-Type': ct,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=300',
        },
      });
    }
    return json(500, { ok: false, error: 'Unexpected GitHub API response' });
  } catch (e) {
    return json(500, { ok: false, error: String(e) });
  }
}

// --- Serve app static files from GitHub repo ---
// GET / -> index.html, /catalog.json -> catalog.json, etc.
async function handleAppFile(env, url) {
  const pathname = url.pathname;
  // Map route to repo file
  const fileMap = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/catalog.json': 'catalog.json',
    '/manifest.json': 'manifest.json',
    '/sw.js': 'sw.js',
    '/favicon.ico': 'favicon.ico',
  };
  const relPath = fileMap[pathname];
  if (!relPath) {
    // Try serving as a test file
    if (pathname.startsWith('/tests/')) {
      return handleGitHubFile(env, url);
    }
    return json(404, { ok: false, error: 'File not found' });
  }
  // Fetch from GitHub repo (private or public)
  const token = env.GITHUB_TOKEN;
  const owner = env.GITHUB_OWNER || 'Eren070707';
  const repo = env.GITHUB_REPO || 'Testphile';
  const branch = env.GITHUB_BRANCH || 'main';
  if (!token) {
    return json(500, { ok: false, error: 'GITHUB_TOKEN not set' });
  }
  try {
    const ghUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${relPath}?ref=${branch}`;
    const r = await fetch(ghUrl, {
      headers: {
        'Authorization': 'Bearer ' + token,
        'User-Agent': 'testphile-worker',
        'Accept': 'application/vnd.github.v3+json',
      },
    });
    if (!r.ok) {
      return json(500, { ok: false, error: 'GitHub API error: HTTP ' + r.status });
    }
    const data = await r.json();
    if (data.encoding === 'base64' && data.content) {
      const content = atob(data.content);
      const isJs = relPath.endsWith('.js');
      const isJson = relPath.endsWith('.json');
      const ct = isJs ? 'application/javascript; charset=utf-8' : isJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8';
      return new Response(content, {
        status: 200,
        headers: {
          'Content-Type': ct,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=300',
        },
      });
    }
    return json(500, { ok: false, error: 'Unexpected GitHub API response' });
  } catch (e) {
    return json(500, { ok: false, error: String(e) });
  }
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
// TURSO DATABASE (SQLite, free) — replaces D1
// Captures: who opened the bot, who took which test, all results.
// No login/registration needed — Telegram user ID is auto-captured.
// Turso REST API: POST https://{db-url}/v1/sql with Bearer token
// =========================================================================

const TURSO_SQL_BASE = (env.TURSO_URL || '').replace(/\/+$/, '') + '/v1/sql';
const TURSO_API_KEY = env.TURSO_API_KEY || '';

async function tursoQuery(sql, params) {
  if (!TURSO_API_KEY) return { ok: false, error: 'TURSO_API_KEY not set' };
  const body = { sql: sql };
  if (params && params.length) body.args = params;
  const r = await fetch(TURSO_SQL_BASE, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + TURSO_API_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const errText = await r.text();
    return { ok: false, error: 'HTTP ' + r.status + ': ' + errText };
  }
  const data = await r.json();
  return { ok: true, data: data };
}

async function initDb() {
  await tursoQuery('CREATE TABLE IF NOT EXISTS users (telegram_id TEXT PRIMARY KEY, first_name TEXT, username TEXT, channel_member INTEGER DEFAULT 0, first_seen TEXT, last_active TEXT)');
  await tursoQuery('CREATE TABLE IF NOT EXISTS bot_opens (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT, first_name TEXT, opened_at TEXT)');
  await tursoQuery('CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT, test_id TEXT, test_title TEXT, score REAL, max_score REAL, accuracy REAL, correct INTEGER, wrong INTEGER, attempted_at TEXT)');
}

async function trackBotOpen(telegramId, firstName, username) {
  if (!telegramId) return;
  const now = new Date().toISOString();
  await tursoQuery('INSERT OR IGNORE INTO users (telegram_id, first_name, username, first_seen, last_active) VALUES (?, ?, ?, ?, ?)', [telegramId, firstName || '', username || '', now, now]);
  await tursoQuery('UPDATE users SET first_name = ?, username = ?, last_active = ? WHERE telegram_id = ?', [firstName || '', username || '', now, telegramId]);
  await tursoQuery('INSERT INTO bot_opens (telegram_id, first_name, opened_at) VALUES (?, ?, ?)', [telegramId, firstName || '', now]);
}

async function trackAttempt(telegramId, testId, testTitle, score, maxScore, accuracy, correct, wrong) {
  if (!telegramId) return;
  const now = new Date().toISOString();
  await tursoQuery('INSERT INTO attempts (telegram_id, test_id, test_title, score, max_score, accuracy, correct, wrong, attempted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [telegramId, testId, testTitle, score, maxScore, accuracy, correct, wrong, now]);
  await tursoQuery('UPDATE users SET last_active = ? WHERE telegram_id = ?', [now, telegramId]);
}

async function updateChannelMember(telegramId, isMember) {
  if (!telegramId) return;
  await tursoQuery('UPDATE users SET channel_member = ? WHERE telegram_id = ?', [isMember ? 1 : 0, telegramId]);
}

async function getAllData() {
  if (!TURSO_API_KEY) return { ok: false, error: 'TURSO_API_KEY not set' };
  await initDb();
  const usersR = await tursoQuery('SELECT * FROM users ORDER BY last_active DESC');
  const opensR = await tursoQuery('SELECT * FROM bot_opens ORDER BY opened_at DESC LIMIT 500');
  const attemptsR = await tursoQuery('SELECT * FROM attempts ORDER BY attempted_at DESC LIMIT 500');
  if (!usersR.ok) return { ok: false, error: 'users query failed: ' + usersR.error };
  if (!opensR.ok) return { ok: false, error: 'opens query failed: ' + opensR.error };
  if (!attemptsR.ok) return { ok: false, error: 'attempts query failed: ' + attemptsR.error };
  const users = (usersR.data && usersR.data.results) || [];
  const opens = (opensR.data && opensR.data.results) || [];
  const attempts = (attemptsR.data && attemptsR.data.results) || [];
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
        await initDb();
        await trackBotOpen(String(body.telegram_id || ''), body.first_name || '', body.username || '');
        return json(200, { ok: true });
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }
    // POST /api/d1/track-attempt  { telegram_id, test_id, test_title, score, max_score, accuracy, correct, wrong }
    if (url.pathname === '/api/d1/track-attempt' && request.method === 'POST') {
      try {
        const body = await request.json();
        await initDb();
        await trackAttempt(String(body.telegram_id || ''), String(body.test_id || ''), String(body.test_title || ''),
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
        await initDb();
        await updateChannelMember(String(body.telegram_id || ''), !!body.is_member);
        return json(200, { ok: true });
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }
    // GET /api/d1/data  -> all captured data (users, opens, attempts, stats)
    if (url.pathname === '/api/d1/data' && request.method === 'GET') {
      try {
        return await getAllData();
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }

    if (url.pathname === '/api/ping') {
      return json(200, { ok: true, mode: 'cloudflare_worker' });
    }
    // Serve app static files (index.html, catalog.json, sw.js, etc.)
    // This makes the app available at the worker URL directly (no GitHub Pages needed)
    if (!url.pathname.startsWith('/api/') && url.pathname !== '/') {
      // Don't intercept /api/ routes
    }
    if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/catalog.json' || url.pathname === '/manifest.json' || url.pathname === '/sw.js') {
      return handleAppFile(env, url);
    }
    if (url.pathname === '/api/gh-file' && request.method === 'GET') {
      return handleGitHubFile(env, url);
    }
    if (url.pathname === '/api/d1/health') {
      if (!TURSO_API_KEY) return json(200, { ok: false, error: 'TURSO_API_KEY not set' });
      try {
        const r = await tursoQuery('SELECT 1');
        if (r.ok) return json(200, { ok: true, turso: 'connected', marker: 'turso-v1' });
        return json(200, { ok: false, error: r.error });
      } catch (e) {
        return json(200, { ok: false, error: String(e) });
      }
    }
    return json(404, { ok: false, error: 'Unknown route' });
  },
};
