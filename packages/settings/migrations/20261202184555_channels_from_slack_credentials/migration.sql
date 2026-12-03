-- rebuild reviewed: agent_credentials を参照する外部キーは無く、slack の行は channels に同じ id のまま写してから表ごと消す。model と github の行は、前の migration が assignments に写し済みである。
CREATE TABLE `channels` (
	`agent` text PRIMARY KEY,
	`connection_id` text NOT NULL UNIQUE,
	CONSTRAINT `fk_channels_agent_agents_name_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`name`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `channels` (`agent`, `connection_id`) SELECT `agent`, `credential_id` FROM `agent_credentials` WHERE `purpose` = 'slack';--> statement-breakpoint
DROP INDEX `agent_credentials_slack_app`;--> statement-breakpoint
DROP TABLE `agent_credentials`;
