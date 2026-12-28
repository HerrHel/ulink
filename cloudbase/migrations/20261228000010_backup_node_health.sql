-- 只保存设备别名、服务端时间及对应备份日，不保存文件、用户信息和异常文本。
BEGIN;
CREATE TABLE IF NOT EXISTS private.backup_node_health (
  node text PRIMARY KEY CHECK (node IN ('primary','secondary')),
  checkpoint_at timestamptz,
  base_day date,
  drill_at timestamptz
);
REVOKE ALL ON private.backup_node_health FROM PUBLIC, anon, authenticated;
ALTER TABLE private.backup_node_health ENABLE ROW LEVEL SECURITY;
COMMIT;
