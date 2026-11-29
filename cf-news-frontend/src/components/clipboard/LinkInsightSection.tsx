import { useState } from 'react';
import { getLinkInsight, type LinkInsight } from '../../api/clipboard';

interface Props {
    onStatus: (msg: string) => void;
    onUseText: (text: string) => void;
}

/** 粘贴任意链接 → 服务端抓正文做 AI 摘要，并给出站内相关新闻 */
export default function LinkInsightSection({ onStatus, onUseText }: Props) {
    const [url, setUrl] = useState('');
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<LinkInsight | null>(null);

    async function handleAnalyze() {
        const trimmed = url.trim();
        if (!/^https?:\/\//i.test(trimmed)) { onStatus('链接需要以 http(s) 开头'); return; }
        setBusy(true);
        setResult(null);
        try {
            setResult(await getLinkInsight(trimmed));
            onStatus('摘要已生成');
        } catch (e: any) {
            const status = e?.response?.status;
            onStatus(status === 422 ? '抓不到正文，站点可能拦截' : status === 503 ? 'AI 暂时不可用' : '解析失败');
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="bg-gray-50/50 border border-gray-200 rounded-xl p-3.5 mb-3">
            <div className="flex items-center justify-between mb-2.5">
                <h3 className="text-[13px] font-medium text-gray-700">🧠 链接速读</h3>
                <span className="text-[10px] text-gray-400">AI 摘要 + 站内相关</span>
            </div>
            <div className="flex gap-2">
                <input
                    className="flex-1 px-3 py-1.5 bg-white border border-gray-200 rounded-lg text-[12px] outline-none focus:border-indigo-500 transition"
                    placeholder="https://… 粘贴一篇长文链接"
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleAnalyze(); }}
                />
                <button
                    className="px-3 py-1.5 bg-indigo-500 text-white rounded-lg text-[12px] font-medium hover:bg-indigo-600 transition disabled:opacity-50"
                    onClick={handleAnalyze}
                    disabled={busy}
                >
                    {busy ? '…' : '摘要'}
                </button>
            </div>

            {result && (
                <div className="mt-2 px-3 py-2 bg-white border border-gray-200 rounded-lg">
                    <div className="flex items-start justify-between gap-2">
                        <p className="text-[12px] font-medium text-gray-800 line-clamp-2">{result.title}</p>
                        <button
                            className="text-[11px] text-gray-400 hover:text-indigo-500 shrink-0"
                            onClick={() => { onUseText(`${result.title}\n${result.summary}\n${url.trim()}`); onStatus('已填入共享文本'); }}
                        >
                            填入
                        </button>
                    </div>
                    <p className="text-[12px] text-gray-600 mt-1 whitespace-pre-line leading-relaxed">{result.summary}</p>
                    {result.related.length > 0 && (
                        <div className="mt-2 pt-2 border-t border-gray-100">
                            <p className="text-[10px] text-gray-400 mb-1">站内相关</p>
                            {result.related.map(r => (
                                <a
                                    key={r.id}
                                    href={r.url || '#'}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="block text-[11px] text-gray-600 hover:text-indigo-500 truncate"
                                >
                                    · {r.title}
                                </a>
                            ))}
                        </div>
                    )}
                    {result.cached && <p className="text-[10px] text-gray-300 mt-1">缓存结果</p>}
                </div>
            )}
        </div>
    );
}
