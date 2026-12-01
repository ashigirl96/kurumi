CREATE TABLE `memory_consolidations` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`agent` text NOT NULL,
	`backup` text NOT NULL,
	`outcome` text NOT NULL,
	`conflicts` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	CONSTRAINT "memory_consolidations_outcome_check" CHECK("outcome" in ('merged','conflicted','failed'))
);
