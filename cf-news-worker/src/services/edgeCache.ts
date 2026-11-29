import type { Context } from 'hono';
import type { Bindings } from '../types';

type AppContext = Context<{ Bindings: Bindings }>;

/**
 * 读边缘缓存：key 统一带 KV 版本号，新数据入库只需递增版本号即整体失效。
 * 返回 key 供 edgePut 复用，避免二次读 KV。
 * cacheUrl 用于必须自定义 key 形状的端点（如 ai /related 只按 id 缓存）。
 */
export async function edgeGet(
    c: AppContext,
    cacheUrl?: (version: string) => string,
): Promise<{ key: Request; cached: Response | undefined }> {
    const version = await c.env.KV.get('news_cache_ver').catch(() => null) || '0';
    const key = new Request(cacheUrl ? cacheUrl(version) : `${c.req.url}&_cv=${version}`, {
        headers: { 'Accept': 'application/json' },
    });
    return { key, cached: await caches.default.match(key) };
}

/** 写边缘缓存（后台执行，不阻塞响应）。 */
export function edgePut(c: AppContext, key: Request, response: Response): void {
    c.executionCtx.waitUntil(caches.default.put(key, response.clone()));
}

/**
 * 降级兜底：D1 日读配额打满（错误码 7500）时 D1 读全部失败，边缘缓存 60s 过期后
 * 每个请求都 500。成功响应顺手在 Cache API 留一份长 TTL 副本（免费、无写入配额），
 * 失败时原样返回。仅在成功过的 colo 内生效。
 */
const STALE_SUFFIX = '&_stale=1';
const staleKey = (c: AppContext) => new Request(c.req.url + STALE_SUFFIX, { headers: { Accept: 'application/json' } });

export function stalePut(c: AppContext, response: Response): void {
    const copy = new Response(response.clone().body, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=172800' },
    });
    c.executionCtx.waitUntil(caches.default.put(staleKey(c), copy).catch(() => {}));
}

export async function staleGet(c: AppContext): Promise<Response | null> {
    try {
        const cached = await caches.default.match(staleKey(c));
        if (!cached) return null;
        const headers = new Headers(cached.headers);
        headers.set('Cache-Control', 'public, max-age=30');
        headers.set('X-Stale', '1');
        return new Response(cached.body, { headers });
    } catch {
        return null;
    }
}

/**
 * 首屏列表快照（KV，跨 colo）：边缘缓存和 stale 副本都是 per-colo 的，D1 读配额打满时
 * 只有"刚好缓存过该 URL"的 colo 能降级，其余 colo 一律 500（2026-11-29 整天首页白屏）。
 * 成功渲染过的首屏顺手存进 KV，全站共享一份；最多 1 小时写一次，避免吃 KV 1000 写/日配额
 * （3 个 key × 24 次 × 2 写 ≈ 144/日，留出 cron 心跳等既有写入的余量；兜底用的快照陈旧一小时无妨）。
 *
 * 只认默认首屏（无 search/source_id/has_summary/category，lang 限 zh|en|all）：key 里带
 * 任意查询参数的话，匿名请求换着 lang/category 刷就能每个 key 白写 2 次、把 KV 写额度烧光，
 * 而且带过滤的响应存进去会当成全量首屏发给别人。
 */
const SNAPSHOT_TTL_MS = 60 * 60_000;
const SNAPSHOT_KV_TTL = 7 * 24 * 3600;
const SNAPSHOT_LANGS = new Set(['zh', 'en']);

function snapshotKey(c: AppContext): string | null {
    const url = new URL(c.req.url);
    const q = url.searchParams;
    if (q.get('search') || q.get('source_id') || q.get('has_summary')) return null;
    const category = q.get('category');
    if (category && category !== 'all') return null;
    const lang = q.get('lang') || 'all';
    if (lang !== 'all' && !SNAPSHOT_LANGS.has(lang)) return null;
    return `news:snap:${lang}:all`;
}

export function saveSnapshot(c: AppContext, response: Response, page: number): void {
    if (page !== 1) return;
    const key = snapshotKey(c);
    if (!key) return;
    c.executionCtx.waitUntil((async () => {
        const at = await c.env.KV.get(`${key}:at`);
        if (at && Date.now() - Number(at) < SNAPSHOT_TTL_MS) return;
        const body = await response.clone().text();
        await c.env.KV.put(key, body, { expirationTtl: SNAPSHOT_KV_TTL });
        await c.env.KV.put(`${key}:at`, String(Date.now()), { expirationTtl: SNAPSHOT_KV_TTL });
    })().catch(() => {}));
}

export async function readSnapshot(c: AppContext, page: number): Promise<Response | null> {
    if (page !== 1) return null;
    const key = snapshotKey(c);
    if (!key) return null;
    const body = await c.env.KV.get(key).catch(() => null);
    if (!body) return null;
    return new Response(body, {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30', 'X-Stale': '1' },
    });
}