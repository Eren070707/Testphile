/**
 * Testphile Leaderboard + Channel-Membership Worker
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
    if (url.pathname === '/api/ping') {
      return json(200, { ok: true, mode: 'cloudflare_worker' });
    }

    return json(404, { ok: false, error: 'Unknown route' });
  },
};
