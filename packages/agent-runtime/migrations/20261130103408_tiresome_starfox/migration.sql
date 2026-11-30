-- rebuild reviewed: inbound_messages を参照する外部キーは無い。移行前の Instance の Agent は 1 つで、Session の agent 列はその名前なので、受信の Agent を同じ会話の Session から埋め、Session の無い会話（/stop と /new の行）は Instance のどれかの Session か、既定の Agent の kurumi で埋める。
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_inbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`conversation` text NOT NULL,
	`agent` text NOT NULL,
	`platform_message_id` text NOT NULL,
	`sender` text NOT NULL,
	`body` text NOT NULL,
	`received_at` integer NOT NULL,
	`turn_id` integer,
	`answered_at` integer,
	`outcome` text,
	CONSTRAINT `fk_inbound_messages_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `inbound_messages_channel_agent_platform_message_id_unique` UNIQUE(`channel`,`agent`,`platform_message_id`),
	CONSTRAINT "inbound_messages_outcome_check" CHECK("outcome" in ('answered','interrupted','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_inbound_messages`(`id`, `channel`, `conversation`, `agent`, `platform_message_id`, `sender`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome`) SELECT `id`, `channel`, `conversation`, coalesce(
	(SELECT `agent` FROM `sessions` s WHERE s.`channel` = i.`channel` AND s.`conversation` = i.`conversation` LIMIT 1),
	(SELECT `agent` FROM `sessions` LIMIT 1),
	'kurumi'
), `platform_message_id`, `sender`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome` FROM `inbound_messages` i;--> statement-breakpoint
DROP TABLE `inbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_inbound_messages` RENAME TO `inbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX `sessions_active_channel_conversation`;--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_channel_conversation_agent` ON `sessions` (`channel`,`conversation`,`agent`) WHERE "sessions"."status" = 'active';