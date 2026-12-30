import { useState, useEffect, useRef, useCallback } from 'react';
import type { NewsItem, RelatedArticle } from '../types';
import { getRelatedArticles } from '../api/client';
import Comments from './Comments';
import { estimateReadingTime, sanitizeHtml, formatTime } from '../utils/newsFormat';
import { useDetailActions } from './useDetailActions';
import { useAnalysisTabs } from './useAnalysisTabs';
import DetailHeader, { ErrorBanner } from './DetailHeader';
import DetailActions from './DetailActions';
import DetailAnalysis from './DetailAnalysis';
import DetailInsights from './DetailInsights';
import { SkeletonBlock, Spinner } from './DetailUi';
import { Icon } from './trending/icons';

/* ═══════════════════════════════════════════════════════
   Global Animation Styles
   ═══════════════════════════════════════════════════════ */

const GLOBAL_STYLES = `
@keyframes shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
@keyframes sheetUp{from{transform:translateY(100%)}to{transform:translateY(0)}}
@keyframes slideUp{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:translateY(0)}}
@keyframes fadeIn{from{opacity:0}to{opacity:1}}
@keyframes fadeSlideIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
.news-content img{max-width:100%;height:auto;border-radius:10px;margin:12px 0}
.news-content a{color:var(--accent);text-decoration:underline}
.news-content p{margin:.7em 0}
.news-content h2,.news-content h3,.news-content h4{font-weight:700;margin:1.1em 0 .5em;line-height:1.35}
.news-content h2{font-size:1.25em}.news-content h3{font-size:1.12em}
.news-content ul,.news-content ol{padding-left:1.4em;margin:.7em 0}.news-content li{margin:.3em 0}
.news-content blockquote{border-left:3px solid var(--accent);margin:.9em 0;padding:.4em 1em;background:color-mix(in srgb,var(--accent) 6%,transparent);border-radius:0 8px 8px 0}
.news-content table{border-collapse:collapse;width:100%;margin:12px 0;font-size:.92em}
.news-content th,.news-content td{border:1px solid var(--line);padding:7px 10px;text-align:left}
.news-content th{background:var(--elevated);font-weight:600}
.news-detail-btn{@apply min-h-[44px] min-w-[44px] active:scale-[0.97] transition-all duration-150}
.reader-body h1,.reader-body h2,.reader-body h3,.reader-body h4{font-weight:700;margin:1.2em 0 .6em;line-height:1.3}
.reader-body h1{font-size:1.6em}.reader-body h2{font-size:1.4em}.reader-body h3{font-size:1.2em}
.reader-body p{margin:.9em 0;line-height:1.9}
.reader-body img{max-width:100%;height:auto;border-radius:10px;margin:20px 0}
.reader-body a{color:var(--accent);text-decoration:underline}
.reader-body ul,.reader-body ol{padding-left:1.5em;margin:.8em 0}.reader-body li{margin:.3em 0}
.reader-body blockquote{border-left:3px solid var(--accent);margin:1em 0;padding:.5em 1em;background:color-mix(in srgb,var(--accent) 6%,transparent);border-radius:0 8px 8px 0}
.reader-body pre{background:var(--elevated);padding:1em;border-radius:8px;overflow-x:auto;font-size:.9em;line-height:1.5;margin:1em 0}
.reader-body code{font-family:ui-monospace,monospace;font-size:.9em;background:var(--elevated);padding:2px 5px;border-radius:3px}
.reader-body pre code{background:none;padding:0}
.reader-body table{border-collapse:collapse;width:100%;margin:1em 0}
.reader-body th,.reader-body td{border:1px solid var(--line);padding:8px 12px;text-align:left}
.reader-body th{background:var(--elevated);font-weight:600}
.reader-body hr{border:none;border-top:1px solid var(--line);margin:1.5em 0}
.reader-body figure{margin:1em 0;text-align:center}
.reader-body figcaption{font-size:.85em;color:var(--muted);margin-top:.3em}
.reader-body iframe{max-width:100%;border-radius:8px;margin:1em 0}
/* 夜间阅读是固定深色、不随主题变量走，单独补回深色下的对比度 */
.reader-dark blockquote{background:rgba(99,102,241,.1)}
.reader-dark pre,.reader-dark code{background:#374151}
.reader-dark th{background:#1f2937}.reader-dark th,.reader-dark td{border-color:#4b5563}
.reader-dark hr{border-top-color:#374151}.reader-dark figcaption{color:#9ca3af}.reader-dark a{color:#a3adff}
`;

/* Pixabay 自动配图与内容无关，只给原文自带图做封面 */
const STOCK_IMG_RE = /r2(%3a%2f%2f|:\/\/)stock/i;

function LazySection({ children, placeholder }: { children: React.ReactNode; placeholder?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (visible) return;
    const el = ref.current;
    if (!el) return;
    const obs = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) { setVisible(true); obs.disconnect(); } },
      { rootMargin: '200px' }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visible]);
  return <div ref={ref}>{visible ? children : (placeholder ?? <div className="h-16" />)}</div>;
}

interface Props {
  item: NewsItem | null;
  token: string | null;
  onClose: () => void;
  onOpenUrl: (url: string) => void;
  onSummaryGenerated: () => void;
}

export default function NewsDetailModal({ item, token, onClose, onOpenUrl, onSummaryGenerated }: Props) {
  const {
    currentItem, shareUrl, summarizing, taking, takeError, translating, translated,
    showShare, setShowShare, shareRef, playing, ttsSpeed, setTtsSpeed,
    readerContent, setReaderContent, readerLoading, readerDark, setReaderDark,
    sourceView, setSourceView, screenshotUrl, setScreenshotUrl, screenshotLoading, error, setError,
    savedLater, ttsLoading, illustrating, illustrationUrl, setIllustrationUrl,
    handleTake, handleIllustration, handleSummarize, handleRelatedSelect, handleTranslate,
    handlePlay, handleReadFull, handleScreenshot, copyLink, handleSaveLater,
  } = useDetailActions({ item, token, onSummaryGenerated });

  const analysis = useAnalysisTabs(currentItem?.id ?? null);
  const [relatedArticles, setRelatedArticles] = useState<RelatedArticle[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(true);
  const [relatedExpanded, setRelatedExpanded] = useState(false);
  const [isMobile, setIsMobile] = useState(false);

  const sheetRef = useRef<HTMLDivElement>(null);
  const touchStartYRef = useRef(0);
  const sheetDragging = useRef(false);

  /* ─── Mobile Detection ─── */
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 639px)');
    setIsMobile(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  /* ─── Body Scroll Lock (mobile) ─── */
  useEffect(() => {
    if (isMobile && item) {
      document.body.style.overflow = 'hidden';
      return () => { document.body.style.overflow = ''; };
    }
  }, [isMobile, item]);

  /* ─── Swipe-to-Dismiss (drag handle only) ─── */
  // 直接写 style 绕开 React 重渲染：拖动期间每帧都在改 transform/opacity。
  const handleHandleTouchStart = useCallback((e: React.TouchEvent) => {
    touchStartYRef.current = e.touches[0].clientY;
    sheetDragging.current = true;
    if (sheetRef.current) sheetRef.current.style.transition = 'none';
  }, []);

  const handleHandleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!sheetDragging.current || !sheetRef.current) return;
    const dy = e.touches[0].clientY - touchStartYRef.current;
    if (dy > 0) {
      sheetRef.current.style.transform = `translateY(${dy}px)`;
      sheetRef.current.style.opacity = String(1 - Math.min(dy / 400, 0.4));
    }
  }, []);

  const handleHandleTouchEnd = useCallback((e: React.TouchEvent) => {
    if (!sheetRef.current) return;
    sheetDragging.current = false;
    const dy = e.changedTouches[0].clientY - touchStartYRef.current;
    if (dy > 120) {
      onClose();
    } else {
      sheetRef.current.style.transform = '';
      sheetRef.current.style.opacity = '';
      sheetRef.current.style.transition = 'transform 0.3s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.3s ease';
    }
  }, [onClose]);

  /* ─── 换文章：自动加载三段分析 + 相关推荐 ─── */
  useEffect(() => {
    if (!currentItem) return;
    analysis.loadAll();
    let cancelled = false;
    setRelatedArticles([]);
    setRelatedExpanded(false);
    setRelatedLoading(true);
    getRelatedArticles(currentItem.id)
      .then(data => { if (!cancelled) setRelatedArticles(data.related || []); })
      .catch(() => { if (!cancelled) setRelatedArticles([]); })
      .finally(() => { if (!cancelled) setRelatedLoading(false); });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentItem]);

  /* ─── Computed ─── */
  if (!currentItem) return null;

  const date = formatTime(currentItem.published_at || currentItem.created_at || '');

  return (
    <>
      <style>{GLOBAL_STYLES}</style>

      {/* Backdrop */}
      <div
        className={`fixed inset-0 z-[60] ${isMobile ? 'bg-black/50' : 'bg-black/40 backdrop-blur-sm flex items-center justify-center'}`}
        style={{ animation: 'fadeIn 0.15s ease' }}
        onClick={e => { if (e.target === e.currentTarget) onClose(); }}
        aria-modal="true"
        role="dialog"
      >
        {/* ─── Modal Container ─── */}
        <div
          ref={sheetRef}
          className={
            isMobile
              ? 'absolute bottom-0 left-0 right-0 bg-surface w-full shadow-2xl flex flex-col'
              : 'bg-surface rounded-2xl w-full max-w-[880px] border border-line shadow-pop flex flex-col overflow-hidden'
          }
          style={isMobile
            ? {
                maxHeight: 'min(90vh, calc(100vh - env(safe-area-inset-top, 0px)))',
                borderRadius: '16px 16px 0 0',
                paddingBottom: 'env(safe-area-inset-bottom, 0px)',
                animation: 'sheetUp 0.35s cubic-bezier(0.32, 0.72, 0, 1)',
              }
            : {
                maxHeight: '92vh',
                animation: 'slideUp 0.25s ease',
              }
          }
        >
          {/* ─── Drag Handle (mobile only) ─── */}
          {isMobile && (
            <div
              className="flex justify-center pt-2.5 pb-1.5 cursor-grab active:cursor-grabbing select-none touch-none"
              onTouchStart={handleHandleTouchStart}
              onTouchMove={handleHandleTouchMove}
              onTouchEnd={handleHandleTouchEnd}
              aria-label="拖拽关闭"
            >
              <div className="w-10 h-1 rounded-full bg-gray-300" />
            </div>
          )}

          <DetailHeader item={currentItem} onClose={onClose} />

          {/* ─── Scrollable Content ─── */}
          <div className="overflow-y-auto flex-1 overscroll-contain">
            {/* 阅读栏限宽：标题/正文/AI 区都在 760px 内，顶栏与操作条仍通铺 */}
            <div className="mx-auto w-full max-w-[760px] px-4 sm:px-8 py-5 sm:py-6">
              <h2 className="text-[22px] sm:text-[26px] font-bold leading-[1.3] tracking-tight mb-3 text-fg">{currentItem.title}</h2>

              {/* ─── Meta Row：左信息，右播报胶囊 ─── */}
              <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line pb-4">
                <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-muted">
                  <span>{date}</span>
                  <span className="text-muted/40">·</span>
                  <span>{currentItem.source_lang === 'zh' ? '中文' : '英文'}</span>
                </div>
                <div className="inline-flex items-center gap-0.5 rounded-full border border-line bg-elevated/60 p-0.5">
                  <button
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-muted transition hover:bg-surface hover:text-accent disabled:opacity-40 min-h-[28px] active:scale-[0.97]"
                    onClick={handlePlay}
                    disabled={ttsLoading}
                    aria-label={playing ? '停止播报' : '播报'}
                  >
                    {ttsLoading ? <span className="inline-flex items-center gap-1"><Spinner size={12} /> 加载中</span> : playing ? <span className="inline-flex items-center gap-1"><Icon name="stop" className="w-3.5 h-3.5" /> 停止</span> : <span className="inline-flex items-center gap-1"><Icon name="volume" className="w-3.5 h-3.5" /> 播报</span>}
                  </button>
                  <select
                    className="cursor-pointer rounded-full bg-transparent px-1.5 py-1 text-[11px] text-muted outline-none min-h-[28px]"
                    value={ttsSpeed}
                    onChange={e => setTtsSpeed(Number(e.target.value))}
                    aria-label="播报速度"
                  >
                    <option value={0.5}>0.5x</option>
                    <option value={0.75}>0.75x</option>
                    <option value={1}>1x</option>
                    <option value={1.25}>1.25x</option>
                    <option value={1.5}>1.5x</option>
                  </select>
                </div>
              </div>

              {error && <ErrorBanner error={error} onDismiss={() => setError(null)} />}

              {/* ─── Content Area (animated) ─── */}
              <div key={currentItem.id} style={{ animation: 'fadeSlideIn 0.2s ease-out' }}>

                {/* 原文自带配图做封面（自动配图不上） */}
                {currentItem.image_url && !STOCK_IMG_RE.test(currentItem.image_url) && (
                  <img
                    src={currentItem.image_url}
                    alt=""
                    referrerPolicy="no-referrer"
                    loading="lazy"
                    className="mb-5 w-full max-h-[420px] rounded-xl bg-elevated object-cover object-top"
                    onError={e => { e.currentTarget.style.display = 'none'; }}
                  />
                )}

                <DetailInsights
                  item={currentItem}
                  summarizing={summarizing}
                  taking={taking}
                  takeError={takeError}
                  translating={translating}
                  translated={translated}
                  illustrating={illustrating}
                  illustrationUrl={illustrationUrl}
                  onSummarize={handleSummarize}
                  onTake={handleTake}
                  onTranslate={handleTranslate}
                  onIllustrate={handleIllustration}
                  onClearIllustration={() => setIllustrationUrl(null)}
                />

                {/* ─── Description / Content ─── */}
                {currentItem.description && !readerContent && (
                  <div className="mb-5">
                    <div
                      className="text-[15px] leading-[1.85] text-fg/85 news-content"
                      dangerouslySetInnerHTML={{ __html: sanitizeHtml(currentItem.description) }}
                    />
                    <button
                      className="mt-1 text-[13px] font-medium text-accent hover:underline active:scale-[0.97] transition news-detail-btn"
                      onClick={handleReadFull}
                      disabled={readerLoading}
                    >
                      {readerLoading ? <span className="inline-flex items-center gap-1.5"><Spinner size={12} /> 加载全文中...</span> : '阅读全文 →'}
                    </button>
                  </div>
                )}

                {/* ─── Reader Mode ─── */}
                {readerContent && (
                  <div className={`${readerDark ? 'reader-dark' : 'bg-surface text-fg border-line'} rounded-xl p-6 sm:p-8 my-4 mx-auto border`}>
                    <div className="flex items-center justify-between mb-4">
                      <span className={`text-sm ${readerDark ? 'text-[#7d8592]' : 'text-muted'}`}>{estimateReadingTime(readerContent)} 分钟阅读</span>
                      <div className="flex gap-2">
                        <button className={`text-xs px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 min-h-[32px] transition-all active:scale-[0.97] ${readerDark ? 'reader-dark-bar' : 'bg-elevated text-muted hover:bg-line'}`} onClick={() => setReaderDark(!readerDark)}>
                          {readerDark ? <><Icon name="sun" className="w-3.5 h-3.5" /> 白天</> : <><Icon name="moon" className="w-3.5 h-3.5" /> 夜间</>}
                        </button>
                        <button className={`text-xs px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5 min-h-[32px] transition-all active:scale-[0.97] ${readerDark ? 'reader-dark-bar' : 'bg-elevated text-muted hover:bg-line'}`} onClick={() => setReaderContent(null)} aria-label="关闭阅读">
                          <Icon name="close" className="w-3.5 h-3.5" /> 关闭
                        </button>
                      </div>
                    </div>
                    <div
                      className="leading-[1.9] break-words reader-body"
                      style={{ fontSize: '20px', color: readerDark ? '#d1d5db' : '#1f2937' }}
                      dangerouslySetInnerHTML={{ __html: sanitizeHtml(readerContent) }}
                    />
                  </div>
                )}

                <DetailAnalysis tab={analysis.tab} setTab={analysis.setTab} reports={analysis.reports} onRelatedSelect={handleRelatedSelect} />

                {/* ─── Source View (iframe / screenshot) ─── */}
                {sourceView && (
                  <div className="my-4 rounded-xl overflow-hidden border border-line">
                    <div className="flex items-center justify-between px-4 py-2 bg-elevated/60 border-b border-line">
                      <span className="text-xs text-muted truncate max-w-[50%]">{currentItem.url}</span>
                      <div className="flex gap-2">
                        <button
                          className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line text-muted hover:bg-elevated hover:text-fg active:scale-[0.97] transition-all min-h-[32px]"
                          onClick={handleScreenshot}
                          disabled={screenshotLoading}
                        >
                          {screenshotLoading ? <span className="inline-flex items-center gap-1"><Spinner size={10} /> 截图中</span> : <span className="inline-flex items-center gap-1"><Icon name="camera" className="w-3.5 h-3.5" /> 截图</span>}
                        </button>
                        <button
                          className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line text-muted hover:bg-elevated hover:text-fg active:scale-[0.97] transition-all min-h-[32px]"
                          onClick={() => onOpenUrl(currentItem.url)}
                        >
                          <span className="inline-flex items-center gap-1"><Icon name="external" className="w-3.5 h-3.5" /> 新标签</span>
                        </button>
                        <button
                          className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line text-muted hover:bg-elevated hover:text-fg active:scale-[0.97] transition-all min-h-[32px]"
                          onClick={() => { if (screenshotUrl) { URL.revokeObjectURL(screenshotUrl); setScreenshotUrl(null); } setSourceView(null); }}
                          aria-label="关闭原站"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                    {screenshotUrl ? (
                      <img src={screenshotUrl} alt="screenshot" className="w-full" loading="lazy" />
                    ) : (
                      <iframe
                        src={currentItem.url}
                        className="w-full h-[75vh] bg-white rounded-b-xl"
                        sandbox="allow-scripts allow-same-origin allow-forms"
                        title="source"
                      />
                    )}
                  </div>
                )}

                {/* ─── Related Articles ─── */}
                {(relatedLoading || relatedArticles.length > 0) && (
                  <div className="mt-8 border-t border-line pt-5">
                    {relatedLoading ? (
                      <SkeletonBlock lines={3} className="!py-0" />
                    ) : (
                      <>
                        <div className="flex items-center gap-2 mb-3">
                          <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-fg"><Icon name="paperclip" className="w-3.5 h-3.5 text-accent" /> 相关推荐</span>
                          <span className="px-1.5 py-0.5 rounded-full bg-accent-soft text-accent text-[11px] font-medium">{relatedArticles.length}</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {relatedArticles.slice(0, relatedExpanded ? undefined : 4).map((article, i) => (
                            <button
                              key={article.id || i}
                              className="text-left p-3.5 rounded-xl border border-line bg-surface hover:border-accent/40 hover:shadow-card active:scale-[0.98] transition-all group"
                              onClick={() => {
                                const id = parseInt(article.id);
                                if (!isNaN(id)) handleRelatedSelect(id);
                              }}
                            >
                              {article.score > 0 && (
                                <div className="text-[11px] font-medium text-accent mb-1">{Math.round(article.score * 100)}% 匹配</div>
                              )}
                              <div className="text-[13px] font-medium text-fg leading-snug line-clamp-2 group-hover:text-accent transition-colors">{article.text}</div>
                            </button>
                          ))}
                        </div>
                        {relatedArticles.length > 4 && !relatedExpanded && (
                          <button
                            className="mt-2 w-full text-center text-[12px] font-medium text-accent hover:text-accent/80 py-2 active:scale-[0.97] transition-all"
                            onClick={() => setRelatedExpanded(true)}
                          >
                            查看更多 ({relatedArticles.length - 4})
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}

                {/* ─── Lazy Comments ─── */}
                <LazySection
                  placeholder={
                    <div className="mt-8 border-t border-line pt-5">
                      <div className="h-4 w-20 bg-elevated rounded animate-pulse mb-3" />
                      <SkeletonBlock lines={2} className="!py-0" />
                    </div>
                  }
                >
                  <div className="mt-8 border-t border-line pt-5">
                    <Comments newsId={currentItem.id} token={token} />
                  </div>
                </LazySection>

              </div>
            </div>
          </div>

          <DetailActions
            item={currentItem}
            shareUrl={shareUrl}
            sourceView={sourceView}
            readerContent={readerContent}
            readerLoading={readerLoading}
            savedLater={savedLater}
            showShare={showShare}
            shareRef={shareRef}
            onToggleSource={() => { setSourceView(sourceView ? null : 'iframe'); setReaderContent(null); }}
            onReadFull={handleReadFull}
            onSaveLater={handleSaveLater}
            onCopyLink={copyLink}
            onClose={onClose}
            setShowShare={setShowShare}
          />
        </div>
      </div>
    </>
  );
}
