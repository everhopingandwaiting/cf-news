import { Hono } from 'hono';
import { like, or, desc } from 'drizzle-orm';
import { Bindings, JWTPayload } from '../types';
import { verifyJWT, signToken } from './auth';
import { getDb } from '../db';
import { newsItems } from '../db/schema';
import { callAI } from '../services/aiProvider';
import { fetchRichArticleContent } from '../services/contentFetcher';
import { getCache, setCache } from '../services/cache';

/**
 * 粘贴板的非 WebSocket 端点：
 * - /secret*      一次性取件码（服务端只碰密文，见 durable-objects/secretRoom.ts）
 * - /pair         扫码配对：签发 10 分钟短期 token，手机扫后直接进入同一账号
 * - /link-insight 粘贴任意链接 → 抓正文 → AI 摘要 + 站内相关新闻（KV 缓存 6h）
 */
const clipboard = new Hono<{ Bindings: Bindings }>();

const PAIR_TOKEN_TTL_SECONDS = 10 * 60;
const LINK_CACHE_TTL_SECONDS = 6 * 60 * 60;

async function getPayload(c: any): Promise<JWTPayload | null> {
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    return verifyJWT(authHeader.substring(7), c.env.JWT_SECRET);
}

function secretStub(env: Bindings): DurableObjectStub {
    // 全局单实例：取件码要能被另一个账号读到，不能按 uid 分片
    return env.CLIPBOARD_SECRETS.get(env.CLIPBOARD_SECRETS.idFromName('global'));
}

async function proxySecret(env: Bindings, path: '/put' | '/take', body: unknown): Promise<Response> {
    const res = await secretStub(env).fetch(`https://secret${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    return new Response(await res.text(), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
    });
}

/** 生成取件码。前端已用取件码派生的密钥加密内容，这里只转发密文。 */
clipboard.post('/secret', async (c) => {
    const payload = await getPayload(c);
    if (!payload) return c.json({ error: '未授权' }, 401);
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ error: '无效请求' }, 400);
    return proxySecret(c.env, '/put', body);
});

/** 凭取件码取走内容：一次性，取到即删。 */
clipboard.post('/secret/take', async (c) => {
    const payload = await getPayload(c);
    if (!payload) return c.json({ error: '未授权' }, 401);
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ error: '无效请求' }, 400);
    return proxySecret(c.env, '/take', body);
});

/** 扫码配对：给自己的手机签发一个短期 token。等同于一次 10 分钟的登录。 */
clipboard.post('/pair', async (c) => {
    const payload = await getPayload(c);
    if (!payload) return c.json({ error: '未授权' }, 401);
    const exp = Math.floor(Date.now() / 1000) + PAIR_TOKEN_TTL_SECONDS;
    const token = await signToken({ ...payload, exp }, c.env.JWT_SECRET);
    const origin = new URL(c.req.url).origin;
    return c.json({
        url: `${origin}/#clipjoin=${encodeURIComponent(token)}`,
        token,
        expiresAt: exp * 1000,
    });
});

function sha256Hex(text: string): Promise<string> {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
        .then(buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join(''));
}

function titleFromHtml(html: string): string {
    // 抓回来的是 <article> 片段，通常没有 <title>，退到 h1
    const m = html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)
        || html.match(/<h1[^>]*>([\s\S]{0,300}?)<\/h1>/i);
    return m ? m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
}

/** 取标题里最长的几个词做站内标题匹配（LIKE 兜底，够用且不碰 FTS 分词差异）。 */
function keywordsOf(title: string): string[] {
    return Array.from(new Set(
        title
            .split(/[\s,，。、：:；;!！?？“”"'()（）\[\]【】|/\\-]+/)
            .map(w => w.replace(/[%_\\]/g, '').trim())
            .filter(w => w.length >= 2)
            .sort((a, b) => b.length - a.length),
    )).slice(0, 3);
}

clipboard.post('/link-insight', async (c) => {
    const payload = await getPayload(c);
    if (!payload) return c.json({ error: '未授权' }, 401);

    const body = await c.req.json().catch(() => null) as any;
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!/^https?:\/\//i.test(url) || url.length > 2000) return c.json({ error: '链接无效' }, 400);

    const cacheKey = `link_insight:${await sha256Hex(url)}`;
    const cached = await getCache(getDb(c.env), cacheKey).catch(() => null);
    if (cached) {
        try { return c.json({ ...JSON.parse(cached), cached: true }); } catch {}
    }

    const article = await fetchRichArticleContent(url).catch(() => null);
    if (!article?.text || article.text.length < 80) return c.json({ error: '抓不到正文，可能被站点拦截' }, 422);

    const title = titleFromHtml(article.html) || url;
    const summary = await callAI(c.env, `标题：${title}\n\n正文：\n${article.text.slice(0, 6000)}`, {
        system_prompt: '你是新闻编辑。用中文把这篇内容压缩成 3-5 句摘要，先说结论再说关键细节，不要复述标题，不要加自己的评价。',
        max_tokens: 500,
        news_title: title,
    });
    if (!summary) return c.json({ error: 'AI 摘要失败，稍后再试' }, 503);

    const keywords = keywordsOf(title);
    let related: { id: number; title: string; url: string | null; published_at: string | null }[] = [];
    if (keywords.length > 0) {
        const db = getDb(c.env);
        related = await db
            .select({ id: newsItems.id, title: newsItems.title, url: newsItems.url, published_at: newsItems.published_at })
            .from(newsItems)
            .where(or(...keywords.map(k => like(newsItems.title, `%${k}%`))))
            .orderBy(desc(newsItems.published_at))
            .limit(5)
            .all();
    }

    const result = { title, summary: summary.trim(), related };
    await setCache(getDb(c.env), cacheKey, JSON.stringify(result), LINK_CACHE_TTL_SECONDS).catch(() => {});
    return c.json({ ...result, cached: false });
});

export default clipboard;
