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
	`oauth_client` text,
	`oauth_scope` text,
	`oauth_authorization_endpoint` text,
	`oauth_token_endpoint` text,
	`oauth_expires_at` integer,
	`oauth_lease_id` text,
	`oauth_lease_until` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "connections_state_check" CHECK("state" in ('usable','reconnect','stopped'))
);
--> statement-breakpoint
CREATE TABLE `oauth_clients` (
	`name` text PRIMARY KEY,
	`client_id` text NOT NULL,
	`authorization_endpoint` text NOT NULL,
	`token_endpoint` text NOT NULL,
	`is_public` integer NOT NULL,
	`authorize_params` text DEFAULT '' NOT NULL,
	`secret` blob,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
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
--> statement-breakpoint
CREATE TABLE `store_meta` (
	`id` integer PRIMARY KEY,
	`key_check` blob NOT NULL,
	CONSTRAINT "store_meta_single_row" CHECK("id" = 1)
);
