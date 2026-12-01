-- rebuild reviewed: outbound_messages と sessions の行は列を足して全部写し、outbound_messages の created_at はそのターンの終わり（無ければ始まり）、ターンの無い行は同じ Session の直前の行のターンの時刻にし、sessions の lost は active に移す。外部キーは PRAGMA で一時的に切り、sessions_active_conversation は作り直す。
ALTER TABLE `conversations` ADD `resets` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `inbound_messages` ADD `after_reset` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`idempotency_key` text NOT NULL UNIQUE,
	`state` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT "outbound_messages_kind_check" CHECK("kind" in ('final','progress','notice')),
	CONSTRAINT "outbound_messages_state_check" CHECK("state" in ('pending','sending','delivered','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_outbound_messages`(`id`, `session_id`, `turn_id`, `kind`, `body`, `idempotency_key`, `state`, `created_at`) SELECT `o`.`id`, `o`.`session_id`, `o`.`turn_id`, `o`.`kind`, `o`.`body`, `o`.`idempotency_key`, `o`.`state`, coalesce((SELECT coalesce(`t`.`ended_at`, `t`.`started_at`) FROM `turns` `t` WHERE `t`.`id` = `o`.`turn_id`), (SELECT coalesce(`t`.`ended_at`, `t`.`started_at`) FROM `outbound_messages` `p` JOIN `turns` `t` ON `t`.`id` = `p`.`turn_id` WHERE `p`.`session_id` = `o`.`session_id` AND `p`.`id` < `o`.`id` ORDER BY `p`.`id` DESC LIMIT 1), cast(unixepoch('subsec') * 1000 as integer)) FROM `outbound_messages` `o`;--> statement-breakpoint
DROP TABLE `outbound_messages`;--> statement-breakpoint
ALTER TABLE `__new_outbound_messages` RENAME TO `outbound_messages`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_sessions` (
	`id` text PRIMARY KEY,
	`conversation_id` integer NOT NULL,
	`claude_session_id` text,
	`after_reset` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT `fk_sessions_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT "sessions_status_check" CHECK("status" in ('active','ended'))
);
--> statement-breakpoint
INSERT INTO `__new_sessions`(`id`, `conversation_id`, `claude_session_id`, `status`) SELECT `id`, `conversation_id`, `claude_session_id`, CASE WHEN `status` = 'lost' THEN 'active' ELSE `status` END FROM `sessions`;--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
ALTER TABLE `__new_sessions` RENAME TO `sessions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_conversation` ON `sessions` (`conversation_id`) WHERE "sessions"."status" = 'active';