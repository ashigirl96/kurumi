-- rebuild reviewed: sessions と inbound_messages を参照する外部キーは無く、行は id と値のまま写す。移行前の会話の鍵 (channel, agent, conversation) は親の会話の行 1 つに対応し、sessions と inbound_messages はその行の id を持つ。access の行は親の会話の access 列へ移り、access 表は無くなる。移行前の inbound_messages の一意制約 (channel, agent, platform_message_id) はより強いので、新しい (conversation_id, platform_message_id) には違反しない。
CREATE TABLE `conversations` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`agent` text NOT NULL,
	`room` text NOT NULL,
	`thread_root` text NOT NULL,
	`parent_id` integer,
	`kind` text NOT NULL,
	`name` text,
	`style` text,
	`access` text,
	`joined` integer DEFAULT false NOT NULL,
	`created_by` text,
	CONSTRAINT `fk_conversations_parent_id_conversations_id_fk` FOREIGN KEY (`parent_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `conversations_channel_agent_room_thread_root_unique` UNIQUE(`channel`,`agent`,`room`,`thread_root`),
	CONSTRAINT "conversations_kind_check" CHECK("kind" in ('dm','channel')),
	CONSTRAINT "conversations_style_check" CHECK("style" in ('timeline','threads')),
	CONSTRAINT "conversations_access_check" CHECK("access" in ('user','everyone')),
	CONSTRAINT "conversations_created_by_check" CHECK("created_by" in ('user','agent','mention')),
	CONSTRAINT "conversations_shape_check" CHECK(("thread_root" = '' and "parent_id" is null and "style" is not null and "created_by" is null) or ("thread_root" <> '' and "parent_id" is not null and "style" is null and "access" is null and "created_by" is not null)),
	CONSTRAINT "conversations_dm_check" CHECK("kind" <> 'dm' or "thread_root" <> '' or ("style" = 'timeline' and "access" = 'user'))
);
--> statement-breakpoint
-- 移行前の会話は、Session・受信・利用許可のどれかに現れた (channel, agent, conversation) ごとに親の会話 1 行にする。種類は受信に残した値を、無ければ Slack の DM の id（D で始まる）を使う。DM は流れの型で利用者のみ、チャンネルは threads 型で、利用許可は access の行を引き継ぐ（行が無ければ未許可）。
INSERT INTO `conversations` (`channel`, `agent`, `room`, `thread_root`, `kind`, `name`, `style`, `access`) SELECT
	k.`channel`,
	k.`agent`,
	k.`conversation`,
	'',
	k.`kind`,
	(SELECT i.`conversation_name` FROM `inbound_messages` i WHERE i.`channel` = k.`channel` AND i.`agent` = k.`agent` AND i.`conversation` = k.`conversation` AND i.`conversation_name` IS NOT NULL ORDER BY i.`id` DESC LIMIT 1),
	CASE k.`kind` WHEN 'dm' THEN 'timeline' ELSE 'threads' END,
	CASE k.`kind` WHEN 'dm' THEN 'user' ELSE (SELECT a.`level` FROM `access` a WHERE a.`channel` = k.`channel` AND a.`agent` = k.`agent` AND a.`conversation` = k.`conversation`) END
FROM (
	SELECT u.`channel`, u.`agent`, u.`conversation`, coalesce(
		(SELECT i.`conversation_kind` FROM `inbound_messages` i WHERE i.`channel` = u.`channel` AND i.`agent` = u.`agent` AND i.`conversation` = u.`conversation` AND i.`conversation_kind` IS NOT NULL ORDER BY i.`id` DESC LIMIT 1),
		CASE WHEN u.`channel` = 'slack' AND u.`conversation` LIKE 'D%' THEN 'dm' ELSE 'channel' END
	) AS `kind`
	FROM (
		SELECT `channel`, `agent`, `conversation` FROM `sessions`
		UNION SELECT `channel`, `agent`, `conversation` FROM `inbound_messages`
		UNION SELECT `channel`, `agent`, `conversation` FROM `access`
	) u
) k;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_sessions` (
	`id` text PRIMARY KEY,
	`conversation_id` integer NOT NULL,
	`claude_session_id` text,
	`status` text NOT NULL,
	CONSTRAINT `fk_sessions_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT "sessions_status_check" CHECK("status" in ('active','lost','ended'))
);
--> statement-breakpoint
INSERT INTO `__new_sessions`(`id`, `conversation_id`, `claude_session_id`, `status`) SELECT s.`id`, c.`id`, s.`claude_session_id`, s.`status` FROM `sessions` s JOIN `conversations` c ON c.`channel` = s.`channel` AND c.`agent` = s.`agent` AND c.`room` = s.`conversation` AND c.`thread_root` = '';--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
ALTER TABLE `__new_sessions` RENAME TO `sessions`;--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_conversation` ON `sessions` (`conversation_id`) WHERE "sessions"."status" = 'active';--> statement-breakpoint
CREATE TABLE `__new_inbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`conversation_id` integer NOT NULL,
	`platform_message_id` text NOT NULL,
	`sender` text NOT NULL,
	`sender_name` text,
	`from_user` integer DEFAULT true NOT NULL,
	`mentioned` integer NOT NULL,
	`body` text NOT NULL,
	`received_at` integer NOT NULL,
	`turn_id` integer,
	`answered_at` integer,
	`outcome` text,
	CONSTRAINT `fk_inbound_messages_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `fk_inbound_messages_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `inbound_messages_conversation_id_platform_message_id_unique` UNIQUE(`conversation_id`,`platform_message_id`),
	CONSTRAINT "inbound_messages_outcome_check" CHECK("outcome" in ('answered','interrupted','failed'))
);
--> statement-breakpoint
-- 移行前の受信は、チャンネルではメンションのあるものだけを保存していたので、チャンネルの行は mentioned とする。スラッシュコマンドの行も呼びかけである。
INSERT INTO `__new_inbound_messages`(`id`, `conversation_id`, `platform_message_id`, `sender`, `sender_name`, `from_user`, `mentioned`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome`) SELECT i.`id`, c.`id`, i.`platform_message_id`, i.`sender`, i.`sender_name`, i.`from_user`, c.`kind` = 'channel' OR i.`body` IN ('/stop', '/reset'), i.`body`, i.`received_at`, i.`turn_id`, i.`answered_at`, i.`outcome` FROM `inbound_messages` i JOIN `conversations` c ON c.`channel` = i.`channel` AND c.`agent` = i.`agent` AND c.`room` = i.`conversation` AND c.`thread_root` = '';--> statement-breakpoint
DROP TABLE `inbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_inbound_messages` RENAME TO `inbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP TABLE `access`;
