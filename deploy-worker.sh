#!/usr/bin/env bash
# ============================================================================
# Testphile Leaderboard Worker — one-command deploy to Cloudflare Workers
# ============================================================================
# Usage:   bash deploy-worker.sh
#
# It will:
#   1. Check wrangler is available
#   2. Log you in to Cloudflare (opens browser — do this ONCE, you only)
#   3. Create the LEADERBOARD KV namespace (if it does not exist yet)
#   4. Paste the real KV id into wrangler.toml
#   5. Optionally set the Telegram bot token for channel gating
#   6. Deploy the worker
#   7. Print your worker URL
#
# After it finishes, paste the printed worker URL into the Testphile app's
# Admin Panel -> "Leaderboard API Base" field.
# ============================================================================
set -e
cd "$(dirname "$0")"

WRANGLER="./node_modules/.bin/wrangler"
if [ ! -x "$WRANGLER" ]; then
  echo "▶ wrangler nahi mila — installing..."
  npm install wrangler --no-save
  WRANGLER="./node_modules/.bin/wrangler"
fi

echo "▶ Cloudflare login (browser khulega, ek baar karna hai)..."
"$WRANGLER" login

echo "▶ LEADERBOARD KV namespace create kar raha hai..."
# Try to create; if it already exists, reuse the id.
KV_ID=$("$WRANGLER" kv namespace create LEADERBOARD --json 2>/dev/null | \
        python3 -c "import sys,json; print(json.load(sys.stdin).get('id',''))" 2>/dev/null || true)
if [ -z "$KV_ID" ]; then
  echo "  Namespace pehle se exist karta hai — existing id lookup kar raha hai..."
  KV_ID=$("$WRANGLER" kv namespace list --json 2>/dev/null | \
          python3 -c "import sys,json; d=json.load(sys.stdin); print(next((x['id'] for x in d if x.get('title')=='LEADERBOARD'),''))" 2>/dev/null || true)
fi

if [ -z "$KV_ID" ]; then
  echo "❌ KV namespace id nahi mila. Manually create karein: wrangler kv namespace create LEADERBOARD"
  exit 1
fi
echo "  ✓ KV namespace id: $KV_ID"

# Paste real id into wrangler.toml (replace both id + preview_id lines)
python3 - "$KV_ID" <<'PY'
import sys, re, pathlib
pid = sys.argv[1]
p = pathlib.Path("wrangler.toml")
t = p.read_text()
t = re.sub(r'id\s*=\s*"LEADERBOARD".*', f'id = "{pid}"', t)
t = re.sub(r'preview_id\s*=\s*"LEADERBOARD".*', f'preview_id = "{pid}"', t)
p.write_text(t)
print(f"  ✓ wrangler.toml updated -> id = {pid}")
PY

echo "▶ Telegram bot token set karein? (channel gating ke liye)"
read -r -p "  Bot token dalein ya skip? (y/N): " SET_TOKEN
if [ "$SET_TOKEN" = "y" ] || [ "$SET_TOKEN" = "Y" ]; then
  read -r -s -p "  TELEGRAM_BOT_TOKEN: " TOKEN
  echo ""
  "$WRANGLER" secret put TELEGRAM_BOT_TOKEN <<< "$TOKEN"
  echo "  ✓ Bot token set ho gaya."
else
  echo "  Skip kiya — gating graceful-disable hogi (test khul jayega)."
fi

echo "▶ Worker deploy kar raha hai..."
"$WRANGLER" deploy

echo ""
echo "================================================================="
echo "✅ Deploy complete!"
echo "Your worker URL:"
echo "  https://testphile-leaderboard.<your-subdomain>.workers.dev"
echo ""
echo "Ye URL copy karein aur Testphile app ke Admin Panel se"
echo "'Leaderboard API Base' field mein paste karein."
echo "================================================================="
