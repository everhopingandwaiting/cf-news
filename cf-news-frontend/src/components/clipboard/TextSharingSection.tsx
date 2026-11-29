import { useState } from 'react';
import type { ClipboardHistoryItem } from '../../utils/clipboard';
import type { ClipboardDevice } from './types';

interface Props {
    text: string;
    onTextChange: (value: string) => void;
    onPaste: (e?: React.ClipboardEvent) => void;
    onSync: () => void;
    onCopyText: () => void;
    onTemporaryLink: () => void;
    history: string[];
    richHistory: ClipboardHistoryItem[];
    showHistory: boolean;
    onToggleHistory: () => void;
    onClearHistory: () => void;
    onSelectHistory: (content: string) => void;
    onCopyHistory: (content: string) => void;
    onDeleteHistory: (content: string) => void;
    devices: ClipboardDevice[];
    onSendToDevice: (content: string, deviceId: string) => void;
    onTogglePin: (id: string) => void;
}

export default function TextSharingSection({
    text, onTextChange, onPaste, onSync, onCopyText, onTemporaryLink,
    history, richHistory, showHistory, onToggleHistory, onClearHistory, onSelectHistory, onCopyHistory, onDeleteHistory,
    devices, onSendToDevice, onTogglePin,
}: Props) {
    const [query, setQuery] = useState('');
    const [target, setTarget] = useState('');
    const seen = new Set<string>();
    const textHistory = [
        ...richHistory
            .filter(h => h.type === 'text' && h.content?.trim())
            .map(h => ({ id: h.id, content: h.content!, pinned: h.pinned })),
        ...history.map((content, i) => ({ id: `legacy-${i}`, content, pinned: false })),
    ].filter(item => {
        const content = item.content.trim();
        if (!content || seen.has(content)) return false;
        if (query && !content.toLowerCase().includes(query.toLowerCase())) return false;
        seen.add(content);
        return true;
    }).sort((a, b) => Number(b.pinned) - Number(a.pinned));

    return (
        <div className="bg-gray-50/50 border border-gray-200 rounded-xl p-3.5 mb-3">
            <div className="flex items-center justify-between mb-2.5">
                <h3 className="text-[13px] font-medium text-gray-700">📝 文本共享</h3>
                <span className="text-[10px] text-gray-400">📄 文本实时同步</span>
            </div>
            <textarea
                className="w-full h-24 px-3.5 py-3 bg-white border border-gray-200 rounded-lg text-sm text-gray-900 outline-none focus:border-indigo-500 focus:bg-white transition resize-none placeholder:text-gray-400"
                placeholder="在此粘贴或输入文本，其他设备将实时同步..."
                value={text}
                onChange={e => onTextChange(e.target.value)}
                onPaste={e => onPaste(e)}
            />
            {devices.length > 1 && (
                <div className="mt-2 flex items-center gap-2">
                    <select
                        className="flex-1 px-2 py-1.5 bg-white border border-gray-200 rounded-lg text-[11px] text-gray-700 outline-none focus:border-indigo-500"
                        value={target}
                        onChange={e => setTarget(e.target.value)}
                    >
                        <option value="">所有设备</option>
                        {devices.filter(d => d.deviceId !== '').map(d => (
                            <option key={d.deviceId} value={d.deviceId}>{d.deviceName}</option>
                        ))}
                    </select>
                    <button
                        className="px-3 py-1.5 bg-indigo-500 text-white rounded-lg text-[11px] font-medium hover:bg-indigo-600 transition disabled:opacity-50"
                        disabled={!text || !target}
                        onClick={() => target && text && onSendToDevice(text, target)}
                        title="只发给选中的设备"
                    >
                        🎯 定向发送
                    </button>
                </div>
            )}
            <div className="mt-2 flex flex-col gap-1">
                <span className="text-[11px] text-gray-400 text-center">📤 有文本时可点击按钮推送到其他设备剪贴板</span>
                {text && (
                    <button
                        className="w-full px-4 py-2 bg-emerald-500 text-white rounded-lg text-[13px] font-medium hover:bg-emerald-600 transition active:scale-[0.98]"
                        onClick={onSync}
                    >
                        📤 推送到其他设备
                    </button>
                )}
            </div>
            <div className="flex items-center gap-3 mt-2">
                {text && (
                    <button className="text-[11px] text-gray-400 hover:text-indigo-500 transition" onClick={onCopyText}>
                        📄 复制文本
                    </button>
                )}
                {text && (
                    <button className="text-[11px] text-gray-400 hover:text-indigo-500 transition" onClick={onTemporaryLink}>
                        🔗 临时投递
                    </button>
                )}
                {textHistory.length > 0 && (
                    <button
                        className="text-[11px] text-gray-400 hover:text-gray-600 transition"
                        onClick={onToggleHistory}
                    >
                        📜 历史 ({textHistory.length})
                    </button>
                )}
                {textHistory.length > 0 && (
                    <button className="text-[11px] text-gray-400 hover:text-red-500 transition" onClick={onClearHistory}>
                        清除历史
                    </button>
                )}
            </div>
            {showHistory && textHistory.length > 0 && (
                <input
                    className="mt-2 w-full px-2 py-1 bg-white border border-gray-200 rounded-md text-[11px] outline-none focus:border-indigo-500"
                    placeholder="搜索历史…"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                />
            )}
            {showHistory && textHistory.length > 0 && (
                <div className="mt-2 border border-gray-200 rounded-lg bg-white max-h-40 overflow-y-auto">
                    {textHistory.map((h) => (
                        <div key={h.id} className="flex items-center gap-2 px-2 py-1.5 border-b border-gray-100 last:border-b-0 hover:bg-gray-50">
                            <button
                                className="min-w-0 flex-1 text-left px-1 py-1 text-[12px] text-gray-700 truncate"
                                onClick={() => onSelectHistory(h.content)}
                                title={h.content}
                            >
                                {h.content}
                            </button>
                            {!h.id.startsWith('legacy-') && (
                                <button
                                    className={`shrink-0 w-7 h-7 rounded-md text-[12px] transition ${h.pinned ? 'text-amber-500' : 'text-gray-300 hover:text-amber-500 hover:bg-amber-50'}`}
                                    onClick={() => onTogglePin(h.id)}
                                    title={h.pinned ? '取消置顶' : '置顶'}
                                >
                                    📌
                                </button>
                            )}
                            <button
                                className="shrink-0 w-7 h-7 rounded-md text-[11px] text-gray-400 hover:text-indigo-500 hover:bg-indigo-50 transition"
                                onClick={() => onCopyHistory(h.content)}
                                title="复制"
                            >
                                📄
                            </button>
                            <button
                                className="shrink-0 w-7 h-7 rounded-md text-[14px] text-gray-400 hover:text-red-500 hover:bg-red-50 transition"
                                onClick={() => onDeleteHistory(h.content)}
                                title="删除"
                            >
                                ×
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
