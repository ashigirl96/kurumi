CREATE TABLE `oauth_clients` (
	`name` text PRIMARY KEY,
	`client_id` text NOT NULL,
	`authorization_endpoint` text NOT NULL,
	`token_endpoint` text NOT NULL,
	`is_public` integer NOT NULL,
	`secret` blob,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_client` text;--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_scope` text;--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_authorization_endpoint` text;--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_token_endpoint` text;--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_expires_at` integer;--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_lease_id` text;--> statement-breakpoint
ALTER TABLE `connections` ADD `oauth_lease_until` integer;