import type { Context } from 'hono';
import type { Bindings } from '../types';
import { verifyJWT } from './auth';

/** 从 Bearer token 取用户 id；未登录/过期返回 null（各 handler 自己决定 401 文案）。 */
export async function getUserId(c: Context<{ Bindings: Bindings }>): Promise<number | null> {
    const authHeader = c.req.header('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const payload = await verifyJWT(authHeader.substring(7), c.env.JWT_SECRET);
    return payload?.sub || null;
}