-- rebuild reviewed: sessions に参照する外部キーは無い。開発中の行は home_dir を埋められないので、作り直す前に捨てる。
DELETE FROM `sessions`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_sessions` (
	`id` text PRIMARY KEY,
	`channel` text NOT NULL,
	`conversation` text NOT NULL,
	`agent` text NOT NULL,
	`claude_session_id` text,
	`config_dir` text NOT NULL,
	`workspace_dir` text NOT NULL,
	`home_dir` text NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT "sessions_status_check" CHECK("status" in ('active','lost','ended'))
);
--> statement-breakpoint
INSERT INTO `__new_sessions`(`id`, `channel`, `conversation`, `agent`, `claude_session_id`, `config_dir`, `workspace_dir`, `status`) SELECT `id`, `channel`, `conversation`, `agent`, `claude_session_id`, `config_dir`, `workspace_dir`, `status` FROM `sessions`;--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
ALTER TABLE `__new_sessions` RENAME TO `sessions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_channel_conversation` ON `sessions` (`channel`,`conversation`) WHERE "sessions"."status" = 'active';