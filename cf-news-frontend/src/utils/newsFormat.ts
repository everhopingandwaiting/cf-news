export function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}

export function estimateReadingTime(html: string): number {
    const text = stripHtml(html);
    const zhChars = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const enWords = (text.match(/\b[a-z]+\b/gi) || []).length;
    return Math.max(1, Math.ceil(zhChars / 300 + enWords / 200));
}

const EVIL_ATTR_RE = /on\w+\s*=\s*["'][^"']*["']/gi;
export function sanitizeHtml(html: string): string {
  let safe = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[\s\S]*?\/?>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<link[\s\S]*?\/?>/gi, '')
    .replace(/<form[\s\S]*?<\/form>/gi, '')
    .replace(/<input[\s\S]*?\/?>/gi, '')
    .replace(/<textarea[\s\S]*?<\/textarea>/gi, '')
    .replace(EVIL_ATTR_RE, '');
  safe = safe.replace(/<img\s/gi, '<img referrerpolicy="no-referrer" ');
  safe = safe.replace(/<img\s[^>]*src="(https?:\/\/[^"]+)"[^>]*>/gi, (match, src) => {
    if (src.startsWith(window.location.origin)) return match;
    return match.replace(src, `/api/image?url=${encodeURIComponent(src)}`);
  });
  return safe;
}

/* 分类唯一来源：Home 的筛选条与各处徽章共用（badge 用于徽章文案，缺省取 label） */
export const CATEGORIES: { key: string; label: string; badge?: string; color: string }[] = [
  { key: 'all', label: '全部', color: '' },
  { key: 'ai', label: 'AI 动态', badge: 'AI', color: 'border border-line text-muted' },
  { key: 'tech', label: '科技', color: 'border border-line text-muted' },
  { key: 'energy', label: '新能源', color: 'border border-line text-muted' },
  { key: 'stocks', label: '股票', color: 'border border-line text-muted' },
  { key: 'funds', label: '基金', color: 'border border-line text-muted' },
  { key: 'science', label: '科学', color: 'border border-line text-muted' },
  { key: 'health', label: '健康', color: 'border border-line text-muted' },
  { key: 'news', label: '新闻', color: 'border border-line text-muted' },
  { key: 'finance', label: '财经', color: 'border border-line text-muted' },
  { key: 'auto', label: '汽车', color: 'border border-line text-muted' },
  { key: 'sports', label: '体育', color: 'border border-line text-muted' },
  { key: 'military', label: '军事', color: 'border border-line text-muted' },
  { key: 'entertainment', label: '娱乐', color: 'border border-line text-muted' },
  { key: 'general', label: '综合', color: 'border border-line text-muted' },
];

export const CAT_NAMES: Record<string, string> = Object.fromEntries(CATEGORIES.map(c => [c.key, c.badge || c.label]));
export const CAT_COLORS: Record<string, string> = Object.fromEntries(CATEGORIES.map(c => [c.key, c.color]));

import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
dayjs.extend(utc);
dayjs.extend(timezone);

const TZ = 'Asia/Shanghai';

export function formatTime(dateStr: string): string {
  if (!dateStr) return '';
  if (dateStr.includes('T') || dateStr.includes('Z')) {
    const d = dayjs.utc(dateStr);
    if (d.isValid()) return d.tz(TZ).format('YYYY-MM-DD HH:mm');
  }
  const d = dayjs.tz(dateStr, TZ);
  if (d.isValid()) return d.format('YYYY-MM-DD HH:mm');
  return dateStr.substring(0, 16).replace('T', ' ');
}
