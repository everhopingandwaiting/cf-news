import { Bindings } from '../types';
import { eq, sql, desc, and, like, gte } from 'drizzle-orm';
import { getDb } from '../db';
import { newsItems, trendingTopics, newsSources } from '../db/schema';
import { loadStopWords } from './stopWordsCache';
import { callAI } from './aiProvider';
import { isD1WriteBlocked } from './summarizer';

/**
 * 无 LLM 时的兜底：按标题里的 ASCII 词 + 中文 2-3 字片段计数。
 * 2026-11-19 起趋势断更的教训——LLM 失败不能让整轮聚合不落库。
 */
export function frequencyKeywords(titles: string[], stopSet: Set<string>, limit = 15): string[] {
    const freq = new Map<string, number>();
    const bump = (k: string) => {
        if (k.length < 2 || stopSet.has(k)) return;
        freq.set(k, (freq.get(k) ?? 0) + 1);
    };
    for (const title of titles) {
        for (const w of normalizeKeyword(title).split('_')) {
            if (/^[a-z0-9]{3,}$/.test(w)) bump(w);
        }
        const zh = title.replace(/[^\u4e00-\u9fff]+/g, ' ');
        for (const run of zh.split(' ')) {
            if (!run) continue;
            for (let n = 2; n <= 4; n++) {
                for (let i = 0; i + n <= run.length; i++) bump(run.slice(i, i + n));
            }
        }
    }
    const ranked = [...freq.entries()]
        .filter(([, c]) => c >= 2)
        .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
    // 去掉被更长候选包含的片段（"量子"/"计算" 让位给 "量子计算"）
    const kept: string[] = [];
    for (const [k] of ranked) {
        if (kept.some(longer => longer.includes(k))) continue;
        kept.push(k);
        if (kept.length >= limit) break;
    }
    return kept;
}

// Asia/Shanghai hour bucket string "YYYY-MM-DD HH:00:00". trending_topics.date_hour
// is stored in Shanghai time so the 24h window aligns with the user's local day.
/** Return cutoff datetime string "YYYY-MM-DD HH:00:00" for N hours ago in Shanghai time. */
export function shanghaiCutoff(hoursAgo: number, now: Date = new Date()): string {
    const shanghaiTime = new Date(now.getTime() + 8 * 3600 * 1000 - hoursAgo * 3600 * 1000);
    const y = shanghaiTime.getFullYear();
    const m = String(shanghaiTime.getMonth() + 1).padStart(2, '0');
    const d = String(shanghaiTime.getDate()).padStart(2, '0');
    const h = String(shanghaiTime.getHours()).padStart(2, '0');
    return `${y}-${m}-${d} ${h}:00:00`;
}

export function shanghaiHourString(d: Date = new Date()): string {
    const shanghaiMs = d.getTime() + 8 * 3600 * 1000;
    return new Date(shanghaiMs).toISOString().substring(0, 19).replace('T', ' ');
}

export function normalizeKeyword(s: string): string {
    return s
        .trim()
        .toLowerCase()
        .replace(/[^\w\u4e00-\u9fff\s]/g, '')
        .replace(/\s+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '');
}

export async function refreshTrendingTopics(env: Bindings): Promise<{ status: string; detail?: any }> {
    const db = getDb(env);
    try {
        const rows = await db.select({
            id: newsItems.id, title: newsItems.title,
            description: newsItems.description, createdAt: newsItems.created_at,
        }).from(newsItems)
            .where(and(
                eq(newsItems.is_deleted, 0),
                sql`created_at > strftime('%Y-%m-%dT%H:%M:%SZ','now', '-1 day')`
            ))
            .orderBy(desc(newsItems.created_at))
            .limit(60)
            .all();

        if (rows.length < 3) {
            return { status: 'no_news', detail: { count: rows.length } };
        }

        const titles = rows.map(r => r.title);

        const stopWordsRaw = await loadStopWords(db);
        const stopSet = new Set(stopWordsRaw.map(normalizeKeyword));

        const prompt = `分析以下新闻标题，提取当前最热门的10-15个话题/关键词。
要求：
- 英文全部用小写、单词间用下划线连接（如 ai_model、openai、gpt_5），便于程序归一
- 中文用 2-4 字短词或常见术语（如 量子计算、机器学习、苹果）
- 不要"AI"、"科技"、"公司"等过于通用的词
- 优先识别具体事件/产品/人物/技术名词
- 返回JSON数组，格式：[{"keyword":"..."}]，不要 count 字段
- 只返回JSON，不要其他文字

新闻标题：
${titles.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;

        // D1 写配额熔断期间调 LLM 也写不进结果，纯浪费（2026-12-31 配额打穿实测每 15 分钟白烧一次）
        if (isD1WriteBlocked()) {
            return { status: 'skipped', detail: 'd1-write-quota-exhausted' };
        }
        const llmText = await callAI(env, prompt, { max_tokens: 4096, system_prompt: '你是一个新闻热点分析师。只返回JSON。' });
        let keywords: string[] = [];
        let usedFallback = false;
        if (llmText) {
            const jsonMatch = llmText.match(/\[[\s\S]*\]/);
            let raw: unknown = null;
            if (jsonMatch) {
                try { raw = JSON.parse(jsonMatch[0]); } catch { raw = null; }
            }
            if (Array.isArray(raw)) {
                const seen = new Set<string>();
                for (const item of raw) {
                    if (!item || typeof (item as any).keyword !== 'string') continue;
                    const norm = normalizeKeyword((item as any).keyword);
                    if (norm.length < 2 || stopSet.has(norm) || seen.has(norm)) continue;
                    seen.add(norm);
                    keywords.push(norm);
                }
            }
        }
        if (keywords.length === 0) {
            keywords = frequencyKeywords(titles, stopSet);
            usedFallback = true;
        }
        if (keywords.length === 0) {
            return { status: 'no_valid_keywords', detail: { fallback: usedFallback, titles: titles.length } };
        }

        // created_at 是 ISO 字符串，与 space 格式的 datetime() 直接比较时 'T' > ' '，
        // 会让窗口永不命中（2026-11-19 趋势断更的根因）——两侧都用 strftime 生成 ISO。
        const countQueries = keywords.map(kw => env.DB.prepare(
            `SELECT COUNT(*) as c FROM news_items
             WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now', '-1 hour')
               AND created_at < strftime('%Y-%m-%dT%H:%M:%SZ','now', '+1 minute')
               AND (title LIKE ? OR description LIKE ?)`
        ).bind(`%${kw}%`, `%${kw}%`));
        const countResults = await env.DB.batch(countQueries);
        const valid = keywords
            .map((kw, i) => ({ keyword: kw, count: Number(((countResults[i]?.results?.[0] as { c?: number } | undefined)?.c ?? 0)) }))
            .filter(t => t.count > 0)
            .slice(0, 20);
        if (valid.length === 0) {
            return { status: 'no_articles_matched', detail: { llmKeywords: keywords, fallback: usedFallback } };
        }

        const dateHour = shanghaiCutoff(0);
        // 一个 batch 完成"先删后插"：以前 DELETE + ≤20 条 INSERT 是串行往返，
        // 中途失败还会留下半新半旧的热点列表
        await env.DB.batch([
            env.DB.prepare('DELETE FROM trending_topics WHERE date_hour = ?').bind(dateHour),
            ...valid.map(t => env.DB.prepare('INSERT INTO trending_topics (keyword, date_hour, count) VALUES (?, ?, ?)')
                .bind(t.keyword, dateHour, t.count)),
        ]);
        return { status: 'ok', detail: { dateHour, keywordsWritten: valid.length, sample: valid.slice(0, 5) } };
    } catch (e: any) {
        return { status: 'exception', detail: { message: e?.message || String(e), stack: e?.stack?.split('\n').slice(0, 3).join('\n') } };
    }
}
