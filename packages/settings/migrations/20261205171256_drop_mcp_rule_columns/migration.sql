DELETE FROM `rules` WHERE `rpc_method` IS NOT NULL OR `tool` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `rules` DROP COLUMN `rpc_method`;--> statement-breakpoint
ALTER TABLE `rules` DROP COLUMN `tool`;