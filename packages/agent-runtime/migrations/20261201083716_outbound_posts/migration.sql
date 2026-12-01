CREATE TABLE `outbound_posts` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`outbound_id` integer NOT NULL,
	`conversation_id` integer NOT NULL,
	`platform_message_id` text NOT NULL,
	CONSTRAINT `fk_outbound_posts_outbound_id_outbound_messages_id_fk` FOREIGN KEY (`outbound_id`) REFERENCES `outbound_messages`(`id`),
	CONSTRAINT `fk_outbound_posts_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `outbound_posts_conversation_id_platform_message_id_unique` UNIQUE(`conversation_id`,`platform_message_id`)
);
