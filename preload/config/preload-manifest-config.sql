CREATE TABLE IF NOT EXISTS preload_manifest_config (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '自增主键',
  config_version  INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '配置版本',
  source_page     VARCHAR(64)  NOT NULL DEFAULT 'home' COMMENT '清单来源页面（首页）',
  page_id         VARCHAR(128) NOT NULL COMMENT '候选页面标识',
  page_path       VARCHAR(512) NOT NULL COMMENT '页面路径',
  page_bytes      BIGINT UNSIGNED NOT NULL COMMENT '页面资源字节数',
  first_hop_prob  DECIMAL(8,6) NOT NULL COMMENT '埋点算出的首跳概率',
  sample_count    INT UNSIGNED NOT NULL COMMENT '概率估计样本数',
  hop_count       INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '首跳命中次数',
  expected_bytes  BIGINT UNSIGNED NOT NULL COMMENT '宽度分=page_bytes*first_hop_prob',
  width_threshold BIGINT UNSIGNED NOT NULL COMMENT '宽度阈值，expected_bytes 严格大于才生效',
  min_samples     INT UNSIGNED NOT NULL COMMENT '最小样本门槛',
  rank_no         INT UNSIGNED NOT NULL COMMENT '按宽度分降序排名',
  priority        ENUM('high','low') NOT NULL DEFAULT 'low' COMMENT '前 highCount 个为 high',
  decision        ENUM('included','excluded') NOT NULL COMMENT '是否进清单',
  reject_reason   VARCHAR(64) NULL COMMENT '剔除原因：insufficient_samples/below_width_threshold/invalid_probability',
  generated_at    DATETIME(3) NOT NULL COMMENT '清单生成时间',
  PRIMARY KEY (id),
  UNIQUE KEY uk_config_page (config_version, page_id),
  KEY idx_decision_rank (decision, rank_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='首页预加载清单配置（概率×字节宽度裁切结果）';

INSERT INTO preload_manifest_config (config_version, source_page, page_id, page_path, page_bytes, first_hop_prob, sample_count, hop_count, expected_bytes, width_threshold, min_samples, rank_no, priority, decision, reject_reason, generated_at) VALUES
  (1, 'home', 'msg-center', '/messages', 620000, 0.46, 5000, 2300, 285200, 150000, 200, 1, 'high', 'included', NULL, '2026-12-07 19:07:05.855'),
  (1, 'home', 'order-list', '/orders', 580000, 0.4, 5000, 2000, 232000, 150000, 200, 2, 'high', 'included', NULL, '2026-12-07 19:07:05.855');
