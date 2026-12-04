-- rebuild reviewed: outbound_messages の INSERT ... SELECT は旧い表の全部の列（10 列、attachments を含む）を名前で写し、kind の CHECK は旧い 4 値を含む。outbound_posts・occurrences・schedule_cards が outbound_messages の id を参照するが、外部キーを切って全行を id のまま写し、表の名前を戻すので保たれる。schedule_cards は作り直しの後に backfill で入れる。表の外の索引は無い。schedules.summary は NOT NULL の列を既存の行に足せるよう DEFAULT '' で足し、すぐ依頼の最初の行で埋める。
CREATE TABLE `schedule_cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`turn_id` integer,
	`outbound_id` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_schedule_cards_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `fk_schedule_cards_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `fk_schedule_cards_outbound_id_outbound_messages_id_fk` FOREIGN KEY (`outbound_id`) REFERENCES `outbound_messages`(`id`),
	CONSTRAINT `schedule_cards_turn_id_schedule_id_unique` UNIQUE(`turn_id`,`schedule_id`)
);
--> statement-breakpoint
ALTER TABLE `schedules` ADD `summary` text NOT NULL DEFAULT '';--> statement-breakpoint
UPDATE `schedules` SET `summary` = (SELECT CASE WHEN length(`line`) > 40 THEN substr(`line`, 1, 40) || '…' ELSE `line` END FROM (SELECT CASE WHEN instr(`text`, char(10)) > 0 THEN substr(`text`, 1, instr(`text`, char(10)) - 1) ELSE `text` END AS `line` FROM (SELECT trim(`schedules`.`request`, ' ' || char(9, 10, 13)) AS `text`)));--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`idempotency_key` text NOT NULL UNIQUE,
	`attachments` text,
	`schedule_id` integer,
	`state` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_outbound_messages_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT "outbound_messages_kind_check" CHECK("kind" in ('final','progress','notice','schedule','schedule-refresh')),
	CONSTRAINT "outbound_messages_state_check" CHECK("state" in ('pending','sending','delivered','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_outbound_messages`(`id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `attachments`, `schedule_id`, `state`, `created_at`) SELECT `id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `attachments`, `schedule_id`, `state`, `created_at` FROM `outbound_messages`;--> statement-breakpoint
DROP TABLE `outbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_outbound_messages` RENAME TO `outbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `schedule_cards_schedule` ON `schedule_cards` (`schedule_id`);--> statement-breakpoint
CREATE INDEX `schedule_cards_outbound` ON `schedule_cards` (`outbound_id`);--> statement-breakpoint
ALTER TABLE `schedules` DROP COLUMN `preview`;--> statement-breakpoint
INSERT INTO `schedule_cards` (`schedule_id`, `turn_id`, `outbound_id`) SELECT `m`.`schedule_id`, NULL, coalesce((SELECT min(`posted`.`id`) FROM `outbound_messages` `posted` WHERE `posted`.`kind` = 'schedule' AND `posted`.`schedule_id` = `m`.`schedule_id` AND EXISTS (SELECT 1 FROM `outbound_posts` `p` WHERE `p`.`outbound_id` = `posted`.`id`)), (SELECT min(`waiting`.`id`) FROM `outbound_messages` `waiting` WHERE `waiting`.`kind` = 'schedule' AND `waiting`.`schedule_id` = `m`.`schedule_id` AND `waiting`.`state` = 'pending'), min(`m`.`id`)) FROM `outbound_messages` `m` WHERE `m`.`kind` = 'schedule' AND `m`.`schedule_id` IS NOT NULL GROUP BY `m`.`schedule_id`;--> statement-breakpoint
UPDATE `outbound_messages` SET `kind` = 'schedule-refresh' WHERE `kind` = 'schedule' AND `id` NOT IN (SELECT `outbound_id` FROM `schedule_cards` WHERE `outbound_id` IS NOT NULL);
