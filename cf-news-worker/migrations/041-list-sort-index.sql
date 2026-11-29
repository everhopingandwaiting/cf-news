-- 041: 列表默认排序索引 + 过滤计数 TTL 提升
--
-- 背景（2026-11-27 收到 D1 免费档告警：账户日读 5,000,000 行被打满）：
--   1) 列表排序在 2026-11-27 改成 `ORDER BY COALESCE(published_at, created_at) DESC, id DESC`，
--      现有索引都是 created_at，COALESCE 匹配不上 → 每次列表请求全表扫 4.4 万行 +
--      TEMP B-TREE 排序（EXPLAIN QUERY PLAN 实测 SEARCH 后跟 USE TEMP B-TREE FOR ORDER BY）。
--      SQLite 的 ORDER BY 索引优化对"表达式索引"不生效（3.49 实测仍走临时排序），
--      所以先把历史 NULL 的 published_at 用 created_at 回填（新数据入库恒非 NULL），
--      再建 (is_deleted, published_at DESC, id DESC) 普通索引，查询侧改成按 published_at 排序。
--   2) 过滤计数（lang/category/source/has_summary）每 10 分钟重算一次，
--      每次 COUNT(*) + JOIN news_sources 扫全库（主库 4.4 万 + 归档 10 万行），
--      144 次/天 ≈ 2000 万行，是配额打满的第二个来源。TTL 提到 24 小时
--      （NEWS_FILTERED_COUNT_TTL，代码侧），1 次/天。
DROP INDEX IF EXISTS idx_news_items_sort;

UPDATE news_items SET published_at = created_at WHERE published_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_news_items_sort
    ON news_items(is_deleted, published_at DESC, id DESC);

INSERT INTO app_config (key, value) VALUES ('schema_version', '41')
    ON CONFLICT(key) DO UPDATE SET value = '41';
