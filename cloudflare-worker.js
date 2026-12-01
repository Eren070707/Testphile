/**
 * Testphile Leaderboard + Channel-Membership Worker
 * ------------------------------------------------------------------
 * FREE server on Cloudflare Workers. Serves the two APIs the Testphile
 * mini app needs (GitHub Pages has no backend, so these go here):
 *
 *   GET  /api/leaderboard              -> sorted cross-student leaderboard
 *   POST /api/leaderboard              -> upsert a student's best score
 *   GET  /api/channel-member?user_id=&channel=  -> Telegram membership check
 *
 * Storage: Cloudflare KV (LEADERBOARD namespace). Persists across the
 * free tier. One entry per userId (best score kept).
 *
 * SETUP (2 min, fully free, no credit card):
 *   1. npm i -g wrangler   (or use the online editor at cloudflare.com)
 *   2. Create a KV namespace:  wrangler kv namespace create LEADERBOARD
 *      -> copy the returned id into the KV_NAMESPACE_ID below (or wrangler.toml)
 *   3. Set the Telegram bot token secret:
 *        wrangler secret put TELEGRAM_BOT_TOKEN
 *   4. deploy:  wrangler deploy
 *   5. In the app Admin Panel set "Leaderboard API Base" to your worker URL,
 *      e.g. https://testphile-leaderboard.<your-subdomain>.workers.dev
 */

const KV_NAMESPACE_ID = 'LEADERBOARD'; // <- paste your wrangler kv namespace id here

const KV_KEY_ENTRIES = 'leaderboard:entries'; // JSON object: { userId: entry }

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

async function getEntries(kv) {
  const raw = await kv.get(KV_KEY_ENTRIES, 'json');
  return raw && typeof raw === 'object' ? raw : {};
}

async function putEntries(kv, entries) {
  await kv.put(KV_KEY_ENTRIES, JSON.stringify(entries));
}

function sanitizeName(name) {
  return String(name || 'Student').replace(/[<>]/g, '').slice(0, 40);
}

async function handleLeaderboardGet(kv) {
  const entries = await getEntries(kv);
  const list = Object.values(entries).sort(
    (a, b) => (b.score || 0) - (a.score || 0) || (b.accuracy || 0) - (a.accuracy || 0)
  );
  return json(200, { ok: true, entries: list });
}

async function handleLeaderboardPost(kv, body) {
  const userId = String(body.userId || '').trim();
  if (!userId || userId.length > 80) {
    return json(400, { ok: false, error: 'Invalid userId' });
  }
  const name = sanitizeName(body.name);
  let score = Number(body.score) || 0;
  let accuracy = Number(body.accuracy) || 0;
  let testsDone = Number(body.testsDone) || 0;

  const entries = await getEntries(kv);
  const prev = entries[userId] || {};
  const prevBest = Number(prev.score) || 0;

  // Keep the best score per student (leaderboard tracks best attempt)
  const kept = score >= prevBest ? score : prevBest;
  entries[userId] = {
    userId,
    name,
    score: kept,
    accuracy: score >= prevBest ? accuracy : prev.accuracy || accuracy,
    testsDone: Math.max(testsDone, Number(prev.testsDone) || 0),
    updatedAt: Date.now(),
  };
  await putEntries(kv, entries);
  return json(200, { ok: true, entry: entries[userId] });
}

async function handleChannelMember(env, url) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const userId = url.searchParams.get('user_id') || '';
  const channel = (url.searchParams.get('channel') || 'Testphile').replace(/^@/, '');

  if (!token) {
    // No bot token configured -> graceful degrade (no gating)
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
      return json(200, { ok: true, isMember: false, reason: data.description || 'not_member' });
    }
    const status = (data.result || {}).status;
    const isMember = ['creator', 'administrator', 'member', 'restricted'].includes(status);
    return json(200, { ok: true, isMember });
  } catch (e) {
    return json(200, { ok: false, error: String(e) });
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
      return json(500, { ok: false, error: 'KV namespace not bound (set KV_NAMESPACE_ID / wrangler.toml)' });
    }

    if (url.pathname === '/api/leaderboard' && request.method === 'GET') {
      return handleLeaderboardGet(kv);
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
