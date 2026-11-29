import { describe, it, expect, beforeAll, vi } from 'vitest';
import { buildTestApp, request } from '../helpers';

let app: ReturnType<typeof buildTestApp>['app'];
let db: ReturnType<typeof buildTestApp>['db'];
let adminToken: string;

async function makeToken(overrides: Record<string, any> = {}): Promise<string> {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({
    sub: 1, email: 'admin@test.com', role: 'admin',
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  }));
  const message = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode('test-jwt-secret'),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = btoa(String.fromCharCode(...new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)),
  )));
  return `${message}.${sig}`;
}

beforeAll(async () => {
  vi.stubGlobal('caches', { default: { match: async () => null, put: async () => {}, delete: async () => {} } });
  vi.stubGlobal('fetch', async () => new Response('<rss><channel><item><title>One</title></item></channel></rss>', {
    status: 200,
    headers: { 'Content-Type': 'application/rss+xml' },
  }));
  const built = buildTestApp();
  app = built.app;
  db = built.db;
  adminToken = await makeToken();
});

describe('Admin API - Auth boundary', () => {
  it('returns 401 without auth header', async () => {
    const { status } = await request(app, db, '/api/admin/sources');
    expect(status).toBe(401);
  });

  it('returns 403 for non-admin token', async () => {
    const userToken = await makeToken({ role: 'user' });
    const { status } = await request(app, db, '/api/admin/sources', {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(status).toBe(403);
  });

  it('returns 403 for non-admin POST', async () => {
    const userToken = await makeToken({ role: 'user' });
    const { status } = await request(app, db, '/api/admin/sources', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
      body: { name: 'ShouldFail', feed_url: 'https://x' },
    });
    expect(status).toBe(403);
  });
});

describe('Admin API - Entity backfill', () => {
  it('POST /api/admin/backfill-entities - returns 401 without auth header', async () => {
    const { status } = await request(app, db, '/api/admin/backfill-entities', { method: 'POST' });
    expect(status).toBe(401);
  });

  it('POST /api/admin/backfill-entities - returns 403 for non-admin token', async () => {
    const userToken = await makeToken({ role: 'user' });
    const { status } = await request(app, db, '/api/admin/backfill-entities', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(status).toBe(403);
  });

  it('POST /api/admin/backfill-entities - returns 200 for admin', async () => {
    await db.seed('news_sources', [
      { id: 78, name: 'Backfill Source', feed_url: 'https://backfill/rss', category: 'news', language: 'en' },
    ]);
    await db.seed('news_items', [
      { id: 300, source_id: 78, title: 'Backfill me', url: 'https://backfill/300', description: 'A substantial description for entity extraction.', content: 'Full article content with organizations and people mentioned.', is_deleted: 0 },
    ]);

    const { status, body } = await request(app, db, '/api/admin/backfill-entities', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });
});

describe('Admin API - Sources CRUD', () => {
  it('GET /api/admin/sources - returns sources list', async () => {
    await db.seed('news_sources', [{ id: 1, name: 'Src1', feed_url: 'https://rss', category: 'tech', language: 'en', sort_order: 1, last_fetched_at: '2024-01-01 00:00:00', last_fetched_count: 5 }]);
    const { status, body } = await request(app, db, '/api/admin/sources', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.sources.length).toBeGreaterThanOrEqual(1);
    expect(body.sources[0].name).toBe('Src1');
    expect(body.sources[0].last_fetched_count).toBe(5);
    expect(typeof body.sources[0].today_count).toBe('number');
    expect(typeof body.overall_today_count).toBe('number');
    expect(typeof body.overall_today_last_count).toBe('number');
  });

  it('GET /api/admin/sources - returns overall stats', async () => {
    await db.seed('news_sources', [
      { id: 10, name: 'OverallSrc1', feed_url: 'https://overall1/rss', category: 'news', language: 'en', sort_order: 1, last_fetched_at: '2024-01-01 00:00:00', last_fetched_count: 10 },
      { id: 11, name: 'OverallSrc2', feed_url: 'https://overall2/rss', category: 'tech', language: 'zh', sort_order: 2, last_fetched_at: '2024-01-01 00:00:00', last_fetched_count: 20 },
    ]);
    const { status, body } = await request(app, db, '/api/admin/sources', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.overall_today_last_count).toBe(35);
  });

  it('POST /api/admin/sources - creates a source', async () => {
    const { status, body } = await request(app, db, '/api/admin/sources', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: 'NewSrc', feed_url: 'https://new/rss', category: 'news' },
    });
    expect(status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.id).toBeGreaterThan(0);
  });

  it('POST /api/admin/sources - validates required fields', async () => {
    const { status } = await request(app, db, '/api/admin/sources', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: 'Incomplete' },
    });
    expect(status).toBe(400);
  });

  it('DELETE /api/admin/sources/:id - deletes a source', async () => {
    await db.seed('news_sources', [{ id: 99, name: 'DelSrc', feed_url: 'https://del/rss', category: 'news', language: 'en' }]);
    const { status, body } = await request(app, db, '/api/admin/sources/99', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });
});

describe('Admin API - Advanced operations', () => {
  it('PUT /api/admin/sources/:id - updates a source', async () => {
    await db.seed('news_sources', [{ id: 50, name: 'OldName', feed_url: 'https://old/rss', category: 'news', language: 'en', sort_order: 5 }]);
    const { status, body } = await request(app, db, '/api/admin/sources/50', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: 'NewName', feed_url: 'https://new/rss', category: 'tech', language: 'zh', enabled: true, sort_order: 1 },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it('PUT /api/admin/sources/:id - 只改 name 时不重置 enabled/sort_order', async () => {
    await db.seed('news_sources', [{ id: 51, name: 'Kept', feed_url: 'https://kept/rss', category: 'news', language: 'en', enabled: 0, sort_order: 42 }]);
    const { status } = await request(app, db, '/api/admin/sources/51', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { name: 'Renamed' },
    });
    expect(status).toBe(200);

    const { body } = await request(app, db, '/api/admin/sources', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const src = body.sources.find((s: any) => s.id === 51);
    // 未传的字段必须保持原值（尤其 enabled=0，不能被默认成 1 重新启用）
    expect(src).toMatchObject({ name: 'Renamed', feed_url: 'https://kept/rss', enabled: 0, sort_order: 42 });
  });

  it('POST /api/admin/sources/dedup - deduplicates sources', async () => {
    await db.seed('news_sources', [
      { id: 60, name: 'Keep', feed_url: 'https://dup/rss', category: 'news', language: 'en', sort_order: 1 },
      { id: 61, name: 'Dup', feed_url: 'https://dup/rss', category: 'news', language: 'en', sort_order: 2 },
      { id: 62, name: 'Dup2', feed_url: 'https://dup/rss', category: 'news', language: 'en', sort_order: 3 },
    ]);
    const { status, body } = await request(app, db, '/api/admin/sources/dedup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.deleted).toBe(3);
  });

  it('POST /api/admin/sources/:id/test - returns feed diagnostics', async () => {
    await db.seed('news_sources', [{ id: 70, name: 'Testable', feed_url: 'https://feed/test.xml', category: 'news', language: 'en' }]);
    const { status, body } = await request(app, db, '/api/admin/sources/70/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.items).toBe(1);
    expect(body.feed_type).toBe('RSS');
  });

  it('POST /api/admin/sources/:id/test - returns 404 for missing source', async () => {
    const { status } = await request(app, db, '/api/admin/sources/999999/test', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(404);
  });

  it('GET /api/admin/debug/fetch - validates url', async () => {
    const { status, body } = await request(app, db, '/api/admin/debug/fetch?url=ftp://example.com', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(400);
    expect(body.error).toContain('Only');
  });

  it('GET /api/admin/debug/fetch - returns fetch diagnostics', async () => {
    const { status, body } = await request(app, db, '/api/admin/debug/fetch?url=https://feed/test.xml', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.status).toBe(200);
    expect(body.item_count).toBe(1);
  });

  it('POST /api/admin/rebuild-index - starts background rebuild', async () => {
    const { status, body } = await request(app, db, '/api/admin/rebuild-index', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it('POST /api/admin/backfill-vectors - starts background backfill', async () => {
    const { status, body } = await request(app, db, '/api/admin/backfill-vectors', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });

  it('POST /api/admin/refresh-models - returns 401 without auth header', async () => {
    const { status } = await request(app, db, '/api/admin/refresh-models', { method: 'POST' });
    expect(status).toBe(401);
  });

  it('POST /api/admin/refresh-models - returns 403 for non-admin token', async () => {
    const userToken = await makeToken({ role: 'user' });
    const { status } = await request(app, db, '/api/admin/refresh-models', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(status).toBe(403);
  });

  it('POST /api/admin/refresh-models - starts model refresh for admin', async () => {
    const { status, body } = await request(app, db, '/api/admin/refresh-models', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
  });
});

describe('Admin API - 冷热归档驱逐', () => {
  // 该端点会删主库数据，必须与其它 admin 端点同规格鉴权
  it('POST /api/admin/archive/evict - returns 401 without auth header', async () => {
    const { status } = await request(app, db, '/api/admin/archive/evict', { method: 'POST' });
    expect(status).toBe(401);
  });

  it('POST /api/admin/archive/evict - returns 403 for non-admin token', async () => {
    const userToken = await makeToken({ role: 'user' });
    const { status } = await request(app, db, '/api/admin/archive/evict', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(status).toBe(403);
  });

  it('POST /api/admin/archive/evict - 回传迁移结果与归档库存（运维据此判断是否补跑）', async () => {
    const built = buildTestApp();
    await built.db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('archive.enabled', '1')").run();
    await built.db.seed('news_items', [
      { id: 900, source_id: 1, title: 'Manual evict', url: 'https://old/900', category: 'tech', created_at: '2026-01-06 00:00:00', is_deleted: 0 },
    ]);
    const { status, body } = await request(built.app, built.db, '/api/admin/archive/evict', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.moved).toBe(1);
    expect(body.error).toBeUndefined();
    expect(body.archiveItems).toBe(1);
  });

  it('POST /api/admin/sources/:id/fetch - 回传本次入库拆解', async () => {
    await db.seed('news_sources', [{ id: 88, name: 'StatsSrc', feed_url: 'https://stats/rss', category: 'news', language: 'en' }]);
    const { status, body } = await request(app, db, '/api/admin/sources/88/fetch', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    // 桩 feed 的 item 缺 link → 解析出 0 条：能区分"抓到了但没存"与"根本没抓到"
    expect(body.stats).toMatchObject({
      items: 0, saved: 0, skippedDedup: 0, skippedArchived: 0, failed: 0,
    });
    expect(typeof body.stats.at).toBe('string');
  });

  it('GET /api/admin/sources - 带出最近一次抓取拆解', async () => {
    const { status, body } = await request(app, db, '/api/admin/sources', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    const src = body.sources.find((s: any) => s.id === 88);
    expect(src.last_fetch).toMatchObject({ items: 0, saved: 0 });
    expect(typeof src.last_fetch.at).toBe('string');
  });

  it('GET /api/admin/sources - 从未抓取过的源 last_fetch 为 null', async () => {
    await db.seed('news_sources', [{ id: 89, name: 'NeverRan', feed_url: 'https://never/rss', category: 'news', language: 'en' }]);
    const { body } = await request(app, db, '/api/admin/sources', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(body.sources.find((s: any) => s.id === 89).last_fetch).toBeNull();
  });

  it('POST /api/admin/archive/evict - 失败时 success=false 且回传 error', async () => {
    const built = buildTestApp();
    await built.db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES ('archive.enabled', '1')").run();
    await built.db.seed('news_items', [
      { id: 901, source_id: 1, title: 'Broken archive', url: 'https://old/901', category: 'tech', created_at: '2026-01-07 00:00:00', is_deleted: 0 },
    ]);
    await built.archive.prepare('DROP TABLE news_items').run();
    const { status, body } = await request(built.app, built.db, '/api/admin/archive/evict', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBeTruthy();
  });
});
