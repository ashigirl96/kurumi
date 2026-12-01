CREATE TABLE `control_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`kind` text NOT NULL,
	`agent` text NOT NULL,
	`conversation_id` integer,
	`session_id` text,
	`requested_at` integer NOT NULL,
	`handled_at` integer,
	CONSTRAINT `fk_control_requests_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT "control_requests_kind_check" CHECK("kind" in ('stop','reset')),
	CONSTRAINT "control_requests_shape_check" CHECK("kind" = 'stop' or ("conversation_id" is not null and "session_id" is not null))
);
