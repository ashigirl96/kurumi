CREATE TABLE `agent_credentials` (
	`agent` text NOT NULL,
	`purpose` text NOT NULL,
	`credential_id` text NOT NULL,
	CONSTRAINT `agent_credentials_pk` PRIMARY KEY(`agent`, `purpose`),
	CONSTRAINT `fk_agent_credentials_agent_agents_name_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`name`) ON DELETE CASCADE,
	CONSTRAINT "agent_credentials_purpose_check" CHECK("purpose" in ('model','github'))
);
--> statement-breakpoint
CREATE TABLE `agents` (
	`name` text PRIMARY KEY,
	`model` text,
	`git_name` text,
	`git_email` text
);
--> statement-breakpoint
CREATE TABLE `slack_connection` (
	`id` integer PRIMARY KEY,
	`credential_id` text NOT NULL,
	`user_id` text NOT NULL,
	CONSTRAINT "slack_connection_single_row" CHECK("id" = 1)
);
