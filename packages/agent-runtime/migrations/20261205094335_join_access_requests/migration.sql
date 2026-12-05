-- rebuild reviewed: access_requests を参照する外部キーは無く、既存の列は全部写し、足した joined は null のまま（今ある行はどれもメンションの依頼）。待ちの一意の索引は作り直す
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_access_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`agent` text NOT NULL,
	`room` text NOT NULL,
	`mention` text,
	`joined` text,
	`answer` text,
	`answered_by` text,
	`answered_at` integer,
	`dm_ts` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "access_requests_answer_check" CHECK("answer" in ('user','everyone','denied'))
);
--> statement-breakpoint
INSERT INTO `__new_access_requests`(`id`, `channel`, `agent`, `room`, `mention`, `answer`, `answered_by`, `answered_at`, `dm_ts`, `created_at`) SELECT `id`, `channel`, `agent`, `room`, `mention`, `answer`, `answered_by`, `answered_at`, `dm_ts`, `created_at` FROM `access_requests`;--> statement-breakpoint
DROP TABLE `access_requests`;--> statement-breakpoint
ALTER TABLE `__new_access_requests` RENAME TO `access_requests`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `access_requests_waiting` ON `access_requests` (`channel`,`agent`,`room`) WHERE "access_requests"."answer" is null;