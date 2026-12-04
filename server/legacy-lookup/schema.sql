-- 獨立舊資料庫專用；由匯入腳本執行，絕不套用至家教主庫。
CREATE TABLE IF NOT EXISTS lookup_packages (
  id text PRIMARY KEY,
  data jsonb NOT NULL,
  overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  scope_branch text,
  active boolean NOT NULL DEFAULT true
);
ALTER TABLE lookup_packages ADD COLUMN IF NOT EXISTS scope_branch text;
CREATE TABLE IF NOT EXISTS lookup_records (
  package_id text NOT NULL REFERENCES lookup_packages(id),
  position integer NOT NULL,
  data jsonb NOT NULL,
  PRIMARY KEY (package_id, position)
);
CREATE TABLE IF NOT EXISTS lookup_checks (
  package_id text PRIMARY KEY REFERENCES lookup_packages(id),
  checked boolean NOT NULL DEFAULT false,
  checked_at timestamptz,
  checked_by text,
  checked_by_label text,
  updated_at timestamptz
);
CREATE TABLE IF NOT EXISTS lookup_edits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  package_id text NOT NULL REFERENCES lookup_packages(id),
  actor_id text NOT NULL,
  actor_label text,
  changed_at timestamptz NOT NULL DEFAULT now(),
  before_data jsonb NOT NULL,
  after_data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS lookup_imports (
  digest text PRIMARY KEY,
  imported_at timestamptz NOT NULL DEFAULT now(),
  package_count integer NOT NULL,
  record_count integer NOT NULL,
  metadata jsonb
);
ALTER TABLE lookup_imports ADD COLUMN IF NOT EXISTS metadata jsonb;
