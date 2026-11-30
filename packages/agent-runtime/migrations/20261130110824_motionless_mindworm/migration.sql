-- rebuild reviewed: inbound_messages を参照する外部キーは無い。送り手と会話の 4 列を足すだけで、すべての行を id と値のまま写す。from_user は既定の true になり、この前の受信は利用者のものだけだったので正しい。
CREATE TABLE `access` (
	`channel` text NOT NULL,
	`conversation` text NOT NULL,
	`agent` text NOT NULL,
	`level` text NOT NULL,
	CONSTRAINT `access_pk` PRIMARY KEY(`channel`, `conversation`, `agent`),
	CONSTRAINT "access_level_check" CHECK("level" in ('user','everyone'))
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_inbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`conversation` text NOT NULL,
	`agent` text NOT NULL,
	`platform_message_id` text NOT NULL,
	`sender` text NOT NULL,
	`sender_name` text,
	`from_user` integer DEFAULT true NOT NULL,
	`conversation_kind` text,
	`conversation_name` text,
	`body` text NOT NULL,
	`received_at` integer NOT NULL,
	`turn_id` integer,
	`answered_at` integer,
	`outcome` text,
	CONSTRAINT `fk_inbound_messages_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `inbound_messages_channel_agent_platform_message_id_unique` UNIQUE(`channel`,`agent`,`platform_message_id`),
	CONSTRAINT "inbound_messages_outcome_check" CHECK("outcome" in ('answered','interrupted','failed')),
	CONSTRAINT "inbound_messages_conversation_kind_check" CHECK("conversation_kind" in ('dm','channel'))
);
--> statement-breakpoint
INSERT INTO `__new_inbound_messages`(`id`, `channel`, `conversation`, `agent`, `platform_message_id`, `sender`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome`) SELECT `id`, `channel`, `conversation`, `agent`, `platform_message_id`, `sender`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome` FROM `inbound_messages`;--> statement-breakpoint
DROP TABLE `inbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_inbound_messages` RENAME TO `inbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
-- 利用許可の前は、Session を持つ会話は利用者の受信で動いていたので「利用者のみ」を入れる。Slack の DM（D で始まる id）は表に載せない。
INSERT INTO `access` (`channel`, `conversation`, `agent`, `level`) SELECT DISTINCT `channel`, `conversation`, `agent`, 'user' FROM `sessions` WHERE NOT (`channel` = 'slack' AND `conversation` LIKE 'D%');