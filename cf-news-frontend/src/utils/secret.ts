/**
 * 取件码加密：密钥由取件码派生（PBKDF2 + AES-GCM），服务端只存密文。
 * 取件码本身是传输凭证，因此用 12 万次 PBKDF2 迭代抬高离线爆破成本。
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ITERATIONS = 120_000;

export function normalizeSecretCode(raw: string): string {
    return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 生成 `XXXX-XXXX` 形式的取件码 */
export function makeSecretCode(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    let code = '';
    for (const b of bytes) code += ALPHABET[b % ALPHABET.length];
    return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function toBase64(buf: ArrayBuffer): string {
    return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function fromBase64(b64: string): ArrayBuffer {
    const bin = atob(b64);
    const bytes = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
}

function randomBytes(len: number): ArrayBuffer {
    return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(len))).buffer;
}

async function deriveKey(code: string, salt: ArrayBuffer): Promise<CryptoKey> {
    const base = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(normalizeSecretCode(code)), 'PBKDF2', false, ['deriveKey'],
    );
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
        base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
}

export interface SecretPayload { salt: string; iv: string; ct: string }

export async function encryptForCode(text: string, code: string): Promise<SecretPayload> {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveKey(code, salt);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
    return { salt: toBase64(salt), iv: toBase64(iv), ct: toBase64(ct) };
}

export async function decryptForCode(payload: SecretPayload, code: string): Promise<string> {
    const salt = fromBase64(payload.salt);
    const key = await deriveKey(code, salt);
    const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64(payload.iv) }, key, fromBase64(payload.ct),
    );
    return new TextDecoder().decode(plain);
}
