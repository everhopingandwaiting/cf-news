import { Bindings } from '../types';
import { eq, sql } from 'drizzle-orm';
import { getDb } from '../db';
import { appConfig, providerModels, providers, aiCallLog } from '../db/schema';
import { getCache, setCache } from './cache';

const DEFAULT_FAILED_MODEL_TTL_SECONDS = 120;
// Key 失效（401/403）是 Provider 级问题：Key 属于整个 Provider，不是某个模型。
// 一旦 Key 无效/过期/无权，该 Provider 的每个模型都会同样失败，逐个撞墙纯属
// 白烧 subrequest。因此直接长时间（默认 7 天）禁用整条 Provider 链，直到手动
// 更换 Key 后手动解除禁用（或等待 TTL 到期自动恢复）。
const DEFAULT_PROVIDER_DISABLE_TTL_SECONDS = 7 * 24 * 60 * 60;

export async function getConfig(env: Bindings, key: string): Promise<string | null> {
    const db = getDb(env);
    try {
        const row = await db.select({ value: appConfig.value })
            .from(appConfig)
            .where(eq(appConfig.key, key))
            .get();
        return row?.value || null;
    } catch {}
    return null;
}

export async function getConfigInt(env: Bindings, key: string, def: number): Promise<number> {
    const v = await getConfig(env, key);
    if (!v) return def;
    const parsed = parseInt(v, 10);
    return Number.isFinite(parsed) ? parsed : def;
}

export async function getProviderOrder(env: Bindings): Promise<string[]> {
    const order = await getConfig(env, 'provider_order');
    return order ? order.split(',').map(s => s.trim()) : ['groq', 'cloudflare', 'openrouter', 'nvidia', 'mango'];
}

export interface ModelSpec {
    model_id: string;
    context_size: number;
    max_output: number;
}

export async function getModelSpecs(env: Bindings, provider: string, type?: string): Promise<ModelSpec[]> {
    const db = getDb(env);
    try {
        const cond = type
            ? sql`provider = ${provider} AND enabled = 1 AND type = ${type}`
            : sql`provider = ${provider} AND enabled = 1`;
        const rows = await db.select({
            model_id: providerModels.model_id,
            context_size: providerModels.context_size,
            max_output: providerModels.max_output,
        })
            .from(providerModels)
            .where(cond)
            // 同分时付费模型优先于免费模型（is_free=0 排前），避免限流/易失效的
            // 免费模型抢在付费主力前被调用，导致整 provider 被 429 级联封锁
            .orderBy(sql`score DESC, is_free ASC`)
            .all();
        return rows.map(r => ({
            model_id: r.model_id,
            context_size: r.context_size ?? 131072,
            max_output: r.max_output ?? 4096,
        }));
    } catch (e) {
        console.error(`getModelSpecs error for ${provider}:`, e);
        return [];
    }
}

export async function getModels(env: Bindings, provider: string, type?: string): Promise<string[]> {
    if (await isProviderDisabled(env, provider)) return [];
    if (await isProviderBlocked(env, provider)) return [];
    return (await getModelSpecs(env, provider, type)).map(s => s.model_id);
}

export async function getProviderInfo(env: Bindings, name: string): Promise<{ base_url: string; api_key: string } | null> {
    if (await isProviderDisabled(env, name)) {
        console.log(`Provider ${name} disabled (key invalid)`);
        return null;
    }
    const db = getDb(env);
    try {
        const row = await db.select({
            base_url: providers.base_url,
            api_key_env: providers.api_key_env,
            expires_at: providers.expires_at,
        }).from(providers)
            .where(sql`name = ${name} AND enabled = 1`)
            .get();

        if (!row) return null;
        if (row.expires_at && new Date(row.expires_at) < new Date()) {
            console.log(`Provider ${name} expired at ${row.expires_at}`);
            return null;
        }
        let apiKey = '';
        if (row.api_key_env) {
            apiKey = (env as any)[row.api_key_env] || '';
        }
        // 空 api_key_env = 免鉴权网关（opencode zen 免费档：不带 Authorization 也接受，
        // 额度按出口 IP 计），只在配了 env 名却拿不到值时跳过
        if (row.api_key_env && !apiKey) return null;
        return { base_url: row.base_url, api_key: apiKey };
    } catch (e) {
        console.error(`getProviderInfo error for ${name}:`, e);
        return null;
    }
}

function failedModelKey(provider: string, model: string): string {
    return `${provider}:${model}`;
}

// Platform-level errors that are NOT the model's fault — must not poison the
// failed-model list. "Too many subrequests" fires when a single Worker
// invocation exceeds the subrequest cap (50 free / 1000 paid), which cascades
// into every subsequent AI attempt failing and getting blamed on the model.
function isInfraError(err: unknown): boolean {
    const msg = String(err);
    return msg.includes('Too many subrequests')
        || msg.includes('CPU time limit exceeded')
        || msg.includes('Subrequest');
}

export async function getFailed(env: Bindings, provider?: string): Promise<string[]> {
    const db = getDb(env);
    try {
        const row = await db.select({ value: appConfig.value })
            .from(appConfig)
            .where(eq(appConfig.key, 'ai_failed_models'))
            .get();
        if (!row) return [];
        const data = JSON.parse(row.value);
        if (Array.isArray(data)) return [];
        if (!data.models || typeof data.models !== 'object') return [];
        const now = Math.floor(Date.now() / 1000);
        const ttl = await getConfigInt(env, 'ai_failed_model_ttl_seconds', DEFAULT_FAILED_MODEL_TTL_SECONDS);
        return Object.entries(data.models)
            .filter(([, ts]) => now - (ts as number) < ttl)
            .map(([key]) => {
                if (!provider) return key;
                const prefix = `${provider}:`;
                return key.startsWith(prefix) ? key.slice(prefix.length) : '';
            })
            .filter(Boolean);
    } catch { return []; }
}

export async function markFailed(env: Bindings, model: string, provider: string): Promise<void> {
    try {
        const db = getDb(env);
        const now = Math.floor(Date.now() / 1000);
        const row = await db.select({ value: appConfig.value })
            .from(appConfig)
            .where(eq(appConfig.key, 'ai_failed_models'))
            .get();
        const models: Record<string, number> = {};
        if (row) {
            try {
                const data = JSON.parse(row.value);
                if (data.models && typeof data.models === 'object') {
                    Object.assign(models, data.models);
                }
            } catch {}
        }
        const ttl = await getConfigInt(env, 'ai_failed_model_ttl_seconds', DEFAULT_FAILED_MODEL_TTL_SECONDS);
        let changed = false;
        for (const [m, ts] of Object.entries(models)) {
            if (now - ts >= ttl) { delete models[m]; changed = true; }
        }
        const key = failedModelKey(provider, model);
        if (!models[key]) {
            models[key] = now;
            changed = true;
        }
        if (changed) {
            const entries = Object.entries(models)
                .sort(([, a], [, b]) => b - a)
                .slice(0, 50);
            const trimmed = Object.fromEntries(entries);
            await db.run(sql`INSERT OR REPLACE INTO app_config (key, value) VALUES ('ai_failed_models', ${JSON.stringify({ models: trimmed })})`);
        }
    } catch (e) {
        console.error('markFailed error:', e);
    }
}

// Provider 级封锁：限流（HTTP 429 / "Free usage exceeded" 等）是整个 provider
// 的问题，不是单个模型的锅。用一个保留字模型名 `*` 标记整条 provider 链冻结，
// TTL 内 getAvailableModelSpecs/getModels 直接返回空，cron 的后续 batch 不再
// 逐个尝试该 provider 的其他模型（免费模型限流时逐个撞墙 = 白烧 subrequest）。
const PROVIDER_BLOCK_MODEL = '*';

export async function markProviderFailed(env: Bindings, provider: string): Promise<void> {
    await markFailed(env, PROVIDER_BLOCK_MODEL, provider);
}

export async function isProviderBlocked(env: Bindings, provider: string): Promise<boolean> {
    const failed = await getFailed(env, provider);
    return failed.includes(PROVIDER_BLOCK_MODEL);
}

// Key 失效持久化：存到独立的 `ai_provider_disabled` key（JSON { provider: epoch }），
// 与限流用的 `ai_failed_models` 分离，语义更清晰，也便于手动解除（删除该 key）。
async function readDisabled(env: Bindings): Promise<Record<string, number>> {
    try {
        const db = getDb(env);
        const row = await db.select({ value: appConfig.value })
            .from(appConfig)
            .where(eq(appConfig.key, 'ai_provider_disabled'))
            .get();
        if (row && typeof row.value === 'string' && row.value.startsWith('{')) {
            return JSON.parse(row.value);
        }
    } catch {}
    return {};
}

export async function isProviderDisabled(env: Bindings, provider: string): Promise<boolean> {
    const map = await readDisabled(env);
    if (!(provider in map)) return false;
    const ttl = await getConfigInt(env, 'ai_provider_disable_ttl_seconds', DEFAULT_PROVIDER_DISABLE_TTL_SECONDS);
    const now = Math.floor(Date.now() / 1000);
    return now - map[provider] < ttl;
}

export async function markProviderKeyFailed(env: Bindings, provider: string): Promise<void> {
    try {
        const db = getDb(env);
        const map = await readDisabled(env);
        map[provider] = Math.floor(Date.now() / 1000);
        await db.run(sql`INSERT OR REPLACE INTO app_config (key, value) VALUES ('ai_provider_disabled', ${JSON.stringify(map)})`);
    } catch (e) {
        console.error(`markProviderKeyFailed error for ${provider}:`, e);
    }
}

// Key 失效特征：HTTP 401/403，或响应体常见的鉴权失败文案。
// 命中即长期禁用整条 provider 链（markProviderKeyFailed），不是只冷却当前模型——
// Key 属于 Provider，任何模型用同一把 Key 都会同样失败。
function isKeyError(status: number, body: string): boolean {
    if (status === 401 || status === 403) return true;
    const lower = body.toLowerCase();
    return lower.includes('invalid api key')
        || lower.includes('unauthorized')
        || lower.includes('authentication failed')
        || lower.includes('invalid key')
        || lower.includes('forbidden');
}

// 模型级错误特征：HTTP 400/404，且响应体确认是「模型不存在/不可用/无效」，
// 而非请求本身的其他问题（如参数错误）。这类错误是单个模型的锅，只标记该模型。
function isModelError(status: number, body: string): boolean {
    if (status !== 400 && status !== 404) return false;
    const lower = body.toLowerCase();
    return lower.includes('model not found')
        || lower.includes('model_not_found')
        || lower.includes('does not exist')
        || lower.includes('model unavailable')
        || lower.includes('unknown model')
        || lower.includes('model not exist')
        || lower.includes('invalid model');
}

export async function logAICall(env: Bindings, data: {
    provider: string; model?: string; news_id?: number; news_title?: string;
    prompt_length: number; response_length: number; response_preview?: string;
    duration_ms: number; success: boolean; error?: string;
}) {
    // AI 调用遥测：非阻塞写入 Analytics Engine（provider/model/成功与否/耗时都在此作用域内）
    if (env.ANALYTICS) {
        env.ANALYTICS.writeDataPoint({
            indexes: [],
            blobs: ['ai_call', data.provider, data.model || '', data.success ? 'ok' : 'fail'],
            doubles: [data.duration_ms, 1],
        });
    }
    const db = getDb(env);
    try {
        await db.insert(aiCallLog).values({
            provider: data.provider,
            model: data.model || null,
            news_id: data.news_id || null,
            news_title: data.news_title || null,
            prompt_length: data.prompt_length,
            response_length: data.response_length,
            response_preview: data.response_preview?.substring(0, 200) || null,
            duration_ms: data.duration_ms,
            success: data.success ? 1 : 0,
            error: data.error || null,
        });
    } catch (e) { console.error('Log insert error:', e); }
}

async function getMaxModelsPerProvider(env: Bindings): Promise<number> {
    const configured = await getConfigInt(env, 'ai_max_models_per_provider', 2);
    return Math.min(Math.max(configured, 1), 5);
}

export async function getAvailableModelSpecs(env: Bindings, provider: string, limit: number, type?: string): Promise<ModelSpec[]> {
    if (await isProviderDisabled(env, provider)) return [];
    if (await isProviderBlocked(env, provider)) return [];
    const failed = new Set(await getFailed(env, provider));
    return (await getModelSpecs(env, provider, type))
        .filter(spec => !failed.has(spec.model_id))
        .slice(0, limit);
}

export async function getAvailableModels(env: Bindings, provider: string, limit: number, type?: string): Promise<string[]> {
    return (await getAvailableModelSpecs(env, provider, limit, type)).map(s => s.model_id);
}

export async function doOpenAICompat(
    env: Bindings, provider: string, baseUrl: string, apiKey: string,
    model: string, messages: { role: string; content: string }[],
    options?: { max_tokens?: number; temperature?: number; news_id?: number; news_title?: string; max_output?: number; timeout_ms?: number; prompt_length?: number }
): Promise<string | null> {
    const start = Date.now();
    const baseMaxTokens = options?.max_tokens ?? (await getConfigInt(env, 'summary_max_tokens', 300));
    const maxTokens = options?.max_output ? Math.min(baseMaxTokens, options.max_output) : baseMaxTokens;
    const temp = options?.temperature ?? parseFloat(await getConfig(env, 'summary_temperature') || '0.3');
    const promptLength = options?.prompt_length ?? JSON.stringify(messages).length;
    try {
        const url = baseUrl.endsWith('/') ? `${baseUrl}chat/completions` : `${baseUrl}/chat/completions`;
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: temp }),
            signal: AbortSignal.timeout(options?.timeout_ms ?? 30000),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            const error = `HTTP ${res.status}: ${errText.substring(0, 500)}`;
            console.error(`${provider}/${model} error ${res.status}: ${errText}`);
            await logAICall(env, { provider, model, news_id: options?.news_id, news_title: options?.news_title,
                prompt_length: promptLength, response_length: 0, response_preview: errText,
                duration_ms: Date.now() - start, success: false, error });
            // 免鉴权供应商没有 key 可失效：403 只可能来自网关风控，不应长期禁用整 provider
            if (apiKey && isKeyError(res.status, errText)) await markProviderKeyFailed(env, provider);
            else if (isModelError(res.status, errText)) await markFailed(env, model, provider);
            // 限流只冷却当前模型，不整 provider 冻结：免费模型 429/配额耗尽是个别模型的锅，
            // 若按老逻辑 markProviderFailed 会把同 provider 的付费可用模型一起冻 120s，
            // 导致 provider_models 里出现大量 `provider:*` 级联封锁（Live D1 已证实）。
            // Key 级错误才应触发整 provider 长期禁用（上面已单独处理）。
            else await markFailed(env, model, provider);
            return null;
        }
        const body: any = await res.json();
        const text = body?.choices?.[0]?.message?.content || '';
        await logAICall(env, { provider, model, news_id: options?.news_id, news_title: options?.news_title,
            prompt_length: promptLength, response_length: text.length, response_preview: text,
            duration_ms: Date.now() - start, success: !!text });
        if (!text) await markFailed(env, model, provider);
        return text || null;
    } catch (e: any) {
        await logAICall(env, { provider, model, news_id: options?.news_id, news_title: options?.news_title,
            prompt_length: promptLength, response_length: 0,
            duration_ms: Date.now() - start, success: false, error: String(e) });
        if (!isInfraError(e)) await markFailed(env, model, provider);
        return null;
    }
}

export async function doCF(
    env: Bindings, model: string, messages: { role: string; content: string }[],
    options?: { max_tokens?: number; temperature?: number; news_id?: number; news_title?: string; max_output?: number; prompt_length?: number }
): Promise<string | null> {
    const start = Date.now();
    const baseMaxTokens = options?.max_tokens ?? (await getConfigInt(env, 'summary_max_tokens', 300));
    const maxTokens = options?.max_output ? Math.min(baseMaxTokens, options.max_output) : baseMaxTokens;
    const temp = options?.temperature ?? parseFloat(await getConfig(env, 'summary_temperature') || '0.3');
    const promptLength = options?.prompt_length ?? JSON.stringify(messages).length;
    try {
        const r: any = await env.AI.run(model, { messages, max_tokens: maxTokens, temperature: temp });
        const text = r?.response || r?.choices?.[0]?.message?.content || '';
        await logAICall(env, { provider: 'cloudflare', model, news_id: options?.news_id, news_title: options?.news_title,
            prompt_length: promptLength, response_length: text.length, response_preview: text,
            duration_ms: Date.now() - start, success: !!text });
        if (!text) await markFailed(env, model, 'cloudflare');
        return text || null;
    } catch (e: any) {
        await logAICall(env, { provider: 'cloudflare', model, news_id: options?.news_id, news_title: options?.news_title,
            prompt_length: promptLength, response_length: 0,
            duration_ms: Date.now() - start, success: false, error: String(e) });
        if (!isInfraError(e)) await markFailed(env, model, 'cloudflare');
        return null;
    }
}

export interface AIOptions {
    max_tokens?: number;
    temperature?: number;
    news_id?: number;
    news_title?: string;
    system_prompt?: string;
    /** 只尝试 context_size ≥ 该值的模型（大 batch 场景） */
    min_context?: number;
    /** 只尝试 max_output ≥ 该值的模型（大 batch 场景，防输出截断） */
    min_max_output?: number;
    timeout_ms?: number;
    /** callAI 内部复用：prompt 长度只算一次，避免每次尝试重复 stringify */
    prompt_length?: number;
}

/**
 * Zen 免费档每日探测。免费模型免鉴权、额度按出口 IP 计，Cloudflare 出口 IP 与海量
 * Worker 共享 → 长期 429 FreeUsageLimitError。每天探一次并把结果写进
 * kv_cache['zen:probe:last']，用于回答"额度恢复了吗"；恢复后链路会自动启用 zen，
 * 无需改配置。dateKey 守卫保证一天只探一次（每 5 分钟 cron 调一次本函数）。
 */
export async function probeZenFree(env: Bindings): Promise<void> {
    const db = getDb(env);
    const day = new Date().toISOString().slice(0, 10);
    try {
        if (await getCache(db, 'zen:probe:day') === day) return;
    } catch {
        return; // 读失败不探，避免每小时重复烧请求
    }
    let status = 0;
    let error = '';
    try {
        const res = await fetch('https://opencode.ai/zen/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'big-pickle', messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 }),
            signal: AbortSignal.timeout(10000),
        });
        status = res.status;
        if (!res.ok) error = (await res.text().catch(() => '')).slice(0, 200);
    } catch (e: any) {
        error = String(e).slice(0, 200);
    }
    const snapshot = JSON.stringify({ at: new Date().toISOString(), status, ok: status === 200, error });
    console.log(`Zen free probe: ${snapshot}`);
    try {
        await setCache(db, 'zen:probe:day', day, 2 * 24 * 3600);
        await setCache(db, 'zen:probe:last', snapshot, 40 * 24 * 3600);
    } catch (e) {
        console.error('Zen probe snapshot failed:', e);
    }
}

export async function callAI(env: Bindings, prompt: string, options?: AIOptions): Promise<string | null> {
    const messages = options?.system_prompt
        ? [{ role: 'system', content: options.system_prompt }, { role: 'user', content: prompt }]
        : [{ role: 'user', content: prompt }];

    const order = await getProviderOrder(env);
    const maxModels = await getMaxModelsPerProvider(env);
    const { min_context, min_max_output } = options || {};

    // 每次尝试（最多 8 provider × 2 model）都会进 doCF/doOpenAICompat；
    // 配置与 prompt 长度在入口取/算一次，随 options 传下去，避免 32 次 D1 读与重复 stringify
    const shared: AIOptions = {
        ...options,
        prompt_length: JSON.stringify(messages).length,
        max_tokens: options?.max_tokens ?? await getConfigInt(env, 'summary_max_tokens', 300),
        temperature: options?.temperature ?? parseFloat(await getConfig(env, 'summary_temperature') || '0.3'),
    };

    for (const provider of order) {
        if (provider === 'cloudflare') {
            const specs = (await getAvailableModelSpecs(env, 'cloudflare', maxModels))
                .filter(s => (!min_context || s.context_size >= min_context) && (!min_max_output || s.max_output >= min_max_output));
            for (const spec of specs) {
                const result = await doCF(env, spec.model_id, messages, { ...shared, max_output: spec.max_output });
                if (result) return result;
            }
        } else {
            const info = await getProviderInfo(env, provider);
            if (!info) continue;
            const specs = (await getAvailableModelSpecs(env, provider, maxModels))
                .filter(s => (!min_context || s.context_size >= min_context) && (!min_max_output || s.max_output >= min_max_output));
            for (const spec of specs) {
                const result = await doOpenAICompat(env, provider, info.base_url, info.api_key, spec.model_id, messages, { ...shared, max_output: spec.max_output });
                if (result) return result;
            }
        }
    }
    return null;
}
