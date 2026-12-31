import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MockD1 } from '../mock-d1';
import { resetDb } from '../../db';
import { generatePendingSummaries, generateBatchSummariesForNews, __resetD1WriteCircuit } from '../../services/summarizer';
import type { Bindings } from '../../types';

// Mock the two external boundaries so the cron path runs fully offline:
//  - fetchRichArticleContent: short-article enrichment (real fetch would hit network)
//  - callAI: batch summary generation (real AI provider would hit network)
const fetchRichMock = vi.hoisted(() => vi.fn());
const callAIMock = vi.hoisted(() => vi.fn());

vi.mock('../../services/contentFetcher', () => ({
  fetchRichArticleContent: fetchRichMock,
}));
vi.mock('../../services/aiProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiProvider')>();
  return { ...actual, callAI: callAIMock };
});

import { callAI } from '../../services/aiProvider';

// setCache 走 mock 以便注入 D1 日写配额 7500 拒绝（探针熔断用例）
const setCacheMock = vi.hoisted(() => vi.fn());
const setCacheReal = vi.hoisted(() => ({ impl: null as null | ((...a: any[]) => Promise<void>) }));
vi.mock('../../services/cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/cache')>();
  setCacheReal.impl = actual.setCache;
  return { ...actual, setCache: setCacheMock };
});

let db: MockD1;

function makeEnv(overrides: Record<string, any> = {}): Bindings {
  return {
    DB: db,
    AI: { run: async () => ({ response: 'mock ai' }) },
    ...overrides,
  } as unknown as Bindings;
}

async function seedNewsItem(overrides: Record<string, any>) {
  await db.seed('news_items', [{
    source_id: 1,
    title: 't',
    url: 'https://example.com/short',
    content: null,
    description: null,
    created_at: new Date().toISOString(),
    ...overrides,
  }]);
}

describe('generatePendingSummaries filtering', () => {
  beforeEach(() => {
    __resetD1WriteCircuit();
    resetDb();
    db = new MockD1();
    fetchRichMock.mockReset();
    callAIMock.mockReset();
    setCacheMock.mockReset().mockImplementation(((...args: any[]) => setCacheReal.impl!(...args)) as any);
    // default callAI returns a valid batch result for any article count
    callAIMock.mockImplementation(async (_env: any, _prompt: string, _opts?: any) => {
      return JSON.stringify([{ summary: '摘要' }]);
    });
    // default enrichment returns nothing (source not enriched)
    fetchRichMock.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('enriches only short articles (<300 chars each) and keeps them out of the batch', async () => {
    // short article needing enrichment
    await seedNewsItem({ title: 'short', url: 'https://example.com/short', content: 'x'.repeat(50), description: null });
    fetchRichMock.mockResolvedValue({ html: '<p>full</p>', text: 'full content '.repeat(40) });

    await generatePendingSummaries(makeEnv());

    // Only one short item was enriched via fetch
    expect(fetchRichMock).toHaveBeenCalledTimes(1);

    // The enriched item should have its content updated in the DB
    // (content holds rich.html; description holds rich.text — see summarizer enrichment)
    const { results: rows } = await db.prepare('SELECT id, content, description FROM news_items').all();
    expect(rows.length).toBe(1);
    expect(rows[0].content).toContain('<p>full</p>');
    expect(rows[0].description).toContain('full content');

    // callAI (batch path) must NOT be called for the short article — after enrichment
    // it is no longer "pending" (no summary row) but still <300 was the point: it was handled by enrichment.
    // With only a short article present, there are no >=300 items, so no batch call.
    expect(callAI).not.toHaveBeenCalled();
  });

  it('passes only >=300-char articles into the batch path', async () => {
    // short article (enrichment target, enriches to >=300 as well — but it's separate)
    await seedNewsItem({ title: 'short', url: 'https://example.com/short', content: 'x'.repeat(50), description: null });
    // long article that qualifies for batch
    await seedNewsItem({ title: 'long', url: 'https://example.com/long', content: 'y'.repeat(400), description: null });

    fetchRichMock.mockResolvedValue(null); // enrichment does not enrich

    await generatePendingSummaries(makeEnv());

    // The long article should go through callAI (batch), the short one only through enrichment attempt.
    expect(fetchRichMock).toHaveBeenCalledTimes(1);
    expect(callAI).toHaveBeenCalled();
  });

  it('splits pending items into 10-article batches, each with a 90s timeout', async () => {
    // 2026-12-30：30 篇批次在慢速免费模型（~28 token/s）上全部 30s 超时 → 摘要覆盖率 7.7%
    await db.exec("INSERT OR REPLACE INTO app_config (key, value) VALUES ('provider_order', 'testprov')");
    await db.seed('provider_models', [
      { provider: 'testprov', model_id: 'slow-free-model', score: 90, enabled: 1, type: 'text', context_size: 131072, max_output: 4096 },
    ]);
    await db.seed('news_items', Array.from({ length: 23 }, (_, i) => ({
      source_id: 1, title: `t${i}`, url: `https://example.com/${i}`,
      content: 'y'.repeat(400), description: null, created_at: new Date().toISOString(),
    })));
    callAIMock.mockImplementation(async (_env: any, _prompt: string, opts?: any) =>
      JSON.stringify(Array.from({ length: (opts?.max_tokens ?? 120) / 120 }, () => ({ summary: '这是一段足够长的测试摘要文字。' }))));

    await generatePendingSummaries(makeEnv({ NEWS_QUEUE: { send: async () => {} } }));

    expect(callAIMock.mock.calls.map(c => [c[2].max_tokens, c[2].timeout_ms]))
      .toEqual([[1200, 90000], [1200, 90000], [360, 90000]]);
    const { results: done } = await db.prepare('SELECT COUNT(*) AS n FROM news_summaries').all<any>();
    expect(done[0].n).toBe(23);
  });

  it('skips the enrichment scan when the KV 15-minute throttle is fresh', async () => {
    await seedNewsItem({ title: 'short', url: 'https://example.com/short', content: 'x'.repeat(50), description: null });
    const kv = {
      // 按 key 区分：quota 熔断 key 不存在（未熔断），enrich 门控 key 刚写过
      get: async (key: string) => (key === 'summarizer:enrich:last_run' ? String(Date.now()) : null),
      put: async () => {},
    };

    await generatePendingSummaries(makeEnv({ KV: kv }));

    expect(fetchRichMock).not.toHaveBeenCalled();
  });

  it('runs the enrichment scan and refreshes the KV timestamp when the throttle is stale', async () => {
    await seedNewsItem({ title: 'short', url: 'https://example.com/short', content: 'x'.repeat(50), description: null });
    const put = vi.fn(async () => {});
    const kv = {
      get: async (key: string) =>
        key === 'summarizer:enrich:last_run' ? String(Date.now() - 16 * 60 * 1000) : null, // 超过 15 分钟 → 到期
      put,
    };

    await generatePendingSummaries(makeEnv({ KV: kv }));

    expect(fetchRichMock).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it('skips the run when the D1 write probe is rejected by the daily write quota (7500)', async () => {
    await seedNewsItem({ title: 'long', url: 'https://example.com/long', content: 'y'.repeat(400), description: null });
    // 2026-12-31：账号级日写配额 100k 打穿后一切写入 7500 拒绝，cron 不能再每 5 分钟白烧 AI 调用
    setCacheMock.mockRejectedValue(new Error("Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue. [code: 7500]"));

    await generatePendingSummaries(makeEnv({ NEWS_QUEUE: { send: async () => {} } }));

    expect(callAI).not.toHaveBeenCalled();
    const { results } = await db.prepare('SELECT summary_pending FROM news_items').all<any>();
    expect(results[0].summary_pending).toBe(1);
  });

  it('drain mode: a saturated run skips take/entities queue sends but still writes summaries', async () => {
    await db.exec("INSERT OR REPLACE INTO app_config (key, value) VALUES ('provider_order', 'testprov')");
    await db.seed('provider_models', [
      { provider: 'testprov', model_id: 'slow-free-model', score: 90, enabled: 1, type: 'text', context_size: 131072, max_output: 4096 },
    ]);
    await db.seed('news_items', Array.from({ length: 40 }, (_, i) => ({
      source_id: 1, title: `t${i}`, url: `https://example.com/${i}`,
      content: 'y'.repeat(400), description: null, created_at: new Date().toISOString(),
    })));
    callAIMock.mockImplementation(async (_env: any, _prompt: string, opts?: any) =>
      JSON.stringify(Array.from({ length: (opts?.max_tokens ?? 120) / 120 }, () => ({ summary: '这是一段足够长的测试摘要文字。' }))));
    const send = vi.fn(async () => {});

    await generatePendingSummaries(makeEnv({ NEWS_QUEUE: { send } }));

    expect(send).not.toHaveBeenCalled();
    const { results } = await db.prepare('SELECT COUNT(*) AS n FROM news_summaries').all<any>();
    expect(results[0].n).toBe(40);
  });

  it('non-drain runs still enqueue take/entities for summarized items', async () => {
    await db.exec("INSERT OR REPLACE INTO app_config (key, value) VALUES ('provider_order', 'testprov')");
    await db.seed('provider_models', [
      { provider: 'testprov', model_id: 'slow-free-model', score: 90, enabled: 1, type: 'text', context_size: 131072, max_output: 4096 },
    ]);
    await db.seed('news_items', Array.from({ length: 3 }, (_, i) => ({
      source_id: 1, title: `t${i}`, url: `https://example.com/${i}`,
      content: 'y'.repeat(400), description: null, created_at: new Date().toISOString(),
    })));
    callAIMock.mockImplementation(async (_env: any, _prompt: string, opts?: any) =>
      JSON.stringify(Array.from({ length: (opts?.max_tokens ?? 120) / 120 }, () => ({ summary: '这是一段足够长的测试摘要文字。' }))));
    const send = vi.fn(async () => {});

    await generatePendingSummaries(makeEnv({ NEWS_QUEUE: { send } }));

    // 每篇 2 条队列消息：毒舌点评 + 实体抽取
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('aborts remaining batches when a D1 write-quota error bubbles up mid-run', async () => {
    await db.seed('news_items', Array.from({ length: 40 }, (_, i) => ({
      source_id: 1, title: `t${i}`, url: `https://example.com/${i}`,
      content: 'y'.repeat(400), description: null, created_at: new Date().toISOString(),
    })));
    // 模拟批次中途插入失败：底层 7500 在 error.cause 链里（Drizzle 包装成 "Failed query"）
    const realPrepare = db.prepare.bind(db);
    const pspy = vi.spyOn(db, 'prepare').mockImplementation(((q: string) => {
      if (q.includes('INSERT OR REPLACE INTO news_summaries')) {
        throw Object.assign(new Error('Failed query: INSERT OR REPLACE INTO news_summaries'), { cause: new Error("Your account has exceeded D1's free tier daily row write limit. [code: 7500]") });
      }
      return realPrepare(q);
    }) as any);
    try {
      callAIMock.mockImplementation(async (_env: any, _prompt: string, opts?: any) =>
        JSON.stringify(Array.from({ length: (opts?.max_tokens ?? 120) / 120 }, () => ({ summary: '这是一段足够长的测试摘要文字。' }))));

      const r = await generateBatchSummariesForNews(makeEnv({ NEWS_QUEUE: { send: async () => {} } }),
        Array.from({ length: 40 }, (_, i) => ({ id: i + 1, title: `t${i}`, content: 'y'.repeat(400) })));

      expect(r).toBe(0);
      // 第一个批次写失败即整轮中止：不再给剩余批次白烧 AI 调用
      expect(callAIMock).toHaveBeenCalledTimes(1);
      // 熔断进程内记忆：同一 isolate 的下一轮不再烧任何 AI 调用
      await generatePendingSummaries(makeEnv({ NEWS_QUEUE: { send: async () => {} } }));
      expect(callAIMock).toHaveBeenCalledTimes(1);
      // 非写配额错误不熔断：下一条用例前清掉进程内熔断状态
      __resetD1WriteCircuit();
    } finally {
      pspy.mockRestore();
    }
  });
});
