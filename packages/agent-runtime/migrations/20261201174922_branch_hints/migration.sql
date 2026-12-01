-- 分岐の手がかりから会話記録の位置と根の本文を除き、親の会話・Reset の世代・分岐の時点で持つ。分岐点の無かった手がかりは、時点を 0 にして何も引き継がない。根は分岐の時点より後なら、ターンの準備で親の会話から読んで添える。
UPDATE `sessions` SET `fork` = json_patch(
  json_remove(`fork`, '$.parentSessionId', '$.parentClaudeSessionId', '$.atUuid', '$.rootBody'),
  json_object(
    'parentId', (SELECT `parent_id` FROM `conversations` WHERE `conversations`.`id` = `sessions`.`conversation_id`),
    'parentResets', coalesce((SELECT `p`.`after_reset` FROM `sessions` `p` WHERE `p`.`id` = json_extract(`sessions`.`fork`, '$.parentSessionId')), 0),
    'until', coalesce(json_extract(`fork`, '$.until'), 0)
  )
) WHERE `fork` IS NOT NULL AND json_extract(`fork`, '$.parentId') IS NULL;
