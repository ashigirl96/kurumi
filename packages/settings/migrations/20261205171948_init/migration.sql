CREATE TABLE `agents` (
	`name` text PRIMARY KEY,
	`model` text,
	`git_name` text,
	`git_email` text,
	`egress` text DEFAULT 'restricted' NOT NULL,
	`schedule_limit` integer DEFAULT 3 NOT NULL,
	`schedule_days` integer DEFAULT 30 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `assignments` (
	`agent` text NOT NULL,
	`connection_id` text NOT NULL,
	`default_decision` text NOT NULL,
	CONSTRAINT `assignments_pk` PRIMARY KEY(`agent`, `connection_id`),
	CONSTRAINT `fk_assignments_agent_agents_name_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`name`) ON DELETE CASCADE,
	CONSTRAINT "assignments_default_decision_check" CHECK("default_decision" in ('allow','ask','deny'))
);
--> statement-breakpoint
CREATE TABLE `channels` (
	`agent` text PRIMARY KEY,
	`connection_id` text NOT NULL UNIQUE,
	CONSTRAINT `fk_channels_agent_agents_name_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`name`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `cli_routes` (
	`agent` text NOT NULL,
	`host` text NOT NULL,
	`port` integer NOT NULL,
	`connection_id` text NOT NULL,
	CONSTRAINT `cli_routes_pk` PRIMARY KEY(`agent`, `host`, `port`),
	CONSTRAINT `fk_cli_routes_agent_connection_id_assignments_agent_connection_id_fk` FOREIGN KEY (`agent`,`connection_id`) REFERENCES `assignments`(`agent`,`connection_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `egress_hosts` (
	`agent` text NOT NULL,
	`host` text NOT NULL,
	CONSTRAINT `egress_hosts_pk` PRIMARY KEY(`agent`, `host`),
	CONSTRAINT `fk_egress_hosts_agent_agents_name_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`name`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `home_settings` (
	`id` integer PRIMARY KEY,
	`occurrence_slots` integer DEFAULT 2 NOT NULL,
	CONSTRAINT "home_settings_single_row" CHECK("id" = 1),
	CONSTRAINT "home_settings_slots_positive" CHECK("occurrence_slots" >= 1)
);
--> statement-breakpoint
CREATE TABLE `rules` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`agent` text NOT NULL,
	`connection_id` text NOT NULL,
	`host` text,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`decision` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_rules_agent_connection_id_assignments_agent_connection_id_fk` FOREIGN KEY (`agent`,`connection_id`) REFERENCES `assignments`(`agent`,`connection_id`) ON DELETE CASCADE,
	CONSTRAINT "rules_decision_check" CHECK("decision" in ('allow','ask','deny'))
);
--> statement-breakpoint
CREATE TABLE `slack_connection` (
	`id` integer PRIMARY KEY,
	`user_id` text NOT NULL,
	CONSTRAINT "slack_connection_single_row" CHECK("id" = 1)
);
