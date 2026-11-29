import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildTestApp, request } from '../helpers';
import { resetDb } from '../../db';
import { normalizeCode } from '../../durable-objects/secretRoom';

// 注册走 PBKDF2，容器负载高时会超过默认 5s
vi.setConfig({ testTimeout: 20_000 });

let app: ReturnType<typeof buildTestApp>['app'];
let db: ReturnType<typeof buildTestApp>['db'];
let archive: ReturnType<typeof buildTestApp>['archive'];

const CIPHER = { salt: 'c2FsdA==', iv: 'aXY=', ct: 'Y2lwaGVy' };

let cachedToken = '';
async function register() {
  if (cachedToken) return cachedToken;
  const { body } = await request(app, db, '/api/auth/register', {
    method: 'POST',
    body: { email: 'clip@example.com', password: 'password123' },
  });
  cachedToken = body.token as string;
  return cachedToken;
}

const ARTICLE_HTML = `<!doctype html><html><head><title>Cloudflare 发布新运行时</title></head>
<body><article><h1>Cloudflare 发布新运行时</h1><p>${'Cloudflare 今天发布了新的运行时能力，重点改善了冷启动和内存限制，开发者可以直接在边缘处理更重的任务。'.repeat(4)}</p></article></body></html>`;

beforeEach(() => {
  resetDb();
  vi.stubGlobal('caches', { default: { match: async () => null, put: async () => {}, delete: async () => {} } });
  const built = buildTestApp();
  app = built.app;
  db = built.db;
  archive = built.archive;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Clipboard API - 一次性取件码', () => {
  it('未认证返回 401', async () => {
    const put = await request(app, db, '/api/clipboard/secret', { method: 'POST', body: { payload: CIPHER } });
    expect(put.status).toBe(401);
    const take = await request(app, db, '/api/clipboard/secret/take', { method: 'POST', body: { code: 'ABCD-EFGH' } });
    expect(take.status).toBe(401);
  });

  it('生成取件码后可被取走一次，第二次 404', async () => {
    const token = await register();
    const headers = { Authorization: `Bearer ${token}` };
    const put = await request(app, db, '/api/clipboard/secret', {
      method: 'POST', headers, body: { payload: CIPHER, hint: '会议记录' },
    });
    expect(put.status).toBe(200);
    expect(put.body.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const take = await request(app, db, '/api/clipboard/secret/take', {
      method: 'POST', headers, body: { code: normalizeCode(put.body.code) },
    });
    expect(take.status).toBe(200);
    expect(take.body.payload).toEqual(CIPHER);
    expect(take.body.hint).toBe('会议记录');

    const again = await request(app, db, '/api/clipboard/secret/take', {
      method: 'POST', headers, body: { code: put.body.code },
    });
    expect(again.status).toBe(404);
  });

  it('取件码不存在时 404，格式错误时 400', async () => {
    const token = await register();
    const headers = { Authorization: `Bearer ${token}` };
    expect((await request(app, db, '/api/clipboard/secret/take', { method: 'POST', headers, body: { code: 'ZZZZ-ZZZZ' } })).status).toBe(404);
    expect((await request(app, db, '/api/clipboard/secret/take', { method: 'POST', headers, body: { code: 'AB' } })).status).toBe(400);
  });
});

describe('Clipboard API - 扫码配对', () => {
  it('签发 10 分钟 token 并给出扫码链接', async () => {
    const token = await register();
    const res = await request(app, db, '/api/clipboard/pair', {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.body.url).toContain('/#clipjoin=');
    expect(res.body.token).toBeTruthy();
    expect(res.body.expiresAt - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(res.body.expiresAt - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 2000);
  });

  it('未认证返回 401', async () => {
    const res = await request(app, db, '/api/clipboard/pair', { method: 'POST' });
    expect(res.status).toBe(401);
  });
});

describe('Clipboard API - 链接解读', () => {
  beforeEach(async () => {
    // schema + migrations 已带 providers/provider_models 种子；只把链路钉到 cloudflare（走 env.AI mock）
    await db.exec("INSERT INTO app_config (key, value) VALUES ('provider_order','cloudflare') ON CONFLICT(key) DO UPDATE SET value='cloudflare'");
  });

  it('抓正文 → AI 摘要 → 站内相关新闻，并缓存 6 小时', async () => {
    await db.seed('news_items', [{
      title: 'Cloudflare 边缘运行时更新解读', url: 'https://news.example.com/a', published_at: '2026-11-27T10:00:00Z',
      description: '摘要', content: '正文', source_id: 1, category: 'tech',
    }]);
    const token = await register();
    const headers = { Authorization: `Bearer ${token}` };
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      if (String(input).includes('example.com/post')) return new Response(ARTICLE_HTML, { status: 200, headers: { 'content-type': 'text/html' } });
      throw new Error(`unexpected fetch ${input}`);
    }));

    const res = await request(app, db, '/api/clipboard/link-insight', {
      method: 'POST', headers, body: { url: 'https://example.com/post/1' },
    });
    // callAI 走 MOCK_ENV.AI.run（helpers 已 mock），断言业务契约而非实现
    expect(res.status).toBe(200);
    expect(res.body.title).toContain('Cloudflare');
    expect(typeof res.body.summary).toBe('string');
    expect(res.body.cached).toBe(false);
    expect(res.body.related.map((r: any) => r.title)).toContain('Cloudflare 边缘运行时更新解读');

    // 第二次命中 6h 缓存：fetch 会抛错，所以能返回就说明没重新抓
    const cached = await request(app, db, '/api/clipboard/link-insight', {
      method: 'POST', headers, body: { url: 'https://example.com/post/1' },
    });
    expect(cached.status).toBe(200);
    expect(cached.body.cached).toBe(true);
    expect(cached.body.summary).toBe(res.body.summary);
  });

  it('非法链接 400，抓不到正文 422', async () => {
    const token = await register();
    const headers = { Authorization: `Bearer ${token}` };
    expect((await request(app, db, '/api/clipboard/link-insight', { method: 'POST', headers, body: { url: 'javascript:alert(1)' } })).status).toBe(400);

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html><body>too short</body></html>', { status: 200 })));
    expect((await request(app, db, '/api/clipboard/link-insight', { method: 'POST', headers, body: { url: 'https://example.com/empty' } })).status).toBe(422);
  });

  it('未认证返回 401', async () => {
    const res = await request(app, db, '/api/clipboard/link-insight', { method: 'POST', body: { url: 'https://example.com/post/1' } });
    expect(res.status).toBe(401);
  });
});
