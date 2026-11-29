import api from './client';
import type { SecretPayload } from '../utils/secret';

export interface LinkInsightRelated {
    id: number;
    title: string;
    url: string | null;
    published_at: string | null;
}

export interface LinkInsight {
    title: string;
    summary: string;
    related: LinkInsightRelated[];
    cached: boolean;
}

/** 生成一次性取件码（内容已在本地加密） */
export async function createSecretDrop(body: { payload: SecretPayload; hint?: string; ttlMs?: number }) {
    const { data } = await api.post('/api/clipboard/secret', body);
    return data as { code: string; expiresAt: number };
}

/** 取走取件码内容，服务端读出即删 */
export async function takeSecretDrop(code: string) {
    const { data } = await api.post('/api/clipboard/secret/take', { code });
    return data as { payload: SecretPayload; hint: string | null };
}

/** 扫码配对：10 分钟内可在另一台设备直接登录 */
export async function createPairLink() {
    const { data } = await api.post('/api/clipboard/pair');
    return data as { url: string; token: string; expiresAt: number };
}

/** 粘贴链接 → AI 摘要 + 站内相关新闻（服务端缓存 6 小时） */
export async function getLinkInsight(url: string) {
    const { data } = await api.post('/api/clipboard/link-insight', { url });
    return data as LinkInsight;
}
