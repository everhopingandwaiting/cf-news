import type { NewsItem } from '../types';
import { stripHtml } from '../utils/newsFormat';
import { Icon } from './trending/icons';
import { ActionTile } from './DetailUi';

interface Props {
  item: NewsItem;
  summarizing: boolean;
  taking: boolean;
  takeError: boolean;
  translating: boolean;
  translated: { title?: string; description?: string } | null;
  illustrating: boolean;
  illustrationUrl: string | null;
  onSummarize: () => void;
  onTake: () => void;
  onTranslate: () => void;
  onIllustrate: () => void;
  onClearIllustration: () => void;
}

/** AI 摘要 / 小编吐槽 / 翻译 / 插画 区块 */
export default function DetailInsights({ item, summarizing, taking, takeError, translating, translated, illustrating, illustrationUrl, onSummarize, onTake, onTranslate, onIllustrate, onClearIllustration }: Props) {
  const hasInsights = !!(item.ai_summary || item.ai_take || translated || illustrationUrl || item.source_lang !== 'zh');
  const isEmpty = !item.ai_summary && !item.ai_take && !translated && !illustrationUrl && item.source_lang === 'zh';
  if (!hasInsights && !isEmpty) return null;

  return (
    <>
      {hasInsights && (
        <div className="mb-5 rounded-xl border border-accent/15 bg-accent-soft/40 p-4 sm:p-5 space-y-3.5">
          {/* 有摘要时它自己就是标题，避免两行 sparkle 标签叠在一起 */}
          {!item.ai_summary && <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-accent"><Icon name="sparkle" className="w-3.5 h-3.5" />AI 洞察</div>}

          {/* AI Summary */}
          {item.ai_summary ? (
            <div>
              <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-accent"><Icon name="sparkle" className="w-3.5 h-3.5" />AI 摘要</div>
              <p className="text-[14px] leading-relaxed text-fg/90">{stripHtml(item.ai_summary)}</p>
            </div>
          ) : (
            <ActionTile icon="sparkle" label="生成 AI 摘要" loading={summarizing} onClick={onSummarize} disabled={summarizing} />
          )}

          {/* AI Take */}
          {item.ai_take ? (
            <div className="border-l-2 border-amber-400 pl-3">
              <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-amber-700 dark:text-amber-400"><Icon name="fire" className="w-3.5 h-3.5" />AI 小编</div>
              <p className="text-[13px] italic leading-relaxed text-amber-900/80 dark:text-amber-600/90">{item.ai_take}</p>
            </div>
          ) : item.ai_summary ? (
            <div>
              {takeError && <p className="text-[11px] text-red-400 mb-1">生成失败，可重试</p>}
              <ActionTile icon="fire" label="AI 吐槽" tone="amber" loading={taking} loadingText="AI 思考中..." onClick={onTake} disabled={taking} />
            </div>
          ) : null}

          {/* Translation */}
          {translated ? (
            <div className="border-l-2 border-emerald-500 pl-3">
              <div className="mb-1 flex items-center gap-1.5 text-[12px] font-semibold text-emerald-700 dark:text-emerald-400"><Icon name="globe" className="w-3.5 h-3.5" />中文翻译</div>
              <p className="text-[14px] leading-relaxed text-fg/90">{translated.description}</p>
            </div>
          ) : item.source_lang !== 'zh' ? (
            <ActionTile icon="globe" label="翻译为中文" tone="emerald" loading={translating} loadingText="翻译中..." onClick={onTranslate} disabled={translating} />
          ) : null}

          {/* AI Illustration */}
          {illustrationUrl ? (
            <div className="rounded-xl overflow-hidden border border-line">
              <img
                src={illustrationUrl}
                alt="AI 插画"
                className="w-full object-cover max-h-64"
                loading="lazy"
                style={{ aspectRatio: '16/9' }}
              />
              <div className="px-3 py-1.5 text-[11px] text-muted bg-surface flex items-center justify-between">
                <span className="inline-flex items-center gap-1"><Icon name="paint" className="w-3 h-3" /> AI 生成插画</span>
                <button
                  className="hover:text-accent transition active:scale-[0.97] min-h-[28px]"
                  onClick={onClearIllustration}
                  aria-label="关闭插画"
                >
                  <Icon name="close" className="w-3 h-3" /> 关闭
                </button>
              </div>
            </div>
          ) : (
            <ActionTile icon="paint" label="AI 插画" tone="purple" loading={illustrating} onClick={onIllustrate} disabled={illustrating} />
          )}
        </div>
      )}

      {/* No AI insights available — generate buttons */}
      {isEmpty && (
        <div className="mb-5 rounded-xl border border-dashed border-line bg-elevated/40 p-4 flex flex-wrap gap-2">
          <ActionTile icon="sparkle" label="生成 AI 摘要" loading={summarizing} onClick={onSummarize} disabled={summarizing} />
          <ActionTile icon="paint" label="AI 插画" tone="purple" loading={illustrating} onClick={onIllustrate} disabled={illustrating} />
        </div>
      )}
    </>
  );
}
