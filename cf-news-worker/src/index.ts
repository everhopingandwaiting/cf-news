import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { Bindings } from './types';

import authRoutes from './routes/auth';
import newsRoutes from './routes/news';
import userRoutes from './routes/user';
import commentsRoutes from './routes/comments';
import entitiesRoutes from './routes/entities';
import adminRoutes from './routes/admin';
import aiRoutes from './routes/ai';
import operationRoutes from './routes/operations';
import favoritesRoutes from './routes/favorites';
import historyRoutes from './routes/history';
import trendingRoutes from './routes/trending';

import { fetchNews } from './services/newsFetcher';
import { sendDailyDigest } from './services/emailDigest';
import { generateDailyDigest } from './services/aiSearch';
import { verifyJWT } from './routes/auth';
import { handleNewsQueue } from './services/queueConsumer';
import { refreshTrendingTopics } from './services/trending';
import { checkRadarPush } from './services/radarPush';
import { generatePendingSummaries, warmPerspectives } from './services/summarizer';
import { refreshModelCatalog } from './services/modelRefresher';
import { runRetention } from './services/retention';
import { evictBatch, describeError } from './services/archive';
import { runDailyMaintenance } from './services/maintenance';
import { setCache } from './services/cache';
import { probeZenFree } from './services/aiProvider';
import {
    FETCH_CRON,
    FETCH_HEARTBEAT_STALE_MINUTES,
    NEWS_STALE_MINUTES,
} from './cronSchedule';

import clipboardRoutes from './routes/clipboard';
import { handleImageProxy } from './routes/image';
import { handleScreenshot } from './routes/screenshot';
import { handleShare } from './routes/share';
import { handleInboundEmail } from './routes/emailInbound';
import { getDb } from './db';
import { newsItems, cronHeartbeat } from './db/schema';
import { sql, eq } from 'drizzle-orm';

export { ClipboardRoom } from './durable-objects/clipboard';
export { SecretRoom } from './durable-objects/secretRoom';
export { CommentsRoom } from './durable-objects/comments';
export { PipingRoom } from './durable-objects/piping';
export { BackfillWorkflow } from './workflows/backfillWorkflow';

const app = new Hono<{ Bindings: Bindings }>();

async function checkApiRateLimit(request: Request, env: Bindings): Promise<Response | null> {
    const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
    const { success } = await env.GLOBAL_RATE_LIMITER.limit({ key: ip });
    return success ? null : new Response('Rate limit exceeded', { status: 429 });
}

// Global rate limiting middleware (100 req/min per IP)
app.use('/api/*', async (c, next) => {
    const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || 'unknown';
    const { success } = await c.env.GLOBAL_RATE_LIMITER.limit({ key: ip });
    if (!success) {
        return c.json({ error: 'Rate limit exceeded' }, 429);
    }
    await next();
});

app.use('/api/*', cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
}));

app.route('/api/auth', authRoutes);
app.route('/api/news', trendingRoutes);
app.route('/api/news', entitiesRoutes);
app.route('/api/news', newsRoutes);
app.route('/api/comments', commentsRoutes);

app.use('/api/user/*', async (c, next) => {
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return c.json({ error: 'Unauthorized' }, 401);
    }
    await next();
});
app.route('/api/user', userRoutes);
app.route('/api/user/favorites', favoritesRoutes);
app.route('/api/user/history', historyRoutes);

// Admin routes (require auth + admin role)
app.use('/api/admin/*', async (c, next) => {
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return c.json({ error: 'Unauthorized' }, 401);
    }
    const payload = await verifyJWT(authHeader.substring(7), c.env.JWT_SECRET);
    if (!payload || payload.role !== 'admin') {
        return c.json({ error: '无权限' }, 403);
    }
    await next();
});
app.route('/api/admin', adminRoutes);

app.route('/api/ai', aiRoutes);
app.route('/api/clipboard', clipboardRoutes);
app.route('/api', operationRoutes);

import ttsRoutes from './routes/tts';
app.route('/api', ttsRoutes);

app.get('/api/health', (c) => {
    return c.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 数据新鲜度健康检查：供外部监控（UptimeRobot / cron-job）探测。检测两个维度：
// 1) 最近是否有新新闻入库（news_items 停滞 >6h 视为异常）
// 2) cron 调度是否仍触发（fetch cron 心跳缺失 >2h 视为异常）
app.get('/api/health/feed', async (c) => {
    const db = getDb(c.env);
    const now = Date.now();
    const problems: string[] = [];

    // D1 失效（如配额耗尽）→ 503 而非 500/200 假健康，供监控区分瞬时故障
    let newsRow;
    try {
        newsRow = await db.select({ ts: newsItems.created_at })
            .from(newsItems).orderBy(sql`created_at DESC`).limit(1).get();
    } catch (e) {
        console.error('health/feed news query failed:', e);
        return c.json({ error: 'D1 unavailable', detail: String(e), timestamp: new Date().toISOString() }, 503);
    }
    const lastNewsMs = newsRow?.ts ? parseDbTs(newsRow.ts) : 0;
    const newsAgeMin = lastNewsMs ? Math.round((now - lastNewsMs) / 60000) : -1;
    if (newsAgeMin < 0 || newsAgeMin > NEWS_STALE_MINUTES) {
        problems.push(`news_items stale (age=${newsAgeMin}min)`);
    }

    // 心跳读取：KV 优先（cron 写路径已先写 KV），miss 时回退 D1
    let hbTs: string | null = null;
    try {
        hbTs = await c.env.KV.get(`cron_hb:${FETCH_CRON}`);
    } catch (e) {
        console.error('health/feed KV heartbeat read failed:', e);
    }
    if (!hbTs) {
        try {
            const hbRow = await db.select({ ts: cronHeartbeat.last_fired_at })
                .from(cronHeartbeat).where(eq(cronHeartbeat.cron_name, FETCH_CRON)).get();
            hbTs = hbRow?.ts || null;
        } catch (e) {
            console.error('health/feed D1 heartbeat query failed:', e);
            return c.json({ error: 'D1 unavailable', detail: String(e), timestamp: new Date().toISOString() }, 503);
        }
    }
    const hbMs = hbTs ? parseDbTs(hbTs) : 0;
    const hbAgeMin = hbMs ? Math.round((now - hbMs) / 60000) : -1;
    if (hbAgeMin < 0 || hbAgeMin > FETCH_HEARTBEAT_STALE_MINUTES) {
        problems.push(`fetch cron heartbeat stale (age=${hbAgeMin}min)`);
    }

    return c.json({
        ok: problems.length === 0,
        lastNewsAt: newsRow?.ts || null,
        newsAgeMinutes: newsAgeMin,
        lastFetchCronAt: hbTs || null,
        fetchCronAgeMinutes: hbAgeMin,
        problems,
        timestamp: new Date().toISOString(),
    });
});

app.get('/api/config', (c) => {
    // VAPID_PUBLIC_KEY 是 hex 编码的 65 字节未压缩 P-256 点，转为 base64url 供前端 pushManager.subscribe
    const vapidHex = c.env.VAPID_PUBLIC_KEY || '';
    let vapidPublicKey = '';
    if (vapidHex) {
        const bytes = new Uint8Array(vapidHex.length / 2);
        for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(vapidHex.slice(i * 2, i * 2 + 2), 16);
        let bin = '';
        bytes.forEach(b => bin += String.fromCharCode(b));
        vapidPublicKey = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }
    return c.json({
        turnstileSiteKey: c.env.TURNSTILE_SITE_KEY || '',
        vapidPublicKey,
    });
});

export default {
    async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
        const reqUrl = new URL(request.url);

        // Image proxy — fetch external images through CF edge cache
        if (reqUrl.pathname === '/api/image' && reqUrl.searchParams.has('url')) {
            const resp = await handleImageProxy(request, env);
            if (resp) return resp;
        }

        // Share endpoint — OG preview for social media crawlers
        if (reqUrl.pathname.startsWith('/share/')) {
            const resp = await handleShare(request, env);
            if (resp) return resp;
        }

        // WebSocket upgrade for real-time comments
        if (reqUrl.pathname === '/api/comments/ws') {
            const limited = await checkApiRateLimit(request, env);
            if (limited) return limited;
            const token = reqUrl.searchParams.get('token');
            const newsId = reqUrl.searchParams.get('newsId');
            if (!token || !newsId) return new Response('Missing params', { status: 401 });
            const payload = await verifyJWT(token, env.JWT_SECRET);
            if (!payload) return new Response('Invalid token', { status: 403 });
            const user = await import('./db').then(m => {
                const db = m.getDb(env);
                return import('./db/schema').then(s => import('drizzle-orm').then(d => 
                    db.select({ username: s.users.username }).from(s.users).where(d.eq(s.users.id, payload.sub)).get()
                ));
            });
            if (!user) return new Response('User not found', { status: 404 });
            const stub = env.COMMENTS.get(env.COMMENTS.idFromName(newsId));
            const wsUrl = new URL(request.url);
            wsUrl.searchParams.set('uid', String(payload.sub));
            wsUrl.searchParams.set('newsId', newsId);
            wsUrl.searchParams.set('username', user.username || payload.email);
            return stub.fetch(new Request(wsUrl.toString(), request));
        }

        // WebSocket upgrade for clipboard sharing
        if (reqUrl.pathname === '/api/clipboard/ws') {
            const limited = await checkApiRateLimit(request, env);
            if (limited) return limited;
            const token = reqUrl.searchParams.get('token');
            if (!token) return new Response('Missing token', { status: 401 });
            const payload = await verifyJWT(token, env.JWT_SECRET);
            if (!payload) return new Response('Invalid token', { status: 403 });
            const stub = env.CLIPBOARD.get(env.CLIPBOARD.idFromName(String(payload.sub)));
            const wsUrl = new URL(request.url);
            wsUrl.searchParams.delete('token');
            wsUrl.searchParams.set('uid', String(payload.sub));
            return stub.fetch(new Request(wsUrl.toString(), request));
        }

        // Screenshot via Browser Rendering
        if (reqUrl.pathname === '/api/screenshot' && reqUrl.searchParams.has('url')) {
            const resp = await handleScreenshot(request, env);
            if (resp) return resp;
        }

        // HTTP piping for file transfer (PUT upload / GET download)
        const pipingMatch = reqUrl.pathname.match(/^\/api\/piping\/(upload|download)\/(.+)$/);
        if (pipingMatch) {
            const limited = await checkApiRateLimit(request, env);
            if (limited) return limited;
            const authHeader = request.headers.get('Authorization');
            const token = authHeader?.startsWith('Bearer ')
                ? authHeader.substring(7)
                : null;
            if (!token) return new Response('Missing token', { status: 401 });
            const payload = await verifyJWT(token, env.JWT_SECRET);
            if (!payload) return new Response('Invalid token', { status: 403 });
            const stub = env.PIPING.get(env.PIPING.idFromName(`${payload.sub}:${pipingMatch[2]}`));
            const pipingUrl = new URL(request.url);
            return stub.fetch(new Request(pipingUrl.toString(), request));
        }

        if (reqUrl.pathname.startsWith('/api/')) {
            return app.fetch(request, env, ctx);
        }
        // SPA: serve index.html with no-cache so browsers always get latest JS hashes
        if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
            const res = await app.fetch(request, env, ctx);
            const headers = new Headers(res.headers);
            headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
        }
        // Non-API routes are handled by [assets] with SPA fallback
        return app.fetch(request, env, ctx);
    },

    async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext): Promise<void> {
        if (event.cron === FETCH_CRON) {
            console.log('Fetch cron fired, fetching news...');
            // skipSummary=true：抓取只入队 fetch_source，摘要全部交给 summary cron
            // (*/5 * * * *)。之前 skipSummary=false 会让 saveNewsItems 为每条新文章同步
            // 入队 generate_summary，consumer 处理时每条遍历 8 providers×2 models
            // 的外部 fetch 会爆 Worker 50-subrequest 限制（实测每小时 40-53 次
            // "Too many subrequests"），堆积的毒消息把 fetch_source 挤到队尾饿死。
            ctx.waitUntil(fetchNews(env, true));
        } else if (event.cron === '*/15 * * * *') {
            console.log('Trending cron fired, refreshing topics...');
            // 落快照：LLM 失败/无命中也要留下证据，否则断更无从判断（2026-11-19 事故）
            ctx.waitUntil(refreshTrendingTopics(env).then(r =>
                recordCronSnapshot(env, 'trending:last', r).catch(() => {})));
            // 新闻雷达关键词命中检查 → 触发 Web Push 通知
            ctx.waitUntil(checkRadarPush(env));
            // 观点光谱预热：每轮 1 篇、每日上限 30（失败不重试）
            ctx.waitUntil(warmPerspectives(env).catch(() => {}));
        } else if (event.cron === '0 8 * * *') {
            // Retention 复用每日 digest 触发器：Workers Free 每账号限 5 个 cron
            // triggers（fetch/summary/trending/digest/model-sync 已占满），无法注册
            // 独立的 `10 4 * * *`。纯 D1 删除/更新不占 fetch 子请求预算；失败次日重试。
            console.log('Retention (piggyback on daily digest): pruning old content...');
            // 冷热分库驱逐挂在 retention 之后（顺序依赖）：retention 先把 >30d 的
            // content 置 NULL，evict 再搬 >热窗口 的行 → 归档库不背正文大字段。
            // evict 自带 enabled 开关 + 日额度帽，未开启/超帽时立即返回。
            //
            // 结果落盘 + 自愈：2026-10-15 观测到 08:00 这次调用里 retention 跑完
            // 但驱逐段没执行（与 digest/email 同 invocation，被平台掐断），且无
            // 任何痕迹。因此① 每步写 kv_cache 快照；② */5 cron 会重试驱逐直到
            // 当日额度用满（见下方 summary cron 分支）。
            ctx.waitUntil((async () => {
                try {
                    const r = await runRetention(env);
                    console.log(`Retention: contentCleared=${r.contentCleared}, logsDeleted=${r.logsDeleted}, batches=${r.batches}`);
                    await recordCronSnapshot(env, 'retention:last', { ...r });
                } catch (e) {
                    console.error('Retention failed:', e);
                    // retention 失败则不驱逐：正文未清理，搬进归档库会背大字段
                    await recordCronSnapshot(env, 'retention:last', { error: describeError(e) });
                    await recordCronSnapshot(env, 'archive:evict:last', {
                        moved: 0, batches: 0, error: `retention 失败，驱逐未执行: ${describeError(e)}`,
                    });
                    return;
                }
                try {
                    const r = await evictBatch(env);
                    console.log(`Archive evict: moved=${r.moved}, batches=${r.batches}${r.reason ? `, reason=${r.reason}` : ''}${r.error ? `, error=${r.error}` : ''}`);
                } catch (e) {
                    // evictBatch 内部已捕获并落盘，这里只兜底未预期异常
                    console.error('Archive evict failed:', e);
                    await recordCronSnapshot(env, 'archive:evict:last', {
                        moved: 0, batches: 0, error: describeError(e),
                    });
                }
            })());
            console.log('Daily digest cron fired, generating digest...');
            ctx.waitUntil(generateDailyDigest(env).then(r => console.log(`Digest: ${r ? 'generated' : 'skipped'}`)));
            console.log('Daily digest email cron fired, sending emails...');
            ctx.waitUntil(sendDailyDigest(env).then(r => console.log(`Digest: sent=${r.sent}, failed=${r.failed}`)));
        } else if (event.cron === '*/5 * * * *') {
            // Summary cron: 唯一生成摘要的入口（fetch cron 已 skipSummary=true，
            // 不再入队 generate_summary）。独立调度保证每次调用有自己的 subrequest 预算。
            console.log('Summary cron fired, generating pending summaries...');
            ctx.waitUntil(generatePendingSummaries(env));
            // 每日维护自愈：08:00 那份（与 digest/email 同 invocation）可能被平台
            // 掐断或子请求预算被 digest 吃光（2026-11-04 起 retention 快照连续停更
            // 即此原因）。此处 09:00 后每 5 分钟重试 retention→evict 直到当日完成。
            // 超帽/未到点立即返回（≈2 次读），常态开销可忽略。
            // zen 免费额度的每日探测（一天一次，跨 cron 由 kv dateKey 守卫）
            ctx.waitUntil(probeZenFree(env).catch(e => console.error('Zen probe failed:', e)));
            ctx.waitUntil(
                runDailyMaintenance(env)
                    .then(r => {
                        if (r.ran) {
                            console.log(
                                `Daily maintenance: contentCleared=${r.retention?.contentCleared}, `
                                + `logsDeleted=${r.retention?.logsDeleted}, evict moved=${r.evict?.moved}, `
                                + `prune pruned=${r.prune?.pruned}`,
                            );
                        }
                    })
                    .catch(e => console.error('Daily maintenance failed:', e))
            );
        } else if (event.cron === '0 */6 * * *') {
            // Model-sync cron: 自动刷新 provider_models 目录（/models reconcile +
            // 质量探针 + 证据裁剪）。独立调度（与 fetch/summary cron 分开）保证
            // 每次调用有自己的 subrequest 预算，避免抢爆 50-subrequest 上限。
            console.log('Model-sync cron fired, refreshing model catalog...');
            ctx.waitUntil(refreshModelCatalog(env).then(r =>
                console.log(`Model-sync: reconciled=${r.reconciled.length}, probed=${r.probed.length}, pruned=${r.pruned.length}`)
            ));
        } else {
            console.log(`Unknown cron fired: ${event.cron}`);
        }
        // 记录 cron 触发心跳，供 /api/health/feed 检测调度停摆（best-effort）
        ctx.waitUntil(recordCronHeartbeat(env, event.cron).catch((e) => console.error('heartbeat write failed:', e)));
    },

    async queue(batch: MessageBatch<any>, env: Bindings): Promise<void> {
        await handleNewsQueue(batch, env);
    },

    // Email Routing 入站：digest@slivermoss.site 的退订/回复邮件处理
    async email(message: ForwardableEmailMessage, env: Bindings): Promise<void> {
        await handleInboundEmail(message, env);
    }
};

/**
 * 落盘 cron 子任务结果快照（best-effort）。
 *
 * 2026-10 事故：08:00 调用里 retention 跑完、驱逐未执行，而控制台日志在本环境
 * 读不到（wrangler tail 超时）。快照让运维只看 kv_cache 就能判断子任务到底跑没跑、
 * 跑失败的原因是什么——`retention:last` / `archive:evict:last` 的 `at` 停更即告警。
 */
async function recordCronSnapshot(env: Bindings, key: string, payload: Record<string, unknown>): Promise<void> {
    try {
        await setCache(getDb(env), key, JSON.stringify({ at: new Date().toISOString(), ...payload }), 7 * 24 * 3600);
    } catch (e) {
        console.error(`cron snapshot write failed (${key}):`, e);
    }
}

/** 记录 cron 心跳：先写 KV（读路径首选），再写 D1（回退），两步都 best-effort */
async function recordCronHeartbeat(env: Bindings, cron: string): Promise<void> {
    const ts = new Date().toISOString();
    try {
        await env.KV.put(`cron_hb:${cron}`, ts);
    } catch (e) {
        console.error('KV heartbeat write failed:', e);
    }
    try {
        const db = getDb(env);
        await db.run(sql`INSERT OR REPLACE INTO cron_heartbeat (cron_name, last_fired_at) VALUES (${cron}, ${ts})`);
    } catch (e) {
        console.error('D1 heartbeat write failed:', e);
    }
}

/** 解析 D1 存储的时间戳：兼容 ISO 带 Z 与 "YYYY-MM-DD HH:MM:SS"（无时区后缀按 UTC 处理） */
function parseDbTs(ts: string | number): number {
    if (typeof ts === 'number') return ts;
    const s = String(ts).trim();
    const iso = s.includes('T') ? s : s.replace(' ', 'T');
    const withZone = iso.endsWith('Z') ? iso : `${iso}Z`;
    const ms = new Date(withZone).getTime();
    return Number.isFinite(ms) ? ms : 0;
}
