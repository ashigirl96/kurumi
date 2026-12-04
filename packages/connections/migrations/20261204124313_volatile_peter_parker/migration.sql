CREATE TABLE `slack_apps` (
	`app_id` text PRIMARY KEY,
	`agent` text NOT NULL UNIQUE,
	`team_id` text NOT NULL,
	`connection_name` text NOT NULL UNIQUE,
	`connection_id` text NOT NULL UNIQUE,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `slack_config` (
	`id` integer PRIMARY KEY,
	`team_id` text NOT NULL,
	`sealed` blob NOT NULL,
	`expires_at` integer,
	`lease_id` text,
	`lease_until` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "slack_config_single_row" CHECK("id" = 1)
);
