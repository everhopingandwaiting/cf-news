-- 044: 极客公园 RSS 换源（2026-12-31）
-- 根因：https://www.geekpark.net/rss 从 Cloudflare 出口抓取超时（本机 2.8 s 可取），
-- 连续 34 天 0 条（最后一条 2026-11-27）。实测 mainssl 主机同内容 1.5 s 返回 30 条：
--   /api/admin/debug/fetch?url=https://mainssl.geekpark.net/rss.rss → 200, 378 KB, 30 items

UPDATE news_sources
SET feed_url = 'https://mainssl.geekpark.net/rss.rss'
WHERE id = 41 AND feed_url = 'https://www.geekpark.net/rss';

INSERT INTO app_config (key, value) VALUES ('schema_version', '44')
    ON CONFLICT(key) DO UPDATE SET value = '44';
