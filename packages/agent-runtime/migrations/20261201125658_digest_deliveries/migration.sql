CREATE TABLE `digest_deliveries` (
	`session_id` text NOT NULL,
	`conversation_id` integer NOT NULL,
	`version` integer NOT NULL,
	CONSTRAINT `digest_deliveries_pk` PRIMARY KEY(`session_id`, `conversation_id`),
	CONSTRAINT `fk_digest_deliveries_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`)
);
