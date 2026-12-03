CREATE TABLE `access_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`agent` text NOT NULL,
	`room` text NOT NULL,
	`mention` text NOT NULL,
	`answer` text,
	`answered_by` text,
	`answered_at` integer,
	`dm_ts` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "access_requests_answer_check" CHECK("answer" in ('user','everyone','denied'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `access_requests_waiting` ON `access_requests` (`channel`,`agent`,`room`) WHERE "access_requests"."answer" is null;