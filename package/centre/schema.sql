CREATE TABLE IF NOT EXISTS system_setting (
  name VARCHAR(80) PRIMARY KEY, value JSON NOT NULL
);
CREATE TABLE IF NOT EXISTS account (
  username VARCHAR(80) PRIMARY KEY, password_hash VARCHAR(200) NOT NULL, role VARCHAR(20) NOT NULL,
  created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS web_session (
  token_hash CHAR(64) PRIMARY KEY, username VARCHAR(80) NOT NULL,
  expires_at DATETIME(3) NOT NULL, INDEX idx_session_expiry (expires_at),
  FOREIGN KEY (username) REFERENCES account(username)
);
CREATE TABLE IF NOT EXISTS audit_log (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, actor VARCHAR(100) NOT NULL, action VARCHAR(80) NOT NULL,
  target VARCHAR(230) NOT NULL, detail JSON NOT NULL, created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS edge_node (
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  credential_hash CHAR(64) NOT NULL, connection_source VARCHAR(100),
  status JSON, connected BOOLEAN NOT NULL DEFAULT FALSE, last_seen DATETIME(3),
  device VARCHAR(8) NOT NULL DEFAULT 'CPU', version INT UNSIGNED NOT NULL DEFAULT 0,
  created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS station (
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  station_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  config JSON NOT NULL, version INT UNSIGNED NOT NULL, applied JSON,
  PRIMARY KEY (edge_id, station_id), FOREIGN KEY (edge_id) REFERENCES edge_node(edge_id)
);
CREATE TABLE IF NOT EXISTS station_revision (
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  station_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version INT UNSIGNED NOT NULL, config JSON NOT NULL,
  PRIMARY KEY (edge_id, station_id, version)
);
CREATE TABLE IF NOT EXISTS inspection_delivery (
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  inspection_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  event_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payload_hash CHAR(64) NOT NULL, created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (edge_id, inspection_id), UNIQUE KEY uq_delivery_event (edge_id,event_id)
);
CREATE TABLE IF NOT EXISTS station_count (
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  station_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  normal_count BIGINT UNSIGNED NOT NULL DEFAULT 0, problem_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (edge_id,station_id)
);
CREATE TABLE IF NOT EXISTS continuous_delivery (
  unit_hash CHAR(64) PRIMARY KEY, inspection_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL
);
CREATE TABLE IF NOT EXISTS vision_inspection_record (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  inspection_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  station_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  profile VARCHAR(96) NOT NULL, event JSON NOT NULL, max_conf DOUBLE NOT NULL,
  capture_time DATETIME(3) NOT NULL, judged_at DATETIME(3) NOT NULL,
  image_status VARCHAR(12) NOT NULL DEFAULT 'PENDING', raw_image_path VARCHAR(400), image_hash CHAR(64),
  UNIQUE KEY uq_inspection (edge_id, inspection_id), INDEX idx_inspection_profile (profile,id)
);
CREATE TABLE IF NOT EXISTS annotation_task (
  id BIGINT UNSIGNED PRIMARY KEY, source_type VARCHAR(24) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'OPEN', labels JSON, yolo_path VARCHAR(400),
  reviewer VARCHAR(80), reviewed_at DATETIME(3),
  FOREIGN KEY (id) REFERENCES vision_inspection_record(id)
);
CREATE TABLE IF NOT EXISTS inspection_evidence (
  record_id BIGINT UNSIGNED NOT NULL, frame_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  raw_image_path VARCHAR(400), image_hash CHAR(64), ordinal INT NOT NULL,
  labels JSON, yolo_path VARCHAR(400), reviewer VARCHAR(80),
  PRIMARY KEY (record_id,frame_id), FOREIGN KEY (record_id) REFERENCES vision_inspection_record(id)
);
CREATE TABLE IF NOT EXISTS sample (
  id CHAR(64) PRIMARY KEY, profile VARCHAR(96) NOT NULL, kind VARCHAR(16) NOT NULL,
  image_hash CHAR(64) NOT NULL, image_path VARCHAR(400) NOT NULL, label_path VARCHAR(400) NOT NULL,
  created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_sample_image (profile,image_hash), INDEX idx_sample_pool (profile,kind,created_at)
);
CREATE TABLE IF NOT EXISTS model_version_registry (
  version_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  profile VARCHAR(96) NOT NULL, base_version VARCHAR(96), weights_url VARCHAR(400) NOT NULL,
  sha256 CHAR(64) NOT NULL, class_names JSON NOT NULL, metrics JSON, golden_digest CHAR(64),
  state VARCHAR(20) NOT NULL, created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_model_profile (profile,created_at)
);
CREATE TABLE IF NOT EXISTS priority_sample (
  sample_id CHAR(64) PRIMARY KEY, FOREIGN KEY (sample_id) REFERENCES sample(id)
);
CREATE TABLE IF NOT EXISTS training_job (
  id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  profile VARCHAR(96) NOT NULL, base_version VARCHAR(96) NOT NULL,
  training_settings JSON NOT NULL, snapshot JSON NOT NULL, status VARCHAR(20) NOT NULL,
  lease CHAR(36), worker_id VARCHAR(96), lease_until DATETIME(3), attempts INT UNSIGNED NOT NULL DEFAULT 0,
  failure VARCHAR(1600), model_version VARCHAR(96), artifact_sha256 CHAR(64), metrics JSON,
  created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3), finished_at DATETIME(3),
  INDEX idx_jobs_status (status,created_at)
);
CREATE TABLE IF NOT EXISTS deployment (
  id CHAR(36) PRIMARY KEY,
  edge_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  station_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  model_version VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action VARCHAR(12) NOT NULL, state VARCHAR(20) NOT NULL, expected_config INT NOT NULL,
  previous_version VARCHAR(96), details JSON, approved_by VARCHAR(80) NOT NULL,
  expires_at DATETIME(3) NOT NULL, created_at TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_deployment_station (edge_id,station_id,created_at)
);
