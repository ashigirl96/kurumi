CREATE TABLE `digests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`conversation_id` integer NOT NULL,
	`version` integer NOT NULL,
	`headline` text NOT NULL,
	`body` text NOT NULL,
	`after_reset` integer NOT NULL,
	`turn_id` integer NOT NULL UNIQUE,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_digests_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `fk_digests_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `digests_conversation_id_version_unique` UNIQUE(`conversation_id`,`version`)
);
--> statement-breakpoint
ALTER TABLE `conversations` ADD `compacted_at` integer;--> statement-breakpoint
ALTER TABLE `turns` ADD `maintenance` text;