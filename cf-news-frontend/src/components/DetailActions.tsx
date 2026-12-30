import type { RefObject } from 'react';
import type { NewsItem } from '../types';
import { Icon } from './trending/icons';
import { Spinner } from './DetailUi';

interface Props {
  item: NewsItem;
  shareUrl: string;
  sourceView: 'iframe' | null;
  readerContent: string | null;
  readerLoading: boolean;
  savedLater: boolean;
  showShare: boolean;
  shareRef: RefObject<HTMLDivElement | null>;
  onToggleSource: () => void;
  onReadFull: () => void;
  onSaveLater: () => void;
  onCopyLink: () => void;
  onClose: () => void;
  setShowShare: (show: boolean) => void;
}

/** 弹窗底部的固定操作条 */
export default function DetailActions({ item, shareUrl, sourceView, readerContent, readerLoading, savedLater, showShare, shareRef, onToggleSource, onReadFull, onSaveLater, onCopyLink, onClose, setShowShare }: Props) {
  return (
    <div
      className="sticky bottom-0 bg-surface/95 backdrop-blur border-t border-line px-2 sm:px-5 py-2 shrink-0"
      style={{ paddingBottom: 'max(12px, env(safe-area-inset-bottom, 0px))' }}
    >
      <div className="flex gap-1.5 sm:gap-2 flex-wrap items-center">
        {/* Primary actions */}
        <button
          className="inline-flex items-center justify-center gap-1 h-8 px-3.5 rounded-lg bg-accent text-on-accent text-[12px] font-medium hover:brightness-110 active:scale-[0.97] transition-all shadow-sm"
          onClick={onToggleSource}
          aria-label={sourceView ? '关闭原站' : '浏览原站'}
        >
          {sourceView ? '关闭原站' : <span className="inline-flex items-center gap-1"><Icon name="link" className="w-3.5 h-3.5" /> 原站浏览</span>}
        </button>
        <button
          className="btn-ghost h-8"
          onClick={onReadFull}
          disabled={readerLoading}
          aria-label={readerContent ? '关闭全文阅读' : '全文阅读'}
        >
          {readerLoading ? <span className="inline-flex items-center gap-1.5"><Spinner size={12} /> 加载中</span> : readerContent ? <span className="inline-flex items-center gap-1"><Icon name="book" className="w-3.5 h-3.5" /> 关闭阅读</span> : <span className="inline-flex items-center gap-1"><Icon name="book" className="w-3.5 h-3.5" /> 全文阅读</span>}
        </button>

        <span className="w-px h-5 bg-line mx-0.5 hidden sm:block" />

        {/* Save later */}
        <button
          className={`btn-ghost h-8 ${savedLater ? '!border !border-accent/30 !bg-accent-soft !text-accent' : ''}`}
          onClick={onSaveLater}
          aria-label={savedLater ? '已加入稍后读' : '稍后读'}
        >
          {savedLater ? <span className="inline-flex items-center gap-1"><Icon name="bookmark" className="w-3.5 h-3.5" filled /> 已稍后读</span> : <span className="inline-flex items-center gap-1"><Icon name="bookmark" className="w-3.5 h-3.5" /> 稍后读</span>}
        </button>

        {/* Share */}
        <div className="relative" ref={shareRef}>
          <button
            className="btn-ghost h-8"
            onClick={() => setShowShare(!showShare)}
            aria-label="分享"
            aria-expanded={showShare}
          >
            <span className="inline-flex items-center gap-1"><Icon name="share" className="w-3.5 h-3.5" /> 分享到</span>
          </button>
          {showShare && (
            <div className="absolute bottom-full right-0 sm:right-auto sm:left-0 mb-1 bg-surface border border-line rounded-xl shadow-lg py-1 min-w-[140px] z-10" style={{ animation: 'fadeSlideIn 0.15s ease' }}>
              <a href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(item.title)}&url=${encodeURIComponent(shareUrl)}`} target="_blank" rel="noopener noreferrer" className="block px-4 py-2.5 text-[13px] text-fg hover:bg-elevated min-h-[44px] flex items-center" onClick={() => setShowShare(false)}>𝕏 Twitter</a>
              <a href={`https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(item.title)}`} target="_blank" rel="noopener noreferrer" className="block px-4 py-2.5 text-[13px] text-fg hover:bg-elevated min-h-[44px] flex items-center" onClick={() => setShowShare(false)}>✈ Telegram</a>
              <a href={`https://wa.me/?text=${encodeURIComponent(item.title + ' ' + shareUrl)}`} target="_blank" rel="noopener noreferrer" className="block px-4 py-2.5 text-[13px] text-fg hover:bg-elevated min-h-[44px] flex items-center" onClick={() => setShowShare(false)}>WhatsApp</a>
              <button onClick={() => { onCopyLink(); setShowShare(false); }} className="block w-full text-left px-4 py-2.5 text-[13px] text-fg hover:bg-elevated min-h-[44px] flex items-center">复制链接</button>
            </div>
          )}
        </div>

        <span className="hidden sm:flex items-center gap-2">
          <span className="w-px h-4 bg-line mx-0.5" />
          <button className="btn-ghost h-8" onClick={onClose}>
            关闭
          </button>
        </span>
      </div>
    </div>
  );
}
