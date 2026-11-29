import { useState } from 'react';
import { makeSecretCode, encryptForCode, decryptForCode, normalizeSecretCode } from '../../utils/secret';
import { createSecretDrop, takeSecretDrop } from '../../api/clipboard';

interface Props {
    text: string;
    onStatus: (msg: string) => void;
    onUseText: (text: string) => void;
}

/**
 * 一次性取件码：内容在本地用取件码派生密钥加密后上传，另一台设备（可以是另一个账号）
 * 输入取件码取走，服务端读出即删。适合"把这段发给不在同一账号的设备"。
 */
export default function SecretDropSection({ text, onStatus, onUseText }: Props) {
    const [mode, setMode] = useState<'send' | 'receive'>('send');
    const [draft, setDraft] = useState('');
    const [hint, setHint] = useState('');
    const [busy, setBusy] = useState(false);
    const [issued, setIssued] = useState<{ code: string; expiresAt: number } | null>(null);
    const [codeInput, setCodeInput] = useState('');
    const [hintEcho, setHintEcho] = useState('');

    async function handleCreate() {
        const content = (draft || text).trim();
        if (!content) { onStatus('先输入要投递的内容'); return; }
        setBusy(true);
        try {
            const code = makeSecretCode();
            const payload = await encryptForCode(content, code);
            const res = await createSecretDrop({ payload, hint: hint.trim() || undefined });
            setIssued({ code: res.code, expiresAt: res.expiresAt });
            onStatus('取件码已生成，10 分钟内有效');
        } catch {
            onStatus('生成失败，稍后再试');
        } finally {
            setBusy(false);
        }
    }

    async function handleTake() {
        const code = normalizeSecretCode(codeInput);
        if (code.length !== 8) { onStatus('取件码是 8 位'); return; }
        setBusy(true);
        try {
            const res = await takeSecretDrop(codeInput);
            const plain = await decryptForCode(res.payload, code);
            onUseText(plain);
            setHintEcho(res.hint || '');
            setCodeInput('');
            onStatus('已取回内容');
        } catch (e: any) {
            const status = e?.response?.status;
            onStatus(status === 410 ? '取件码已过期' : status === 404 ? '取件码无效或已被取走' : '解密失败，检查取件码');
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="bg-gray-50/50 border border-gray-200 rounded-xl p-3.5 mb-3">
            <div className="flex items-center justify-between mb-2.5">
                <h3 className="text-[13px] font-medium text-gray-700">🔑 一次性取件码</h3>
                <div className="flex gap-1">
                    {(['send', 'receive'] as const).map(m => (
                        <button
                            key={m}
                            className={`px-2 py-0.5 rounded text-[11px] transition ${mode === m ? 'bg-indigo-500 text-white' : 'bg-white text-gray-500 border border-gray-200'}`}
                            onClick={() => setMode(m)}
                        >
                            {m === 'send' ? '投递' : '取回'}
                        </button>
                    ))}
                </div>
            </div>

            {mode === 'send' ? (
                <>
                    <textarea
                        className="w-full h-16 px-3 py-2 bg-white border border-gray-200 rounded-lg text-[13px] text-gray-900 outline-none focus:border-indigo-500 transition resize-none placeholder:text-gray-400"
                        placeholder={text ? '留空则投递上面的共享文本' : '要投递的文本'}
                        value={draft}
                        onChange={e => setDraft(e.target.value)}
                    />
                    <input
                        className="w-full mt-2 px-3 py-1.5 bg-white border border-gray-200 rounded-lg text-[12px] outline-none focus:border-indigo-500 transition"
                        placeholder="备注（可选，接收方可见）"
                        value={hint}
                        maxLength={200}
                        onChange={e => setHint(e.target.value)}
                    />
                    <button
                        className="w-full mt-2 px-4 py-2 bg-indigo-500 text-white rounded-lg text-[13px] font-medium hover:bg-indigo-600 transition disabled:opacity-50"
                        onClick={handleCreate}
                        disabled={busy}
                    >
                        {busy ? '加密中…' : '生成取件码'}
                    </button>
                    {issued && (
                        <div className="mt-2 px-3 py-2 bg-white border border-indigo-200 rounded-lg">
                            <div className="flex items-center justify-between">
                                <span className="font-mono text-lg tracking-widest text-indigo-600">{issued.code}</span>
                                <button
                                    className="text-[11px] text-gray-400 hover:text-indigo-500"
                                    onClick={() => { navigator.clipboard.writeText(issued.code); onStatus('取件码已复制'); }}
                                >
                                    复制
                                </button>
                            </div>
                            <p className="text-[10px] text-gray-400 mt-1">
                                {Math.max(1, Math.round((issued.expiresAt - Date.now()) / 60_000))} 分钟内有效 · 只能取一次 · 服务端只存密文
                            </p>
                        </div>
                    )}
                </>
            ) : (
                <>
                    <input
                        className="w-full px-3 py-2 bg-white border border-gray-200 rounded-lg text-[14px] font-mono tracking-wider outline-none focus:border-indigo-500 transition"
                        placeholder="XXXX-XXXX"
                        value={codeInput}
                        onChange={e => setCodeInput(e.target.value.toUpperCase())}
                        onKeyDown={e => { if (e.key === 'Enter') handleTake(); }}
                    />
                    <button
                        className="w-full mt-2 px-4 py-2 bg-emerald-500 text-white rounded-lg text-[13px] font-medium hover:bg-emerald-600 transition disabled:opacity-50"
                        onClick={handleTake}
                        disabled={busy}
                    >
                        {busy ? '取回中…' : '取回内容'}
                    </button>
                    {hintEcho && <p className="text-[11px] text-gray-500 mt-1">备注：{hintEcho}</p>}
                    <p className="text-[10px] text-gray-400 mt-1">取回后原内容即被删除，无法重复取。</p>
                </>
            )}
        </div>
    );
}
