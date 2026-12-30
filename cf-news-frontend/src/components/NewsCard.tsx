import { useState } from 'react';
import type { NewsItem } from '../types';
import { addFavorite, addReadLater, removeFavorite } from '../api/client';
import { stripHtml, formatTime, CAT_NAMES, CAT_TONE, TONE_CHIP } from '../utils/newsFormat';
import Comments from './Comments';
import { Icon } from './trending/icons';

interface Props {
  item: NewsItem;
  token: string | null;
  onAuthRequired: () => void;
  onSelect: (item: NewsItem) => void;
}

export default function NewsCard({ item, token, onAuthRequired, onSelect }: Props) {
  const [favorited, setFavorited] = useState(item.favorited || false);
  const [favCount, setFavCount] = useState(item.favorites_count || 0);
  const [savedLater, setSavedLater] = useState(false);
  const [showComments, setShowComments] = useState(false);
  // RSS 外链图经常失效，加载失败后隐藏整张图，避免破图占位
  const [imgError, setImgError] = useState(false);

  const cat = item.category || 'general';
  const pubDate = formatTime(item.published_at || '');
  const fetchDate = formatTime(item.created_at || '');
  // 图片来源判断：Pixabay 自动配图 vs RSS 源自带原图（image_url 可选，无图时安全返回 false）
  const isStockImage = (item.image_url ?? '').includes('r2%3A%2F%2Fstock') || (item.image_url ?? '').includes('r2://stock');
  const description = item.ai_summary || item.description;

  async function toggleFav(e: React.MouseEvent) {
    e.stopPropagation();
    if (!token) { onAuthRequired(); return; }
    try {
      if (favorited) { await removeFavorite(item.id); setFavorited(false); setFavCount(c => Math.max(0, c - 1)); }
      else { await addFavorite(item.id); setFavorited(true); setFavCount(c => c + 1); }
    } catch {}
  }

  async function saveLater(e: React.MouseEvent) {
    e.stopPropagation();
    if (!token) { onAuthRequired(); return; }
    try {
      await addReadLater(item.id);
      setSavedLater(true);
    } catch {}
  }

  const action = 'inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:bg-elevated hover:text-fg';

  return (
    <article
      id={`news-${item.id}`}
      className="group flex cursor-pointer gap-4 rounded-xl border border-line bg-surface px-4 py-4 shadow-card transition-all duration-150 hover:-translate-y-0.5 hover:border-accent/30 hover:shadow-card-hover"
      onClick={() => onSelect(item)}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] leading-4 text-muted">
          <span className="max-w-[180px] truncate text-fg/70">{item.source_name || '未知来源'}</span>
          {pubDate && <><span className="text-muted/40">·</span><span>{pubDate}</span></>}
          <span className={`rounded-full px-1.5 py-px text-[10px] font-medium ${TONE_CHIP[CAT_TONE[cat]] || TONE_CHIP.gray}`}>{CAT_NAMES[cat] || cat}</span>
          {item.ai_take && <span className="rounded border border-accent/30 px-1 text-[9px] font-semibold tracking-wider text-accent">AI</span>}
        </div>

        <h3 className="mt-1.5 line-clamp-2 text-[15px] font-semibold leading-snug text-fg transition-colors duration-150 group-hover:text-accent">{item.title}</h3>

        {description && (
          <p className="mt-1 line-clamp-2 text-[13px] leading-relaxed text-muted">
            {item.ai_summary && <Icon name="sparkle" className="mr-1 -mt-0.5 inline h-3 w-3 text-accent" />}
            {stripHtml(description.substring(0, 200))}
          </p>
        )}

        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-muted">
          <button className={`${action} ${favorited ? 'text-amber-500 hover:text-amber-500' : ''}`} onClick={toggleFav}>
            <Icon name="heart" className="h-3.5 w-3.5" filled={favorited} />
            {favCount > 0 ? favCount : '收藏'}
          </button>
          <button className={`${action} ${savedLater ? 'text-accent hover:text-accent' : ''}`} onClick={saveLater}>
            <Icon name="bookmark" className="h-3.5 w-3.5" filled={savedLater} />
            {savedLater ? '已稍后读' : '稍后读'}
          </button>
          <button className={action} onClick={e => { e.stopPropagation(); setShowComments(!showComments); }} aria-expanded={showComments}>
            <Icon name="comment" className="h-3.5 w-3.5" />
            {item.comments_count ? item.comments_count : '评论'}
          </button>
          {fetchDate && <span className="ml-auto hidden pl-2 text-[11px] text-muted/50 sm:inline">抓取 {fetchDate}</span>}
        </div>

        {showComments && <div className="mt-2 rounded-lg border border-line bg-surface p-3" onClick={e => e.stopPropagation()}><Comments newsId={item.id} token={token} /></div>}
      </div>

      {item.image_url && !imgError && (
        <img
          src={item.image_url}
          alt=""
          loading="lazy"
          title={isStockImage ? '自动配图' : '原文配图'}
          onClick={e => e.stopPropagation()}
          onError={() => setImgError(true)}
          className="h-[72px] w-24 shrink-0 self-start rounded-lg bg-elevated object-cover ring-1 ring-line"
        />
      )}
    </article>
  );
}