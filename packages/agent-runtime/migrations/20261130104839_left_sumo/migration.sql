-- rebuild reviewed: outbound_messages を参照する外部キーは無い。state の CHECK に failed を足すだけで、すべての行を id と値のまま写す。
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`idempotency_key` text NOT NULL UNIQUE,
	`state` text NOT NULL,
	CONSTRAINT "outbound_messages_kind_check" CHECK("kind" in ('final','progress','notice')),
	CONSTRAINT "outbound_messages_state_check" CHECK("state" in ('pending','sending','delivered','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_outbound_messages`(`id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `state`) SELECT `id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `state` FROM `outbound_messages`;--> statement-breakpoint
DROP TABLE `outbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_outbound_messages` RENAME TO `outbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;