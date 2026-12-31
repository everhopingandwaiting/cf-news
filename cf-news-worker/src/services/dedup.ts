import { Bindings } from '../types';
import { eq, sql } from 'drizzle-orm';
import { getDb, getArchiveDb } from '../db';
import { newsItems } from '../db/schema';
import { checkQuota, recordUsage, estimateEmbeddingNeurons } from './quota';
import { describeError } from './archive';

const EMBEDDING_MODELS = [
    '@cf/qwen/qwen3-embedding-0.6b',
    '@cf/baai/bge-m3',
];

function normalizeText(text: string): string {
    return text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function computeHash(text: string): string {
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash |= 0;
    }
    return Math.abs(hash).toString(36);
}

export function dedupText(title: string, description?: string): string {
    return normalizeText(`${title} ${description || ''}`);
}

export async function checkByHash(env: Bindings, text: string): Promise<boolean> {
    const hash = computeHash(text);
    // 读失败必须放行（fail-open）：D1 读配额耗尽时若在这里抛错，整个抓取轮次
    // 全部 failed、新闻停更（2026-12 事故）。URL 的 ON CONFLICT(url) 仍能在
    // 写侧兜底去重，重复条目最多多写一次 UPDATE。
    //
    // INDEXED BY 必须保留：无 ANALYZE 统计时 D1 的查询计划器会选
    // idx_news_items_sort(is_deleted=?)（实测 EXPLAIN，等值条件全被忽略），
    // 每次查询全索引扫一遍 news_items——这是 2026-12 每日 3000 万行读、
    // 00:00 UTC 配额重置后 2.5 小时内被打穿的根因（analytics 实证：
    // archive 侧 19-31M/天、main 侧 9-24M/天，全部集中在抓取窗口）。
    let db;
    try {
        db = getDb(env);
    } catch {
        return false;
    }
    try {
        const mainHit = await db.all<{ id: number }>(sql`
            SELECT id FROM news_items INDEXED BY idx_news_dedup_hash
            WHERE dedup_hash = ${hash} AND is_deleted = 0 LIMIT 1
        `);
        if (mainHit.length > 0) return true;
    } catch (e) {
        console.error(`dedup: main hash check skipped: ${describeError(e)}`);
        return false;
    }
    // 冷热分库：老文章被驱逐后 hash 只在归档侧——新条目（主库 miss）才多这一次探测；
    // 热库命中仍零额外开销。
    const arch = getArchiveDb(env);
    if (arch) {
        try {
            const archived = await arch.all<{ id: number }>(sql`
                SELECT id FROM news_items INDEXED BY idx_news_dedup_hash
                WHERE dedup_hash = ${hash} AND is_deleted = 0 LIMIT 1
            `);
            if (archived.length > 0) return true;
        } catch (e) {
            console.error(`dedup: archive hash check skipped: ${describeError(e)}`);
            return false;
        }
    }
    return false;
}

// Embedding 熔断：配额用完（4006）/ 子请求超限时每次 AI 调用都会立刻报错，不熔断
// 则每条文章仍要白试 2 个模型 ×（查重 + 写入）= 4 个子请求（2026-12 实测）
let embeddingCooldownUntil = 0;
const EMBEDDING_COOLDOWN_MS = 10 * 60_000;
const QUOTA_ERROR = /4006|daily free allocation|Too many (?:API requests|subrequests)|insufficient_quota/i;

async function generateEmbedding(env: Bindings, text: string): Promise<number[] | null> {
    if (Date.now() < embeddingCooldownUntil) return null;
    for (const model of EMBEDDING_MODELS) {
        try {
            const embedding = await env.AI.run(model, { text: [text] });
            const vector = embedding.data[0];
            if (vector) return vector;
        } catch (e) {
            console.error(`Embedding failed with ${model}: ${describeError(e)}`);
            if (QUOTA_ERROR.test(describeError(e))) {
                embeddingCooldownUntil = Date.now() + EMBEDDING_COOLDOWN_MS;
                console.error(`Embedding quota/limit hit — skipping embeddings until ${new Date(embeddingCooldownUntil).toISOString()}`);
                break;
            }
        }
    }
    return null;
}

export async function checkByVector(env: Bindings, text: string): Promise<boolean> {
    if (!env.VECTORIZE) return false;

    const tokenEstimate = Math.ceil(text.length / 4);
    const neuronsNeeded = estimateEmbeddingNeurons(tokenEstimate);

    if (!(await checkQuota(env, neuronsNeeded))) return false;

    const vector = await generateEmbedding(env, text);
    if (!vector) return false;

    await recordUsage(env, neuronsNeeded);

    try {
        const matches = await env.VECTORIZE.query(vector, { topK: 1, returnMetadata: false });
        if (matches.count === 0) return false;

        return matches.matches[0]?.score !== undefined && matches.matches[0].score > 0.95;
    } catch (e) {
        console.error('Vectorize query failed:', e);
        return false;
    }
}

export async function checkDuplicate(env: Bindings, title: string, description?: string): Promise<boolean> {
    const text = dedupText(title, description);

    if (await checkByHash(env, text)) return true;
    return checkByVector(env, text);
}

export async function storeDedupHash(env: Bindings, newsId: number, title: string, description?: string): Promise<void> {
    const normalized = dedupText(title, description);
    const hash = computeHash(normalized);
    const db = getDb(env);

    try {
        await db.update(newsItems)
            .set({ dedup_hash: hash })
            .where(eq(newsItems.id, newsId));
    } catch (e) {
        console.error('Failed to store dedup hash:', e);
    }

    if (!env.VECTORIZE) return;

    const tokenEstimate = Math.ceil(normalized.length / 4);
    const neuronsNeeded = estimateEmbeddingNeurons(tokenEstimate);

    if (!(await checkQuota(env, neuronsNeeded))) return;

    const vector = await generateEmbedding(env, normalized);
    if (vector) {
        try {
            await env.VECTORIZE.upsert([{
                id: newsId.toString(),
                values: vector,
            }]);
            await recordUsage(env, neuronsNeeded);
        } catch (e) {
            console.error('Failed to store vector:', e);
        }
    }
}
