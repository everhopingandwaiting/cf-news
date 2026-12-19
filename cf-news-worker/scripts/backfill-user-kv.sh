#!/usr/bin/env bash
# 把 users 全表回填到 KV（user:{email}），供登录在 D1 日读配额耗尽时绕开 D1。
#
# 为什么存在：2026-11-30 / 12-02 D1 免费档日读 5M 行配额连续打满，`users WHERE email`
# 被 7500 拒绝 → 登录 500。findUser 已改为 KV 优先，但 KV 只在缓存命中/注册时写入，
# 存量账号需要一次性回填。必须在 00:00 UTC 配额重置后运行，否则 D1 读全被拒。
#
# 用法（00:00 UTC 后）：docker run --rm --env-file cf-news-worker/.env \
#   -v $(pwd)/cf-news-worker:/app cf-news-worker bash scripts/backfill-user-kv.sh
set -euo pipefail

cd "$(dirname "$0")/.."

: "${CF_API_TOKEN:?CF_API_TOKEN 必须设置}"
: "${D1_DATABASE_ID:?D1_DATABASE_ID 必须设置}"
: "${KV_NAMESPACE_ID:?KV_NAMESPACE_ID 必须设置}"
CF_ACCOUNT_ID="${CF_ACCOUNT_ID:-d9ceb93b7cc6ceb6ed29240be5a1529e}"

python3 - <<'PY'
import json, os, ssl, sys, urllib.request, urllib.error, time

ctx = ssl.create_default_context()
tok = os.environ['CF_API_TOKEN']
acct = os.environ['CF_ACCOUNT_ID']
db = os.environ['D1_DATABASE_ID']
ns = os.environ['KV_NAMESPACE_ID']

def d1(sql):
    url = f'https://api.cloudflare.com/client/v4/accounts/{acct}/d1/database/{db}/query'
    req = urllib.request.Request(url, data=json.dumps({'sql': sql}).encode(),
        headers={'Authorization': f'Bearer {tok}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=20, context=ctx) as r:
        return json.loads(r.read().decode())

def kv_put(key, value):
    url = f'https://api.cloudflare.com/client/v4/accounts/{acct}/storage/kv/namespaces/{ns}/values/{urllib.parse.quote(key, safe="")}'
    req = urllib.request.Request(url, data=json.dumps(value).encode(), method='PUT',
        headers={'Authorization': f'Bearer {tok}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=20, context=ctx) as r:
        assert r.status in (200, 201), f'KV PUT {r.status}'

import urllib.parse

users = []
for i in range(1, 501):
    try:
        d = d1(f"SELECT id,email,password_hash,username,role,created_at,updated_at FROM users WHERE id = {i}")
        rows = (d.get('result') or [{}])[0].get('results', [])
    except urllib.error.HTTPError as e:
        if e.code == 400 and '7500' in e.read().decode():
            print('!! D1 读配额仍被拒（7500）—— 必须在 00:00 UTC 重置后运行', file=sys.stderr)
            sys.exit(1)
        raise
    if not rows:
        break
    users.append(rows[0])
    time.sleep(0.02)

print(f'users 读到 {len(users)} 行')
if not users:
    sys.exit(1)

for u in users:
    kv_put(f"user:{u['email'].lower().strip()}", u)
print(f'已回填 {len(users)} 个账号到 KV（user:{{email}}）')
PY
