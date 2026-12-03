-- rebuild reviewed: agent_credentials を参照する外部キーは無く、行は値のまま写す。移行前の Instance は Agent を 1 つ（既定の kurumi）しか動かせなかったので、Slack の接続の app はその Agent の slack の割り当てにする。kurumi が無ければ名前の順で最初の Agent にする。
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_credentials` (
	`agent` text NOT NULL,
	`purpose` text NOT NULL,
	`credential_id` text NOT NULL,
	CONSTRAINT `agent_credentials_pk` PRIMARY KEY(`agent`, `purpose`),
	CONSTRAINT `fk_agent_credentials_agent_agents_name_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`name`) ON DELETE CASCADE,
	CONSTRAINT "agent_credentials_purpose_check" CHECK("purpose" in ('model','github','slack'))
);
--> statement-breakpoint
INSERT INTO `__new_agent_credentials`(`agent`, `purpose`, `credential_id`) SELECT `agent`, `purpose`, `credential_id` FROM `agent_credentials`;--> statement-breakpoint
INSERT INTO `__new_agent_credentials`(`agent`, `purpose`, `credential_id`) SELECT (SELECT `name` FROM `agents` ORDER BY `name` <> 'kurumi', `name` LIMIT 1), 'slack', `credential_id` FROM `slack_connection` WHERE EXISTS (SELECT 1 FROM `agents`);--> statement-breakpoint
DROP TABLE `agent_credentials`;--> statement-breakpoint
ALTER TABLE `__new_agent_credentials` RENAME TO `agent_credentials`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_credentials_slack_app` ON `agent_credentials` (`credential_id`) WHERE "agent_credentials"."purpose" = 'slack';--> statement-breakpoint
ALTER TABLE `slack_connection` DROP COLUMN `credential_id`;