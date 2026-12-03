-- ══════════════════════════════════════════════════════════════════
-- Genosub Task Manager — MySQL schema
-- server.js runs this automatically on boot when the `users` table is
-- missing (fresh database). Tables used only by O2D extras are created
-- by server.js itself on first use.
-- ══════════════════════════════════════════════════════════════════

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  notification_email VARCHAR(255),
  password VARCHAR(255) NOT NULL,
  role VARCHAR(50),
  phone VARCHAR(50),
  profile_image MEDIUMTEXT,
  department VARCHAR(100),
  week_off VARCHAR(50),
  extra_off VARCHAR(50),
  is_active TINYINT DEFAULT 1,
  page_access TEXT DEFAULT NULL,
  force_logout_at DATETIME DEFAULT NULL,
  track_km TINYINT DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS delegation_tasks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(500),
  description TEXT,
  assigned_to INT,
  assigned_by INT,
  due_date DATE,
  start_date DATE,
  status VARCHAR(50),
  priority VARCHAR(50),
  approval VARCHAR(50),
  waiting_approval INT DEFAULT 0,
  remarks TEXT,
  link VARCHAR(1000),
  revision_status VARCHAR(50),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  last_reminder_date DATE,
  completed_at DATETIME,
  INDEX idx_assigned_to (assigned_to),
  INDEX idx_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS checklist_tasks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(500),
  description TEXT,
  assigned_to INT,
  assigned_by INT,
  due_date DATE,
  start_date DATE,
  status VARCHAR(50),
  priority VARCHAR(50),
  remarks TEXT,
  frequency VARCHAR(50),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME,
  INDEX idx_assigned_to (assigned_to),
  INDEX idx_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS task_approvals (
  id INT AUTO_INCREMENT PRIMARY KEY,
  task_id INT,
  task_type VARCHAR(50),
  requested_by INT,
  requested_to INT,
  action_type VARCHAR(50),
  status VARCHAR(50),
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_task (task_id, task_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS task_transfers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  task_id INT,
  task_type VARCHAR(50),
  from_user INT,
  to_user INT,
  requested_by INT,
  status VARCHAR(50),
  note TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_task (task_id, task_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS task_comments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  task_id INT,
  task_type VARCHAR(50),
  user_id INT,
  comment TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_task (task_id, task_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS holidays (
  id INT AUTO_INCREMENT PRIMARY KEY,
  date DATE,
  name VARCHAR(255)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS o2d_dealers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  counter_name VARCHAR(255) NOT NULL UNIQUE,
  city VARCHAR(255),
  phone VARCHAR(50),
  credit_limit DECIMAL(12,2),
  location_lat DECIMAL(10,7),
  location_lng DECIMAL(10,7),
  location_address VARCHAR(500),
  kyc_aadhar_url VARCHAR(1000),
  kyc_pan_url VARCHAR(1000),
  kyc_gst_url VARCHAR(1000),
  kyc_shop_url VARCHAR(1000),
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS o2d_step_doers (
  step_n INT NOT NULL,
  user_id INT NOT NULL,
  PRIMARY KEY (step_n, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS o2d_dealer_payments (
  id INT AUTO_INCREMENT PRIMARY KEY,
  counter_name VARCHAR(255) NOT NULL,
  amount DECIMAL(12,2),
  due_date DATE,
  paid_date DATE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_counter (counter_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- O2D orders when O2D_SHEET_ID is not set: one row per order line, cells as a JSON
-- array in the old sheet's column layout (A = index 0). server.js also creates it.
CREATE TABLE IF NOT EXISTS o2d_sheet (
  row_num INT PRIMARY KEY,
  cells MEDIUMTEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Uploaded files (invoices, photos, dispatch videos, KYC) when Google Drive is not
-- set up. Public files are served at /f/<token>, private ones need a login.
CREATE TABLE IF NOT EXISTS app_files (
  id INT AUTO_INCREMENT PRIMARY KEY,
  token CHAR(24) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  mime VARCHAR(120) NOT NULL,
  size INT NOT NULL,
  is_public TINYINT NOT NULL DEFAULT 0,
  data LONGBLOB NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Leads CRM (crm.js creates these too). Times are IST.
CREATE TABLE IF NOT EXISTS crm_campaigns (
  id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(120) NOT NULL, sort INT NOT NULL DEFAULT 0,
  is_active TINYINT NOT NULL DEFAULT 1, created_at DATETIME NULL, UNIQUE KEY uq_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS crm_stages (
  id INT AUTO_INCREMENT PRIMARY KEY, campaign_id INT NOT NULL, name VARCHAR(80) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'open', color VARCHAR(16) NULL, sort INT NOT NULL DEFAULT 0, INDEX idx_campaign (campaign_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS crm_leads (
  id INT AUTO_INCREMENT PRIMARY KEY, campaign_id INT NOT NULL, stage_id INT NOT NULL,
  name VARCHAR(200) NOT NULL DEFAULT '', phone VARCHAR(30) NOT NULL DEFAULT '', phone_key VARCHAR(10) NULL, alt_phone VARCHAR(30) NULL,
  email VARCHAR(200) NULL, company VARCHAR(200) NULL, city VARCHAR(120) NULL, state VARCHAR(120) NULL, address VARCHAR(500) NULL, pincode VARCHAR(12) NULL,
  source VARCHAR(20) NOT NULL DEFAULT 'MANUAL', source_detail VARCHAR(200) NULL, product VARCHAR(300) NULL, message TEXT NULL,
  category VARCHAR(120) NULL, tag VARCHAR(120) NULL, remark VARCHAR(1000) NULL,
  assigned_to INT NULL, next_followup_at DATETIME NULL, last_call_at DATETIME NULL, last_call_status VARCHAR(20) NULL,
  calls_count INT NOT NULL DEFAULT 0, enquiries INT NOT NULL DEFAULT 1,
  lead_at DATETIME NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, created_by INT NULL,
  INDEX idx_phone (phone_key), INDEX idx_assigned (assigned_to), INDEX idx_stage (stage_id), INDEX idx_campaign (campaign_id),
  INDEX idx_followup (next_followup_at), INDEX idx_lead_at (lead_at), INDEX idx_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS crm_activities (
  id INT AUTO_INCREMENT PRIMARY KEY, lead_id INT NOT NULL, user_id INT NULL, type VARCHAR(20) NOT NULL,
  call_status VARCHAR(20) NULL, note TEXT NULL, meta VARCHAR(1000) NULL, created_at DATETIME NOT NULL,
  INDEX idx_lead (lead_id), INDEX idx_type_time (type, created_at), INDEX idx_user_time (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS crm_lead_refs (
  source VARCHAR(20) NOT NULL, ref VARCHAR(80) NOT NULL, lead_id INT NOT NULL, created_at DATETIME NULL, PRIMARY KEY (source, ref)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS crm_sync_log (
  id INT AUTO_INCREMENT PRIMARY KEY, source VARCHAR(20) NOT NULL, ok TINYINT NOT NULL, fetched INT NOT NULL DEFAULT 0,
  added INT NOT NULL DEFAULT 0, repeats INT NOT NULL DEFAULT 0, message VARCHAR(1000) NULL, at DATETIME NOT NULL, INDEX idx_at (at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
