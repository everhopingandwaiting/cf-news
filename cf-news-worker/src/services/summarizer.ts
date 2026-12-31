import { Bindings, NewsQueueMessage } from '../types';
import { getConfig, getConfigInt, getAvailableModelSpecs, getProviderOrder, callAI, type AIOptions } from './aiProvider';
import { fetchRichArticleContent } from './contentFetcher';
import { eq, and, sql } from 'drizzle-orm';
import { getDb, type DbClient } from '../db';
import { newsSummaries, newsAiTake, newsPerspectives, newsItems } from '../db/schema';
import { loadStopWords } from './stopWordsCache';
import { dbForNews, fetchNewsBundle, describeError } from './archive';
import { getCache, setCache } from './cache';

const WRITE_QUOTA_RE = /7500|daily row write limit/i;
// Drizzle 把底层 D1 错误包成 "Failed query: ..."，7500 原因文本在 error.cause 链里，
// 只 String(e) 匹配不到（archive.ts describeError 同因）——必须展开链条。
const isWriteQuotaError = (e: unknown): boolean => WRITE_QUOTA_RE.test(describeError(e));
// 摘要每轮扫描上限；一轮打满即视为积压排水期（drain），跳过毒舌/实体等附加富化。
const SUMMARY_PER_RUN = 40;

function cleanText(text: string): string {
    return text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * 摘要链路统一走 callAI：以前这里各有一套 tryModels / doOpenAICompat / doCF /
 * PROVIDER_MAP 复刻（且 PROVIDER_MAP 把 nvidia/openrouter/mango 也映射到 doCF），
 * 与 aiProvider 的 provider 顺序、禁用/失败模型过滤、max_models_per_provider 逻辑重叠。
 * 现在只保留 callAI 一份实现；tunable 由调用方取一次后传入，避免每次尝试重读配置。
 */
async function summaryOptions(env: Bindings, newsId?: number, newsTitle?: string): Promise<AIOptions> {
    return {
        max_tokens: await getConfigInt(env, 'summary_max_tokens', 180),
        temperature: parseFloat(await getConfig(env, 'summary_temperature') || '0.3'),
        news_id: newsId,
        news_title: newsTitle,
    };
}

export async function generateSummary(env: Bindings, item: { id?: number; title: string; description?: string; content?: string }): Promise<string | null> {
    const text = cleanText(item.content || item.description || '');
    const input = text.length > 1500 ? text.substring(0, 1500) : text;
    const combined = `${item.title}. ${input}`;
    if (combined.length < 60) return null;

    const tmpl = await getConfig(env, 'prompt_template') || 'Summarize the news below in 2 concise Chinese sentences. Output ONLY the 2 sentences — no labels, no notes, no English.\n\n{{TEXT}}';
    const prompt = tmpl.replace('{{TEXT}}', combined);

    const result = await callAI(env, prompt, await summaryOptions(env, item.id, item.title));
    return result?.trim() || null;
}

// 摘要成功后不再在同一 invocation 内 fire-and-forget 生成毒舌点评/实体抽取：
// 每条都会遍历整条 provider 链，逐条调用会把 summary cron 单次 invocation 的
// 50-external-subrequest 预算烧爆（超出后连 D1 写入都会失败）。
// 改为入队独立消息，每条在独立 invocation（独立预算）中执行。
function enqueueTakeAndEntities(env: Bindings, newsId: number, item: { title: string; description?: string; content?: string }): void {
    const takeMsg: NewsQueueMessage = { type: 'generate_take', newsId, title: item.title, description: item.description, content: item.content };
    const entitiesMsg: NewsQueueMessage = { type: 'generate_entities', newsId, title: item.title, description: item.description, content: item.content };
    env.NEWS_QUEUE.send(takeMsg).catch(() => {});
    env.NEWS_QUEUE.send(entitiesMsg).catch(() => {});
}

export async function generateSummaryForNews(env: Bindings, newsId: number, item: { title: string; description?: string; content?: string }): Promise<boolean> {
    const summary = await generateSummary(env, { ...item, id: newsId });
    if (!summary || summary.length < 10) return false;
    // 冷热分库：摘要与 pending 标志写在新闻所在侧（热文路径 = 原行为 +1 次 id 探测）
    const { db, side } = await dbForNews(env, newsId);
    if (!side) return false;
    const existing = await db.select({ id: newsSummaries.id })
        .from(newsSummaries)
        .where(eq(newsSummaries.news_id, newsId))
        .get();
    if (existing) {
        await db.update(newsSummaries)
            .set({ summary: summary.substring(0, 500) })
            .where(eq(newsSummaries.news_id, newsId));
    } else {
        await db.insert(newsSummaries)
            .values({ news_id: newsId, summary: summary.substring(0, 500) });
    }

    await db.update(newsItems)
        .set({ summary_pending: 0 })
        .where(eq(newsItems.id, newsId));

    enqueueTakeAndEntities(env, newsId, item);

    return true;
}

// 批量摘要大小不再固定：按 provider 链上实际可用的模型能力（context_size /
// max_output）动态计算。分两层：
//   small — 任何模型都能处理的安全批量（按全链最小能力）
//   large — 只有大 context / 大 max_output 的模型（如 zen 1M）能处理，
//           输出上限充足时一次塞入更多文章，减少请求次数对抗限流。
const DEFAULT_BATCH_SIZE = 10;
const SMALL_BATCH_MAX = 10;   // 小批量上限：免费档模型输出慢（智谱 glm-4-flash 实测 ~28 token/s），
                              // 10 篇 ≈ 900 token ≈ 32s；按 context/max_output 算出的 30 篇必超时
const LARGE_BATCH_MAX = 60;   // 大批量上限：zen 1M / sensenova 131K 模型可容纳；60+ 数组模型漏条概率高
const LARGE_MIN_OUTPUT = 4800; // = LARGE_BATCH_MAX × 80：只有输出预算能服务整个大 batch 的模型才配 large，
                               // 否则大 batch 会输出截断 → JSON 解析失败 → 白走一遍 provider 链
const TOKENS_PER_ARTICLE = 1100; // ~1500 字符输入（中英混合保守估计）+ prompt 模板 + 每篇输出预算

export interface BatchSizes { large: number; small: number }

export async function getBatchSizes(env: Bindings): Promise<BatchSizes> {
    const order = await getProviderOrder(env);
    const specs: { context_size: number; max_output: number }[] = [];
    for (const provider of order) {
        specs.push(...(await getAvailableModelSpecs(env, provider, 3)));
    }
    if (specs.length === 0) return { large: DEFAULT_BATCH_SIZE, small: DEFAULT_BATCH_SIZE };

    // small 按全链最弱可用模型计算，保证任何模型都能处理
    const minContext = Math.min(...specs.map(s => s.context_size));
    const minOutput = Math.min(...specs.map(s => s.max_output));
    const byContext = (ctx: number) => Math.max(1, Math.floor((ctx * 0.6) / TOKENS_PER_ARTICLE));
    const byOutput = (out: number) => Math.max(1, Math.floor(out / 120));
    const small = Math.max(1, Math.min(byContext(minContext), byOutput(minOutput), SMALL_BATCH_MAX));

    // large 只从 max_output ≥ LARGE_MIN_OUTPUT 的模型计算。zen 被限流/标记失败后
    // 没有任何模型达标 → large 塌缩为 small，跳过会白烧外部 subrequest 的 large 尝试
    //（Worker 免费版外部 subrequest 仅 50/次，大 batch 失败后还要走小 batch 回退）。
    let large = small;
    for (const spec of specs) {
        if (spec.max_output >= LARGE_MIN_OUTPUT) {
            const candidate = Math.min(byContext(spec.context_size), byOutput(spec.max_output), LARGE_BATCH_MAX);
            if (candidate > large) large = candidate;
        }
    }
    return { large, small };
}

export async function getSummaryBatchSize(env: Bindings): Promise<number> {
    return (await getBatchSizes(env)).small;
}

// 写配额熔断的进程内记忆：探针写偶尔会在配额已被打穿时仍然成功（D1 计量有延迟，
// 2026-12-31 14:55 实测探针过了、下一秒插入全拒），所以 mid-run 熔断时同步记下，
// 同 isolate 后续 cron 轮次直接跳过，不再烧任何 AI 调用。30 分钟自动过期 = 午夜
// 配额重置后的自愈；isolate 回收等价于清零。
let d1WritesBlockedUntil = 0;
const D1_WRITE_BLOCK_MS = 30 * 60 * 1000;
/** 仅测试用：重置进程内写配额熔断状态 */
export function __resetD1WriteCircuit(): void {
    d1WritesBlockedUntil = 0;
}
/** 供其他服务（trending 等）在调 LLM 前判断：写不进去时调了也白调 */
export function isD1WriteBlocked(): boolean {
    return Date.now() < d1WritesBlockedUntil;
}

// 进程内 flag 会随 isolate 轮换丢失（2026-12-31 15:20-15:35 实测每个 5 分钟 tick 各烧
// 1 次 AI 调用），补一层 KV 持久熔断：KV 写免费档 1000/日，12 次/小时绰绰有余。
// KV 最终一致（传播 ≤60s），最坏情况熔断后首个新 isolate 再多烧 1 次，可接受。
const KV_QUOTA_KEY = 'd1:write:quota_blocked';
async function kvMarkBlocked(env: Bindings): Promise<void> {
    if (!env.KV) return;
    try {
        await env.KV.put(KV_QUOTA_KEY, String(Date.now()), { expirationTtl: 2100 });
    } catch { /* KV 挂了不影响主流程 */ }
}
async function kvIsBlocked(env: Bindings): Promise<boolean> {
    if (!env.KV) return false;
    try {
        const v = await env.KV.get(KV_QUOTA_KEY);
        return !!v && Date.now() - parseInt(v, 10) < D1_WRITE_BLOCK_MS;
    } catch { return false; }
}

export async function generateBatchSummariesForNews(
    env: Bindings,
    items: { id: number; title: string; description?: string; content?: string }[],
    opts?: { drain?: boolean }
): Promise<number> {
    try {
        return await runSummaryBatches(env, items, opts);
    } catch (e) {
        // 写配额打穿后每条插入必失败：别让剩余批次继续白烧 AI 调用，整轮中止
        if (isWriteQuotaError(e)) {
            console.log('D1 daily write quota exhausted, aborting remaining summary batches:', describeError(e).slice(0, 300));
            d1WritesBlockedUntil = Date.now() + D1_WRITE_BLOCK_MS;
            await kvMarkBlocked(env);
            return 0;
        }
        console.log('Summary batch aborted by non-quota write error:', describeError(e).slice(0, 300));
        throw e;
    }
}

async function runSummaryBatches(
    env: Bindings,
    items: { id: number; title: string; description?: string; content?: string }[],
    opts?: { drain?: boolean }
): Promise<number> {
    if (items.length === 0) return 0;
    const { large, small } = await getBatchSizes(env);

    // 大批量优先：只让 max_output 充足的模型（zen 1M）参与，一次塞入尽可能多文章。
    // 若失败（限流/无合适模型），拆成小批量走全链回退，不浪费请求。
    if (large > small && items.length >= small) {
        let successCount = 0;
        for (let i = 0; i < items.length; i += large) {
            const batch = items.slice(i, i + large);
            const done = await generateOneBatch(env, batch, { minMaxOutput: batch.length * 120, drain: opts?.drain });
            if (done > 0) {
                successCount += done;
            } else {
                for (let j = 0; j < batch.length; j += small) {
                    successCount += await generateOneBatch(env, batch.slice(j, j + small), { drain: opts?.drain });
                }
            }
        }
        return successCount;
    }

    let successCount = 0;
    for (let i = 0; i < items.length; i += small) {
        const batch = items.slice(i, i + small);
        successCount += await generateOneBatch(env, batch, { drain: opts?.drain });
    }
    return successCount;
}

async function generateOneBatch(
    env: Bindings,
    items: { id: number; title: string; description?: string; content?: string }[],
    opts?: { minMaxOutput?: number; drain?: boolean }
): Promise<number> {
    const articles: { text: string; tooShort: boolean }[] = items.map(item => {
        const text = cleanText(item.content || item.description || '');
        const input = text.length > 1500 ? text.substring(0, 1500) : text;
        return { text: `${item.title}. ${input}`, tooShort: (`${item.title}. ${input}`).length < 60 };
    });

    if (articles.some(a => a.tooShort)) {
        let count = 0;
        for (let i = 0; i < items.length; i++) {
            if (!articles[i].tooShort) {
                if (await generateSummaryForNews(env, items[i].id, items[i])) count++;
            }
        }
        return count;
    }

    const blocks = articles.map((a, i) =>
        `Article ${i + 1}:\nTitle: ${items[i].title}\nContent: ${a.text}`
    ).join('\n\n');

    const batchPrompt = `For each article below, write a 2-sentence Chinese summary. Output ONLY a JSON array — no labels, no notes, no English.

${blocks}

Return: [{"summary":"<article1 summary>"},{"summary":"<article2 summary>"},...]`;

    const result = await callAI(env, batchPrompt, {
        max_tokens: items.length * 120,
        temperature: 0.3,
        // 默认 30s 超时对慢速免费模型不够：10 篇批量约需 30-45s（2026-12-30 实测
        // 30 篇批次在 zhipu/freemodel 上全部 30000ms 超时，摘要覆盖率跌到 7.7%）
        timeout_ms: 90000,
        // 大 batch 时只让 max_output 充足的模型（zen 1M）参与，防输出截断
        ...(opts?.minMaxOutput ? { min_max_output: opts.minMaxOutput } : {}),
    });

    if (result) {
        const summaries = parseBatchResult(result, items.length);
        if (summaries) {
            let count = 0;
            for (let i = 0; i < items.length; i++) {
                if (summaries[i]) {
                    // 冷热分库：逐条按新闻所在侧写入（手动 by-id 可能命中归档文章）
                    const { db, side } = await dbForNews(env, items[i].id);
                    if (!side) continue;
                    await db.run(sql`INSERT OR REPLACE INTO news_summaries (news_id, summary) VALUES (${items[i].id}, ${summaries[i]!.substring(0, 500)})`);
                    await db.update(newsItems)
                        .set({ summary_pending: 0 })
                        .where(eq(newsItems.id, items[i].id));
                    if (!opts?.drain) enqueueTakeAndEntities(env, items[i].id, items[i]);
                    count++;
                }
            }
            return count;
        }
    }

    // 大 batch 解析失败 → 返回 0，由调用方拆成小 batch 重试；
    // 直接在 40 篇文章上逐篇 fallback 会触发 Worker 50-subrequest 上限。
    if (opts?.minMaxOutput) return 0;

    // 小 batch 解析失败 → 最多逐篇兜底 5 篇（每篇会遍历整条 provider 链，
    // 超出 Worker 50-subrequest 上限后连 D1 写入都会失败），其余留到下一轮 cron。
    let count = 0;
    const fallbackLimit = Math.min(items.length, 5);
    for (let i = 0; i < fallbackLimit; i++) {
        if (await generateSummaryForNews(env, items[i].id, items[i])) count++;
    }
    return count;
}

function parseBatchResult(text: string, expectedCount: number): (string | null)[] | null {
    try {
        const jsonMatch = text.match(/\[[\s\S]*\]/);
        if (!jsonMatch) return null;
        const parsed = JSON.parse(jsonMatch[0]);
        if (!Array.isArray(parsed)) return null;
        if (parsed.length < expectedCount) return null;
        return parsed.slice(0, expectedCount).map((item: any) => {
            const s = item?.summary;
            return (s && typeof s === 'string' && s.length >= 10) ? s.trim() : null;
        });
    } catch {
        return null;
    }
}

const TAKE_PROMPT = '你是一个毒舌但有趣的新闻评论员。用一句中文吐槽这篇新闻，幽默犀利，一针见血，不超过40字。不要用表情符号。\n\n新闻标题：{{TITLE}}\n\n吐槽：';

export async function generateAITake(env: Bindings, newsId: number, item: { title: string; description?: string; content?: string }): Promise<void> {
    // 冷热分库：吐槽读写都在新闻所在侧
    const { db, side } = await dbForNews(env, newsId);
    if (!side) return;
    const existing = await db.select({ take: newsAiTake.take })
        .from(newsAiTake)
        .where(eq(newsAiTake.news_id, newsId))
        .get();
    if (existing) return;

    const prompt = TAKE_PROMPT.replace('{{TITLE}}', item.title || '');
    const text = await callAI(env, prompt, await summaryOptions(env));
    // 长度守卫保留：模型偶尔回空话/超长，宁可这条没有吐槽也不入库
    if (text && text.length > 3 && text.length < 200) {
        const existing = await db.select({ news_id: newsAiTake.news_id })
            .from(newsAiTake)
            .where(eq(newsAiTake.news_id, newsId))
            .get();
        if (existing) {
            await db.update(newsAiTake).set({ take: text }).where(eq(newsAiTake.news_id, newsId));
        } else {
            await db.insert(newsAiTake).values({ news_id: newsId, take: text });
        }
    }
}

const PERSPECTIVE_PROMPT = '以下是多篇媒体报道同一新闻事件的标题和摘要。请分析不同媒体的报道角度差异，用中文给出对比观点，200字以内。\n\n{{ARTICLES}}\n\n多视角分析：';

// FTS5 keyword extraction shared with the related-articles fallback in routes/ai.ts.
// Splits the title into significant terms and builds an OR query so semantically
// related coverage (same event, different outlet) can be found without a
// vector index — VECTORIZE only holds dedup hashes, so it cannot serve this.
function stem(w: string): string {
    if (w.endsWith('ly')) w = w.slice(0, -2);
    if (w.endsWith('ing')) w = w.slice(0, -3);
    if (w.endsWith('ed')) w = w.slice(0, -2);
    return w;
}

async function buildPerspectiveFtsQuery(env: Bindings, title: string): Promise<string | null> {
    const db = getDb(env);
    const stopWordsRaw = await loadStopWords(db);
    const stopWords = new Set(stopWordsRaw.map(w => w.toLowerCase()));
    const keywords = title
        .replace(/[^\w\u4e00-\u9fff\s]/g, ' ')
        .split(/\s+/)
        .map(w => stem(w.toLowerCase()))
        .filter(w => w.length > 1 && !stopWords.has(w))
        .slice(0, 3);
    if (keywords.length === 0) return null;
    return keywords.map(k => `"${k.replace(/"/g, '')}"`).join(' OR ');
}

async function findRelatedByFts(env: Bindings, db: DbClient, newsId: number, title: string, category?: string | null): Promise<{ id: number; source_name: string; title: string; description: string | null }[]> {
    // stop_words 只在主库（buildPerspectiveFtsQuery 内部固定 getDb(env)）；
    // FTS 与结果行按调用方给定侧执行——冷热分库下同事件报道与目标文章同侧
    const ftsQuery = await buildPerspectiveFtsQuery(env, title);
    if (!ftsQuery) return [];

    try {
        const ftsIds = await db.all<{ rowid: number }>(
            sql`SELECT rowid FROM news_fts WHERE news_fts MATCH ${sql.raw(`'${ftsQuery}'`)} LIMIT 30`
        );
        if (ftsIds.length === 0) return [];
        const matchedIds = ftsIds.map(r => r.rowid).filter(rid => rid !== newsId).slice(0, 5);
        if (matchedIds.length === 0) return [];

        const rows = await db.all<{ id: number; source_name: string; title: string; description: string | null }>(sql`
            SELECT n.id, s.name as source_name, n.title, n.description
            FROM news_items n LEFT JOIN news_sources s ON n.source_id = s.id
            WHERE n.id IN (${sql.raw(matchedIds.join(','))}) AND n.is_deleted = 0
            ORDER BY CASE WHEN n.category = ${category} THEN 0 ELSE 1 END, n.created_at DESC
            LIMIT 4
        `);
        return rows;
    } catch (e) {
        console.error('findRelatedByFts error:', e);
        return [];
    }
}

export async function generatePerspectives(env: Bindings, newsId: number): Promise<{ related: { id: number; source: string; title: string }[]; perspective: string } | null> {
    // 冷热分库：缓存读取 / 文章 / 同事件检索 / 结果写入都在新闻所在侧；
    // related ids 用 fetchNewsBundle 水合（历史 related 可能已跨侧漂移）
    const { db, side } = await dbForNews(env, newsId);
    if (!side) return null;
    const cached = await db.select({
        relatedIds: newsPerspectives.related_ids,
        perspective: newsPerspectives.perspective,
    }).from(newsPerspectives)
        .where(eq(newsPerspectives.news_id, newsId))
        .get();

    if (cached) {
        const ids = cached.relatedIds.split(',').map(Number).filter(id => Number.isFinite(id));
        const bundle = await fetchNewsBundle(env, ids, { withSummary: false, withTake: false });
        const related = ids
            .map(id => bundle.get(id))
            .filter((r): r is any => !!r)
            .map(r => ({ id: r.id, source: r.source_name, title: r.title }));
        return { related, perspective: cached.perspective };
    }

    const item = await db.select({
        title: newsItems.title, description: newsItems.description, category: newsItems.category,
    }).from(newsItems)
        .where(and(eq(newsItems.id, newsId), eq(newsItems.is_deleted, 0)))
        .get();

    if (!item) return null;

    const text = `${item.title} ${item.description || ''}`;
    if (text.length < 20) return null;

    try {
        const rows = await findRelatedByFts(env, db, newsId, item.title, item.category);
        if (rows.length === 0) return null;

        const articles = rows.map((r, i) => `【来源${i + 1}】${r.source_name || '未知'}\n标题：${r.title}\n摘要：${(r.description || '').substring(0, 200)}`).join('\n\n');
        const prompt = PERSPECTIVE_PROMPT.replace('{{ARTICLES}}', articles);

        const result = await callAI(env, prompt, await summaryOptions(env));
        const perspective = result && result.length > 20 ? result : '';
        if (!perspective) return null;

        const relatedIds = rows.map(r => r.id).join(',');
        await db.run(sql`INSERT OR REPLACE INTO news_perspectives (news_id, related_ids, perspective) VALUES (${newsId}, ${relatedIds}, ${perspective.substring(0, 500)})`);

        return {
            related: rows.map(r => ({ id: r.id, source: r.source_name, title: r.title })),
            perspective,
        };
    } catch (e) {
        console.error('generatePerspectives error:', e);
        return null;
    }
}

/**
 * 观点光谱原本只在用户点开时生成，冷门文章永远空白（全表仅 5 行）。
 * 每 15 分钟预热 1 篇最近 24h 的新稿；每篇只试一次（kv_cache 标记 24h），
 * 日上限 30 次 —— 失败不重试，避免白烧 provider 配额。
 */
export async function warmPerspectives(env: Bindings): Promise<{ attempted: number; made: number }> {
    const db = getDb(env);
    const dayKey = `persp:warm:${new Date().toISOString().slice(0, 10)}`;
    const used = Number(await getCache(db, dayKey)) || 0;
    if (used >= 30) return { attempted: 0, made: 0 };

    // 优先挑"热点词命中"的文章：单条孤稿没有同事件报道，预热必然白跑。
    // 关键词只有几十个且全部来自最新桶，先取关键词、再取最近候选标题在内存里过滤——
    // 原来 `JOIN ... ON n.title LIKE '%'||t.keyword||'%'` 是前导通配，每个关键词全扫
    // 48h 窗口（2026-11-27 D1 日读 5M 被打满的第三个来源）。
    const keywords = await db.all<{ keyword: string }>(sql`
        SELECT keyword FROM trending_topics
        WHERE date_hour = (SELECT MAX(date_hour) FROM trending_topics)
          AND instr(keyword, '_') = 0
          AND LENGTH(keyword) >= 2
        ORDER BY count DESC
        LIMIT 8
    `);
    const candidates = await db.all<{ id: number; title: string }>(sql`
        SELECT n.id, n.title FROM news_items n
        WHERE n.is_deleted = 0
          AND n.created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-48 hours')
          AND NOT EXISTS (SELECT 1 FROM news_perspectives p WHERE p.news_id = n.id)
        ORDER BY n.id DESC
        LIMIT 200
    `);
    const rows = keywords.length
        ? candidates.filter(c => keywords.some(k => c.title.includes(k.keyword))).slice(0, 10)
        : [];

    let attempted = 0;
    let made = 0;
    for (const row of rows) {
        const tryKey = `persp:try:${row.id}`;
        if (await getCache(db, tryKey)) continue;
        await setCache(db, tryKey, '1', 86400);
        attempted++;
        if (await generatePerspectives(env, row.id)) made++;
        break;
    }
    if (attempted) await setCache(db, dayKey, String(used + attempted), 172800);
    return { attempted, made };
}

export async function generatePendingSummaries(env: Bindings): Promise<void> {
    console.log('Generating pending AI summaries...');
    const db = getDb(env);

    // 写配额探针：D1 免费档日写上限（100k rows/day 账号级跨库共享）打穿后一切写入被
    // 7500 拒绝，cron 仍会每 5 分钟先烧 4+ 次 AI 调用再全数写失败（2026-12-31 清积压
    // 实测一天 101k 触发）。每轮先做 1 行探针写，被拒即本轮跳过，等 UTC 午夜配额重置；
    // 探针即熔断，无需持久化状态。其他写错误（偶发）不熔断。
    // 探针写入偶发穿透（计量延迟）时靠上方 d1WritesBlockedUntil 进程内记忆兜底。
    if (Date.now() < d1WritesBlockedUntil || (await kvIsBlocked(env))) {
        console.log('D1 write quota recently exhausted, skipping summary run (in-memory circuit)');
        return;
    }
    try {
        await setCache(db, 'd1:write:probe', 't', 120);
    } catch (e) {
        if (isWriteQuotaError(e)) {
            console.log('D1 daily write quota exhausted, skipping summary run until midnight UTC');
            d1WritesBlockedUntil = Date.now() + D1_WRITE_BLOCK_MS;
            await kvMarkBlocked(env);
            return;
        }
        // 探针异常但不匹配配额：落一笔日志便于排查（不阻塞本轮）
        console.log('D1 write probe failed (non-quota):', describeError(e).slice(0, 200));
    }

    // 富化扫描 KV 限流：下方 7 天窗口 LENGTH() 扫描原随每 5 分钟 cron 全量执行，
    // 是 D1 行读主要来源之一；改为 15 分钟最多扫一次（KV 时间戳门控）。
    // KV 缺失（部分测试环境）或读写异常 → 退化为每次照常扫描；下方摘要待处理查询不受门控。
    const ENRICH_SCAN_KEY = 'summarizer:enrich:last_run';
    const ENRICH_SCAN_INTERVAL_MS = 15 * 60 * 1000;
    let shouldEnrich = true;
    if (env.KV) {
        try {
            const last = await env.KV.get(ENRICH_SCAN_KEY);
            const lastTs = last ? parseInt(last, 10) : 0;
            if (lastTs > 0 && Date.now() - lastTs < ENRICH_SCAN_INTERVAL_MS) {
                shouldEnrich = false;
            } else {
                await env.KV.put(ENRICH_SCAN_KEY, String(Date.now()), { expirationTtl: 3600 });
            }
        } catch {
            shouldEnrich = true;
        }
    }

    // 并行富化短文：每个 fetch 自带 10s 超时，allSettled 单个源站失败不阻塞其余。
    // LENGTH() 谓词不可走索引——必须用 created_at 窗口 + ORDER BY created_at DESC 让
    // idx_news_items_created 把扫描限制在近 7 天（否则每 5 分钟全表扫 news_items，
    // D1 免费档 500 万行/天读配额会被烧穿，线上 500（08-31 曾因此停机）。
    const shortItems: { id: number; title: string; url: string }[] = shouldEnrich ? await db.all<{ id: number; title: string; url: string }>(sql`
        SELECT id, title, url FROM news_items 
        WHERE LENGTH(COALESCE(content,'')) < 300 AND LENGTH(COALESCE(description,'')) < 300
        AND url IS NOT NULL
        AND created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now', '-7 days')
        ORDER BY created_at DESC
        LIMIT 5
    `) : [];
    if (shortItems.length > 0) {
        const results = await Promise.allSettled(shortItems.map(item =>
            fetchRichArticleContent(item.url).then(async (rich) => {
                if (rich) {
                    await db.update(newsItems)
                        .set({ content: rich.html, description: rich.text })
                        .where(eq(newsItems.id, item.id));
                    return { item, enriched: true };
                }
                return { item, enriched: false };
            })
        ));
        for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (r.status === 'fulfilled') {
                if (r.value.enriched) {
                    console.log(`Enriched: "${r.value.item.title.substring(0, 40)}"`);
                }
            } else {
                // 保留原始拒绝原因（超时 / 源站错误），便于定位是哪个源站拖慢了 enrich。
                console.error(`Enrich failed for "${shortItems[i]?.title ?? 'unknown'}":`, r.reason);
            }
        }
    }

    // 只有 content 或 description 达标（>= 300 字符）的文章才进入批量摘要路径。
    // 短文已在上方富化/或留给 tooShort 逐条兜底，避免大量短文混入大 batch
    // 拖垮输出预算、白烧 provider 链（曾导致 08-29 摘要停摆）。
    // summary_pending=1: 反连接换成标记位 + (summary_pending, created_at DESC)
    // 复合索引，cron 只扫极小待处理子集；写入摘要/插画成功路径都会清 0
    const items = await db.all<{ id: number; title: string; description: string | null; content: string | null }>(sql`
        SELECT id, title, description, content 
        FROM news_items 
        WHERE summary_pending = 1
        AND (LENGTH(COALESCE(content,'')) >= 300 OR LENGTH(COALESCE(description,'')) >= 300)
        AND created_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now', '-7 days')
        ORDER BY created_at DESC
        LIMIT ${SUMMARY_PER_RUN}
    `);

    if (items.length === 0) {
        console.log('No pending summaries');
        return;
    }

    console.log(`Found ${items.length} items without summaries`);
    // 排水模式（打满一轮上限）：说明积压很大，跳过毒舌/实体的队列富化——每篇会再烧
    // 1-2 次 AI 调用 + 数行写入，是写配额爆掉的主因之一；排水结束后新文章照常富化。
    const done = await generateBatchSummariesForNews(env, items as any, { drain: items.length >= SUMMARY_PER_RUN });
    console.log(`Summary generation complete: ${done}/${items.length}`);
}
