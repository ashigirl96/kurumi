CREATE TABLE `occurrences` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`scheduled_at` integer NOT NULL,
	`recorded_at` integer NOT NULL,
	`outcome` text NOT NULL,
	CONSTRAINT `fk_occurrences_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `occurrences_schedule_id_scheduled_at_unique` UNIQUE(`schedule_id`,`scheduled_at`),
	CONSTRAINT "occurrences_outcome_check" CHECK("outcome" in ('woke','late','overlap','access','expired'))
);
--> statement-breakpoint
CREATE TABLE `schedules` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`agent` text NOT NULL,
	`conversation_id` integer NOT NULL,
	`registered_in` integer,
	`delivery` text DEFAULT 'here' NOT NULL,
	`request` text NOT NULL,
	`rule` text NOT NULL,
	`registrant` text NOT NULL,
	`registrant_name` text,
	`registrant_is_user` integer NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`end_reason` text,
	`next_at` integer,
	`late_limit_ms` integer NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_schedules_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `fk_schedules_registered_in_conversations_id_fk` FOREIGN KEY (`registered_in`) REFERENCES `conversations`(`id`),
	CONSTRAINT "schedules_delivery_check" CHECK("delivery" in ('here','new-post')),
	CONSTRAINT "schedules_state_check" CHECK("state" in ('active','paused','ended')),
	CONSTRAINT "schedules_end_reason_check" CHECK("end_reason" in ('done','removed','expired'))
);
--> statement-breakpoint
ALTER TABLE `inbound_messages` ADD `occurrence_id` integer REFERENCES occurrences(id);--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_messages_occurrence` ON `inbound_messages` (`occurrence_id`);--> statement-breakpoint
CREATE INDEX `schedules_due` ON `schedules` (`state`,`next_at`);--> statement-breakpoint
CREATE INDEX `schedules_registrant` ON `schedules` (`agent`,`registrant`,`state`);