ALTER TABLE `agents` ADD `schedule_limit` integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE `agents` ADD `schedule_days` integer DEFAULT 30 NOT NULL;