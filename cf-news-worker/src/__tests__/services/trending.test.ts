import { describe, it, expect, beforeEach, vi } from 'vitest';
import { shanghaiCutoff, shanghaiHourString, normalizeKeyword, frequencyKeywords, refreshTrendingTopics } from '../../services/trending';
import { MockD1 } from '../mock-d1';
import { resetDb } from '../../db';
import { resetStopWordsCache } from '../../services/stopWordsCache';

const callAIMock = vi.hoisted(() => vi.fn());
vi.mock('../../services/aiProvider', () => ({ callAI: callAIMock }));

describe('frequencyKeywords fallback', () => {
  it('ranks repeated chinese fragments and ascii words, drops singletons', () => {
    const kw = frequencyKeywords(['量子计算突破', '量子计算再突破', 'openai 发布新模型', 'openai 又发布'], new Set());
    expect(kw).toContain('量子计算');
    expect(kw).not.toContain('量子'); // 被更长候选吸收
    expect(kw).toContain('openai');
    expect(kw).not.toContain('再'); // 单字不入
  });

  it('respects the stop word set', () => {
    const kw = frequencyKeywords(['苹果发布', '苹果发布会'], new Set(['苹果']));
    expect(kw).not.toContain('苹果');
  });
});

describe('refreshTrendingTopics', () => {
  let db: MockD1;

  const iso = (offsetHours = 0) => new Date(Date.now() - offsetHours * 3600_000).toISOString();

  async function seedArticles() {
    await db.seed('news_items', [
      { id: 1, source_id: 1, title: '量子计算取得突破', url: 'u1', created_at: iso(0.1), is_deleted: 0 },
      { id: 2, source_id: 1, title: '量子计算商用提速', url: 'u2', created_at: iso(0.2), is_deleted: 0 },
      { id: 3, source_id: 1, title: '量子计算再获投资', url: 'u3', created_at: iso(0.3), is_deleted: 0 },
    ]);
  }

  async function topicCount(): Promise<number> {
    const res = await db.prepare('SELECT COUNT(*) AS c FROM trending_topics').all<{ c: number }>();
    return Number(res.results[0]?.c ?? 0);
  }

  beforeEach(async () => {
    db = new MockD1();
    resetDb();
    resetStopWordsCache();
    callAIMock.mockReset();
  });

  it('still writes topics when the LLM returns nothing', async () => {
    callAIMock.mockResolvedValue(null);
    await seedArticles();
    const res = await refreshTrendingTopics({ DB: db } as any);
    expect(res.status).toBe('ok');
    expect(await topicCount()).toBeGreaterThan(0);
  });

  it('uses LLM keywords when available', async () => {
    callAIMock.mockResolvedValue('[{"keyword":"量子计算"}]');
    await seedArticles();
    const res = await refreshTrendingTopics({ DB: db } as any);
    expect(res.status).toBe('ok');
    const rows = await db.prepare('SELECT keyword FROM trending_topics').all<{ keyword: string }>();
    expect(rows.results.map(r => r.keyword)).toContain('量子计算');
  });

  it('returns no_news when there is nothing to aggregate', async () => {
    callAIMock.mockResolvedValue(null);
    const res = await refreshTrendingTopics({ DB: db } as any);
    expect(res.status).toBe('no_news');
  });
});

// Fixed reference: 2024-01-15T12:34:56Z UTC = 2024-01-15 20:34:56 Shanghai
const FIXED = new Date('2024-01-15T12:34:56Z');

describe('trending date helpers', () => {
  it('shanghaiCutoff subtracts hours and zeroes minutes/seconds', () => {
    expect(shanghaiCutoff(24, FIXED)).toBe('2024-01-14 20:00:00');
  });

  it('shanghaiCutoff(0) truncates to the current Shanghai hour', () => {
    expect(shanghaiCutoff(0, FIXED)).toBe('2024-01-15 20:00:00');
  });

  it('shanghaiCutoff pads month/day/hour with leading zeros', () => {
    const edge = new Date('2024-01-05T03:05:00Z'); // 11:05 Shanghai
    expect(shanghaiCutoff(0, edge)).toBe('2024-01-05 11:00:00');
  });

  it('shanghaiCutoff crosses midnight correctly', () => {
    // 2024-01-15T20:30:00Z = 2024-01-16 04:30 Shanghai; 6h ago = 2024-01-15 22:00
    const late = new Date('2024-01-15T20:30:00Z');
    expect(shanghaiCutoff(6, late)).toBe('2024-01-15 22:00:00');
  });

  it('shanghaiHourString returns Shanghai time as YYYY-MM-DD HH:MM:SS', () => {
    expect(shanghaiHourString(FIXED)).toBe('2024-01-15 20:34:56');
  });

  it('normalizeKeyword lowercases, strips symbols, collapses underscores', () => {
    expect(normalizeKeyword('  AI Model! ')).toBe('ai_model');
    expect(normalizeKeyword('量子计算。')).toBe('量子计算');
    expect(normalizeKeyword('  OpenAI GPT-5  ')).toBe('openai_gpt5');
  });

  it('normalizeKeyword trims leading/trailing underscores', () => {
    expect(normalizeKeyword('!!hello##')).toBe('hello');
    expect(normalizeKeyword('---')).toBe('');
  });
});
