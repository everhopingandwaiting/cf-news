/**
 * 一次性取件码（阅后即焚）存储。
 *
 * 为什么单独一个 DO：取件码是跨账号/跨设备的——A 生成码给 B 用，不能用 A 自己的
 * ClipboardRoom（每用户一个实例）。全局单实例保证读写强一致（KV 跨 colo 最终一致，
 * 扫码后可能要等 60s 才读得到，体验不可接受）。
 *
 * 服务端只存密文：密钥由取件码派生（PBKDF2 + AES-GCM，见前端 utils/secret.ts），
 * 所以即使 DO storage 泄漏也拿不到明文。读出即删 = 阅后即焚。
 */
interface SecretRecord {
    payload: { salt: string; iv: string; ct: string };
    hint?: string;
    expiresAt: number;
}

// 去掉容易看错的 0/O/1/I
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_TTL_MS = 60 * 60_000;
// 密文按 base64 算，400KB 足够放一篇长文
const MAX_CT_LENGTH = 400_000;

function json(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function randomCode(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
    let code = '';
    for (const b of bytes) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
    return code;
}

export function normalizeCode(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatCode(code: string): string {
    return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export class SecretRoom {
    private storage: DurableObjectStorage;

    constructor(state: DurableObjectState, _env: any) {
        this.storage = state.storage;
    }

    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (request.method !== 'POST') return json({ error: 'not found' }, 404);
        if (url.pathname === '/put') return this.put(request);
        if (url.pathname === '/take') return this.take(request);
        return json({ error: 'not found' }, 404);
    }

    private async put(request: Request): Promise<Response> {
        const body = await request.json().catch(() => null) as any;
        const payload = body?.payload;
        if (!payload || typeof payload.ct !== 'string' || typeof payload.iv !== 'string' || typeof payload.salt !== 'string') {
            return json({ error: '缺少密文' }, 400);
        }
        if (payload.ct.length > MAX_CT_LENGTH) return json({ error: '内容过大（上限约 300KB 文本）' }, 413);
        const ttl = Math.min(Math.max(Number(body?.ttlMs) || DEFAULT_TTL_MS, 60_000), MAX_TTL_MS);
        const expiresAt = Date.now() + ttl;
        const hint = typeof body?.hint === 'string' ? body.hint.slice(0, 200) : undefined;

        // 32^8 ≈ 1.1e12，碰撞几乎不会发生；真撞上了就换一个，绝不覆盖别人未取的内容
        let code = '';
        for (let i = 0; i < 5; i++) {
            const candidate = randomCode();
            if (!(await this.storage.get(`s:${candidate}`))) {
                code = candidate;
                break;
            }
        }
        if (!code) return json({ error: '请稍后重试' }, 503);

        await this.storage.put(`s:${code}`, { payload, hint, expiresAt } satisfies SecretRecord);
        await this.ensureAlarm(expiresAt);
        return json({ code: formatCode(code), expiresAt });
    }

    private async take(request: Request): Promise<Response> {
        const body = await request.json().catch(() => null) as any;
        const code = normalizeCode(body?.code);
        if (code.length !== CODE_LENGTH) return json({ error: '取件码格式不对' }, 400);

        const record = await this.storage.get<SecretRecord>(`s:${code}`);
        if (!record) return json({ error: '取件码无效或已被取走' }, 404);
        // 先删再判过期：过期内容也不该留到 alarm
        await this.storage.delete(`s:${code}`);
        if (record.expiresAt <= Date.now()) return json({ error: '取件码已过期' }, 410);
        return json({ payload: record.payload, hint: record.hint ?? null });
    }

    async alarm(): Promise<void> {
        const entries = await this.storage.list<SecretRecord>({ prefix: 's:' });
        const now = Date.now();
        let next = Infinity;
        for (const [key, record] of entries) {
            if (!record || record.expiresAt <= now) await this.storage.delete(key);
            else next = Math.min(next, record.expiresAt);
        }
        if (next !== Infinity) await this.storage.setAlarm(next);
    }

    private async ensureAlarm(at: number): Promise<void> {
        const current = await this.storage.getAlarm();
        if (current === null || current > at) await this.storage.setAlarm(at);
    }
}
