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
        <div className="mb-4 rounded-xl border border-gray-100 bg-white p-3 sm:p-4 space-y-2.5">
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-gray-400 uppercase tracking-wider mb-0.5"><span className="w-1.5 h-1.5 rounded-full bg-indigo-400" />AI 洞察</div>

          {/* AI Summary */}
          {item.ai_summary ? (
            <div className="rounded-lg border-l-[3px] border-indigo-500 bg-accent-soft px-4 py-3">
              <div className="mb-1.5 text-[12px] font-semibold text-accent">AI 摘要</div>
              <p className="text-[13px] leading-relaxed text-fg/80">{stripHtml(item.ai_summary)}</p>
            </div>
          ) : (
            <ActionTile icon="sparkle" label="生成 AI 摘要" loading={summarizing} onClick={onSummarize} disabled={summarizing} />
          )}

          {/* AI Take */}
          {item.ai_take ? (
            <div className="rounded-lg border-l-[3px] border-amber-400 bg-amber-500/10 px-4 py-3">
              <div className="mb-1.5 text-[12px] font-semibold text-amber-700 dark:text-amber-400">AI 小编</div>
              <p className="text-[13px] italic leading-relaxed text-amber-900/80 dark:text-amber-100/80">{item.ai_take}</p>
            </div>
          ) : item.ai_summary ? (
            <div>
              {takeError && <p className="text-[11px] text-red-400 mb-1">生成失败，可重试</p>}
              <ActionTile icon="fire" label="AI 吐槽" tone="amber" loading={taking} loadingText="AI 思考中..." onClick={onTake} disabled={taking} />
            </div>
          ) : null}

          {/* Translation */}
          {translated ? (
            <div className="rounded-lg border-l-[3px] border-emerald-500 bg-emerald-500/10 px-4 py-3">
              <div className="mb-1.5 text-[12px] font-semibold text-emerald-700 dark:text-emerald-400">中文翻译</div>
              <p className="text-[13px] leading-relaxed text-fg/80">{translated.description}</p>
            </div>
          ) : item.source_lang !== 'zh' ? (
            <ActionTile icon="globe" label="翻译为中文" tone="emerald" loading={translating} loadingText="翻译中..." onClick={onTranslate} disabled={translating} />
          ) : null}

          {/* AI Illustration */}
          {illustrationUrl ? (
            <div className="rounded-lg overflow-hidden border border-gray-200">
              <img
                src={illustrationUrl}
                alt="AI 插画"
                className="w-full object-cover max-h-64"
                loading="lazy"
                style={{ aspectRatio: '16/9' }}
              />
              <div className="px-3 py-1.5 text-[11px] text-gray-400 bg-white flex items-center justify-between">
                <span className="inline-flex items-center gap-1"><Icon name="paint" className="w-3 h-3" /> AI 生成插画</span>
                <button
                  className="hover:text-indigo-500 transition active:scale-[0.97] min-h-[28px]"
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
        <div className="mb-5 rounded-xl border border-dashed border-gray-200 bg-gray-50/50 p-4 flex flex-wrap gap-2">
          <ActionTile icon="sparkle" label="生成 AI 摘要" loading={summarizing} onClick={onSummarize} disabled={summarizing} />
          <ActionTile icon="paint" label="AI 插画" tone="purple" loading={illustrating} onClick={onIllustrate} disabled={illustrating} />
        </div>
      )}
    </>
  );
}
