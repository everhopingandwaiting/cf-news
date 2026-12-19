-- 042: 供应商链清理（2026-12-16 全量探针后）
-- 删除 zen（用户指令；匿名免费档 FreeUsageLimitError / CF 1010，key 已无）。
-- 停用仅限「密钥失效、无法自愈」的供应商：
--   orcarouter  401 "此 API 密钥已被重置"（换新 key 后手动 enabled=1）
--   kilo        401 INVALID_TOKEN（换新 key 后手动 enabled=1）
-- 额度/目录会自愈的（agnes 超时、freemodel 余额、openrouter 免费目录轮换、
-- nvidia 模型 EOL 后上新）保持 enabled=1：callAI 的 markFailed 按 TTL 动态跳过，
-- modelRefresher 每日探针成功会自动恢复模型，静态停用会永久切断这条自愈路径。
-- 保留：zhipu（探针 OK）、sensenova（配额受限但可用）、cloudflare（Workers AI fallback）。

DELETE FROM provider_models WHERE provider = 'zen';
DELETE FROM providers WHERE name = 'zen';

UPDATE providers SET enabled = 0 WHERE name IN ('orcarouter', 'kilo');

INSERT INTO app_config (key, value) VALUES ('schema_version', '42')
    ON CONFLICT(key) DO UPDATE SET value = '42';
