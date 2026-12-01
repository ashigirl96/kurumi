-- rebuild reviewed: inbound_messages を参照する外部キーは無く、行は id と値のまま写す。変わるのは outcome の CHECK に skipped が加わることだけである。
PRAGMA foreign_keys=OFF;--> statement-breakpoint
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
	CONSTRAINT "inbound_messages_outcome_check" CHECK("outcome" in ('answered','skipped','interrupted','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_inbound_messages`(`id`, `conversation_id`, `platform_message_id`, `sender`, `sender_name`, `from_user`, `mentioned`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome`) SELECT `id`, `conversation_id`, `platform_message_id`, `sender`, `sender_name`, `from_user`, `mentioned`, `body`, `received_at`, `turn_id`, `answered_at`, `outcome` FROM `inbound_messages`;--> statement-breakpoint
DROP TABLE `inbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_inbound_messages` RENAME TO `inbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;