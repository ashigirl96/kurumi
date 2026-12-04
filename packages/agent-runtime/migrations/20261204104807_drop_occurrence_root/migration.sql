-- rebuild reviewed: inbound_messages.occurrence_id が occurrences の id を参照するが、外部キーを切って全行を id と値のまま写し、表の名前を戻すので参照は保たれる。root_outbound_id の列と一意の索引を外すだけで、索引は古い表と一緒に消えるので DROP INDEX は書かない。
-- 配達を待つ根は依頼の文で、配達しても続きの回を起こす仕組みはもう無いので、本流に出さずに終える。
UPDATE `outbound_messages` SET `state` = 'failed' WHERE `state` IN ('pending', 'sending') AND `id` IN (SELECT `root_outbound_id` FROM `occurrences` WHERE `root_outbound_id` IS NOT NULL);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_occurrences` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`scheduled_at` integer NOT NULL,
	`recorded_at` integer NOT NULL,
	`outcome` text NOT NULL,
	CONSTRAINT `fk_occurrences_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `occurrences_schedule_id_scheduled_at_unique` UNIQUE(`schedule_id`,`scheduled_at`),
	CONSTRAINT "occurrences_outcome_check" CHECK("outcome" in ('woke','late','overlap','access'))
);
--> statement-breakpoint
INSERT INTO `__new_occurrences`(`id`, `schedule_id`, `scheduled_at`, `recorded_at`, `outcome`) SELECT `id`, `schedule_id`, `scheduled_at`, `recorded_at`, `outcome` FROM `occurrences`;--> statement-breakpoint
DROP TABLE `occurrences`;--> statement-breakpoint
ALTER TABLE `__new_occurrences` RENAME TO `occurrences`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
