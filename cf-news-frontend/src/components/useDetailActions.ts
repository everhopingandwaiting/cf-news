import { useState, useEffect, useRef } from 'react';
import type { NewsItem } from '../types';
import { addReadLater, getNewsContent, getNewsItem, translate, triggerIllustration, triggerSummarizeOne, triggerTake } from '../api/client';
import { stripHtml } from '../utils/newsFormat';

/** 错误条 + 它自己的重试动作（不再靠 error 文案猜该重试什么） */
export interface DetailError { msg: string; retry?: () => void }

interface Options {
  item: NewsItem | null;
  token: string | null;
  onSummaryGenerated: () => void;
}

export function useDetailActions({ item, token, onSummaryGenerated }: Options) {
  const [currentItem, setCurrentItem] = useState<NewsItem | null>(null);
  const [summarizing, setSummarizing] = useState(false);
  const [taking, setTaking] = useState(false);
  const [takeError, setTakeError] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [translated, setTranslated] = useState<{ title?: string; description?: string } | null>(null);
  const [showShare, setShowShare] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [ttsSpeed, setTtsSpeed] = useState(1);
  const [readerContent, setReaderContent] = useState<string | null>(null);
  const [readerLoading, setReaderLoading] = useState(false);
  const [readerDark, setReaderDark] = useState(false);
  const [sourceView, setSourceView] = useState<'iframe' | null>(null);
  const [screenshotUrl, setScreenshotUrl] = useState<string | null>(null);
  const [screenshotLoading, setScreenshotLoading] = useState(false);
  const [error, setError] = useState<DetailError | null>(null);
  const [savedLater, setSavedLater] = useState(false);
  const [ttsLoading, setTtsLoading] = useState(false);
  const [illustrating, setIllustrating] = useState(false);
  const [illustrationUrl, setIllustrationUrl] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const shareRef = useRef<HTMLDivElement>(null);

  const shareUrl = currentItem ? `${window.location.origin}/share/${currentItem.id}` : '';

  useEffect(() => {
    setCurrentItem(item);
    setTranslated(null);
    setTakeError(false);
    setError(null);
    setReaderContent(null);
    setSourceView(null);
    setSavedLater(false);
    setIllustrationUrl(item?.ai_illustration || null);
    if (screenshotUrl) { URL.revokeObjectURL(screenshotUrl); setScreenshotUrl(null); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);

  useEffect(() => {
    if (!showShare) return;
    function handleClick(e: MouseEvent) {
      if (shareRef.current && !shareRef.current.contains(e.target as Node)) setShowShare(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [showShare]);

  async function handleTake() {
    if (!currentItem) return;
    setTaking(true);
    setTakeError(false);
    try {
      const data = await triggerTake(currentItem.id);
      if (data.take) {
        setCurrentItem({ ...currentItem, ai_take: data.take });
        onSummaryGenerated();
      } else {
        setTakeError(true);
      }
    } catch {
      setTakeError(true);
      setError({ msg: 'AI 小编生成失败，请稍后重试', retry: handleTake });
    }
    setTaking(false);
  }

  async function handleIllustration() {
    if (!currentItem || illustrating) return;
    setIllustrating(true);
    try {
      const data = await triggerIllustration(currentItem.id);
      if (data.image_url) {
        setIllustrationUrl(data.image_url);
      } else {
        setError({ msg: 'AI 插画生成失败', retry: handleIllustration });
      }
    } catch {
      setError({ msg: 'AI 插画生成失败，请稍后重试', retry: handleIllustration });
    }
    setIllustrating(false);
  }

  async function handleSummarize() {
    if (!currentItem) return;
    setSummarizing(true);
    try {
      await triggerSummarizeOne(currentItem.id);
      const updated = await getNewsItem(currentItem.id);
      if (updated) setCurrentItem(updated);
      onSummaryGenerated();
    } catch {
      setError({ msg: 'AI 摘要生成失败，请稍后重试', retry: handleSummarize });
    }
    setSummarizing(false);
  }

  async function handleRelatedSelect(newsId: number) {
    try {
      const selected = await getNewsItem(newsId);
      if (selected) {
        setCurrentItem(selected);
        setIllustrationUrl(selected.ai_illustration || null);
        setIllustrating(false);
        document.title = `${selected.title} - News`;
        window.history.replaceState({}, '', `/share/${newsId}`);
      }
    } catch {
      setError({ msg: '相关推荐加载失败' });
    }
  }

  async function handleTranslate() {
    if (!currentItem) return;
    setTranslating(true);
    try {
      const text = stripHtml(currentItem.description || currentItem.content || '');
      const data = await translate(text, 'zh');
      if (data.translated) {
        setTranslated({ title: currentItem.title, description: data.translated });
      } else {
        setError({ msg: '翻译失败，请稍后重试', retry: handleTranslate });
      }
    } catch {
      setError({ msg: '翻译失败，请稍后重试', retry: handleTranslate });
    }
    setTranslating(false);
  }

  function handlePlay() {
    if (!currentItem) return;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
      setPlaying(false);
      return;
    }
    if ('speechSynthesis' in window && speechSynthesis.speaking) {
      speechSynthesis.cancel();
      setPlaying(false);
      return;
    }
    const text = readerContent
      ? stripHtml(readerContent)
      : stripHtml(currentItem.ai_summary || currentItem.title);
    if (!text.trim()) {
      setError({ msg: '没有可播报的内容，请先生成 AI 摘要', retry: handleSummarize });
      return;
    }
    if ('speechSynthesis' in window) {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = currentItem.source_lang === 'zh' ? 'zh-CN' : 'en-US';
      utterance.rate = ttsSpeed;
      utterance.onend = () => setPlaying(false);
      utterance.onerror = () => { setPlaying(false); playTtsApi(text); };
      try {
        setPlaying(true);
        speechSynthesis.speak(utterance);
        return;
      } catch {
        speechSynthesis.cancel();
      }
    }
    playTtsApi(text);
  }

  async function playTtsApi(text: string) {
    try {
      setTtsLoading(true);
      setPlaying(true);
      const res = await fetch(`/api/tts?text=${encodeURIComponent(text.slice(0, 500))}`);
      if (!res.ok) throw new Error('TTS failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => { setPlaying(false); audioRef.current = null; URL.revokeObjectURL(url); };
      audio.onerror = () => { setPlaying(false); audioRef.current = null; URL.revokeObjectURL(url); setError({ msg: '语音播报出错' }); };
      await audio.play();
    } catch {
      setPlaying(false);
      setError({ msg: '语音播报失败' });
    } finally {
      setTtsLoading(false);
    }
  }

  async function handleReadFull() {
    if (!currentItem) return;
    if (readerContent) { setReaderContent(null); return; }
    setSourceView(null);
    setReaderLoading(true);
    try {
      const data = await getNewsContent(currentItem.id);
      if (data.content) {
        setReaderContent(data.content);
      } else {
        setError({ msg: data.error || '阅读全文加载失败', retry: handleReadFull });
      }
    } catch {
      setError({ msg: '阅读全文加载失败', retry: handleReadFull });
    }
    setReaderLoading(false);
  }

  async function handleScreenshot() {
    if (!currentItem) return;
    if (screenshotUrl) { URL.revokeObjectURL(screenshotUrl); setScreenshotUrl(null); return; }
    setScreenshotLoading(true);
    try {
      const res = await fetch(`/api/screenshot?url=${encodeURIComponent(currentItem.url)}`);
      if (res.ok) {
        const blob = await res.blob();
        setScreenshotUrl(URL.createObjectURL(blob));
      } else {
        setError({ msg: '截图失败，请稍后重试', retry: handleScreenshot });
      }
    } catch {
      setError({ msg: '截图失败，请稍后重试', retry: handleScreenshot });
    }
    setScreenshotLoading(false);
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(shareUrl);
    } catch {
      setError({ msg: '复制失败，请检查浏览器权限' });
    }
  }

  async function handleSaveLater() {
    if (!currentItem) return;
    if (!token) { setError({ msg: '请先登录以使用稍后读' }); return; }
    try {
      await addReadLater(currentItem.id);
      setSavedLater(true);
    } catch {
      setError({ msg: '加入稍后读失败' });
    }
  }

  return {
    currentItem, shareUrl,
    summarizing, taking, takeError, translating, translated,
    showShare, setShowShare, shareRef,
    playing, ttsSpeed, setTtsSpeed,
    readerContent, setReaderContent, readerLoading, readerDark, setReaderDark,
    sourceView, setSourceView, screenshotUrl, screenshotLoading, setScreenshotUrl,
    error, setError, savedLater, ttsLoading, illustrating, illustrationUrl, setIllustrationUrl,
    handleTake, handleIllustration, handleSummarize, handleRelatedSelect, handleTranslate,
    handlePlay, handleReadFull, handleScreenshot, copyLink, handleSaveLater,
  };
}

export type DetailActions = ReturnType<typeof useDetailActions>;
