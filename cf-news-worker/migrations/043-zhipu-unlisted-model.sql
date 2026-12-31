-- 043: 恢复智谱主力模型 + 供应商链对齐线上可用性（2026-12-31）
-- 根因：glm-4-flash-250414 已从 zhipu /models 列表消失但仍返回 200（实测 2.0 s），
-- modelRefresher 的目录校准按「未列出即失效」把它禁用 → 整条链只剩撞神经元日帽的
-- cloudflare（成功率 30%），近 7 天摘要覆盖率跌到 7.7%。代码侧已改为「近窗口有成功
-- 证据就不禁用」（modelRefresher 步骤 ①），这里把被误关的模型打开。
-- 供应商链去掉已删除的 zen、已停用的 kilo、0 个启用模型的 sensenova 保持末位
--（仍在链上才有 modelRefresher 探针这条自愈路径）；freemodel 提到 cloudflare 前
--（实测 gpt-5.6-sol 200）；agnes 置末（近 7 天 287 次调用仅 16 次成功，HTTP 429/1015）。

UPDATE provider_models
SET enabled = 1
WHERE provider = 'zhipu' AND model_id = 'glm-4-flash-250414';

INSERT INTO app_config (key, value) VALUES ('provider_order', 'zhipu,freemodel,cloudflare,agnes,sensenova')
    ON CONFLICT(key) DO UPDATE SET value = 'zhipu,freemodel,cloudflare,agnes,sensenova';

INSERT INTO app_config (key, value) VALUES ('schema_version', '43')
    ON CONFLICT(key) DO UPDATE SET value = '43';
