CREATE TABLE `connections` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL UNIQUE,
	`service` text NOT NULL,
	`account` text,
	`model` integer DEFAULT false NOT NULL,
	`state` text DEFAULT 'usable' NOT NULL,
	`destinations` text NOT NULL,
	`routes` text NOT NULL,
	`verify` text,
	`credential` blob,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "connections_state_check" CHECK("state" in ('usable','reconnect','stopped'))
);
--> statement-breakpoint
CREATE TABLE `store_meta` (
	`id` integer PRIMARY KEY,
	`key_check` blob NOT NULL,
	CONSTRAINT "store_meta_single_row" CHECK("id" = 1)
);
