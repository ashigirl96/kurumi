-- rebuild reviewed: outbound_posts と occurrences.root_outbound_id が outbound_messages の id を参照するが、外部キーを切って全行を id と値のまま写し、表の名前を戻すので参照は保たれる。kind の CHECK に schedule を足し、schedule_id は既存の行では null になる。
ALTER TABLE `schedules` ADD `preview` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`idempotency_key` text NOT NULL UNIQUE,
	`schedule_id` integer,
	`state` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_outbound_messages_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT "outbound_messages_kind_check" CHECK("kind" in ('final','progress','notice','schedule')),
	CONSTRAINT "outbound_messages_state_check" CHECK("state" in ('pending','sending','delivered','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_outbound_messages`(`id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `state`, `created_at`) SELECT `id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `state`, `created_at` FROM `outbound_messages`;--> statement-breakpoint
DROP TABLE `outbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_outbound_messages` RENAME TO `outbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;