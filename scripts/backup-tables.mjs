export const ORDER = [
  'plans', 'categories', 'sibling_groups', 'bookmarks', 'custom_attributes',
  'public_category_shares', 'user_security', 'entitlements', 'usage_ledger',
  'orders', 'feedback_messages', 'error_logs', 'link_check_history',
  'data_history', 'deleted_item_graveyard', 'legacy_identity_map', 'audit_log',
  // 20261201000007（审计 F-05）起进快照；无外键，放最后
  'ai_trial_usage', 'user_quota_tz',
  // 20261208000005（F-02 残余）起进快照；无外键
  'group_share_keys',
  // user_security 删除会级联清除保险柜。旧备份缺表时必须拒绝恢复。
  'vault_sync', 'vault_items',
  // 20261215000002：AI 对话与个人记忆云同步（无外键）
  'ai_chat_sessions', 'ai_user_profiles',
]
