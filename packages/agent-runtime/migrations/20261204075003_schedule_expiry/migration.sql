CREATE TABLE `schedule_notices` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`kind` text NOT NULL,
	`event_at` integer NOT NULL,
	`dm_room` text,
	`dm_ts` text,
	`stopped_at` integer,
	CONSTRAINT `fk_schedule_notices_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `schedule_notices_schedule_id_kind_event_at_unique` UNIQUE(`schedule_id`,`kind`,`event_at`),
	CONSTRAINT "schedule_notices_kind_check" CHECK("kind" in ('registered','expired'))
);
--> statement-breakpoint
ALTER TABLE `schedules` ADD `expires_at` integer;