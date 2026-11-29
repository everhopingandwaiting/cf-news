import type { NewsItem } from '../types';
import { CAT_NAMES, CAT_COLORS } from '../utils/newsFormat';
import { Icon } from './trending/icons';
import type { DetailError } from './useDetailActions';

export function ErrorBanner({ error, onDismiss }: { error: DetailError; onDismiss: () => void }) {
  return (
    <div className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-600 flex items-center gap-3" role="alert">
      <span className="text-red-400 shrink-0"><Icon name="alert" className="w-4 h-4" /></span>
      <span className="flex-1 leading-snug">{error.msg}</span>
      {error.retry && (
        <button
          className="shrink-0 text-[12px] font-medium px-3 py-1.5 rounded-lg bg-white border border-red-200 text-red-500 hover:bg-red-100 active:scale-[0.97] transition-all min-h-[32px]"
          onClick={error.retry}
          aria-label="重试"
        >
          重试
        </button>
      )}
      <button className="shrink-0 text-red-400 hover:text-red-600 p-1 min-w-[32px] min-h-[32px] flex items-center justify-center" onClick={onDismiss} aria-label="关闭错误提示"><Icon name="close" className="w-4 h-4" /></button>
    </div>
  );
}

/** 弹窗固定的顶栏（分类 / 来源 / 关闭），不随内容滚动 */
export default function DetailHeader({ item, onClose }: { item: NewsItem; onClose: () => void }) {
  const cat = item.category || 'general';
  return (
    <div className="sticky top-0 z-10 bg-white/95 backdrop-blur-sm border-b border-gray-100 px-4 sm:px-6 py-3 flex items-center justify-between shrink-0 rounded-t-lg sm:rounded-t-lg">
      <div className="flex gap-2 items-center min-w-0 flex-1">
        <span className={`shrink-0 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${CAT_COLORS[cat] || 'bg-gray-100 text-gray-500'}`}>
          {CAT_NAMES[cat] || cat}
        </span>
        <span className="text-[13px] text-gray-400 truncate">{item.source_name}</span>
      </div>
      <button
        className="shrink-0 w-9 h-9 rounded-full bg-gray-100 border border-gray-200 text-gray-400 text-sm flex items-center justify-center hover:bg-gray-200 hover:text-gray-600 active:scale-[0.92] transition-all ml-3 news-detail-btn"
        onClick={onClose}
        aria-label="关闭"
      >
        <Icon name="close" className="w-4 h-4" />
      </button>
    </div>
  );
}
