-- rebuild reviewed: inbound_messages.occurrence_id が occurrences の id を参照するが、外部キーを切って全行を id と値のまま写し、表の名前を戻すので参照は保たれる。outcome の CHECK から、どこも書かない expired を外すだけで、既存の行に expired は無い。root_outbound_id の一意の索引は作り直す。
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_occurrences` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`scheduled_at` integer NOT NULL,
	`recorded_at` integer NOT NULL,
	`outcome` text NOT NULL,
	`root_outbound_id` integer,
	CONSTRAINT `fk_occurrences_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `fk_occurrences_root_outbound_id_outbound_messages_id_fk` FOREIGN KEY (`root_outbound_id`) REFERENCES `outbound_messages`(`id`),
	CONSTRAINT `occurrences_schedule_id_scheduled_at_unique` UNIQUE(`schedule_id`,`scheduled_at`),
	CONSTRAINT "occurrences_outcome_check" CHECK("outcome" in ('woke','late','overlap','access'))
);
--> statement-breakpoint
INSERT INTO `__new_occurrences`(`id`, `schedule_id`, `scheduled_at`, `recorded_at`, `outcome`, `root_outbound_id`) SELECT `id`, `schedule_id`, `scheduled_at`, `recorded_at`, `outcome`, `root_outbound_id` FROM `occurrences`;--> statement-breakpoint
DROP TABLE `occurrences`;--> statement-breakpoint
ALTER TABLE `__new_occurrences` RENAME TO `occurrences`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `occurrences_root_outbound` ON `occurrences` (`root_outbound_id`);