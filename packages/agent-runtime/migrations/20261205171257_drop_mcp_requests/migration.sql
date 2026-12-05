-- rebuild reviewed: gateway_requests を参照する外部キーと索引は無い。MCP の記録は Route が無くなったので捨て、残りは id と値のまま写す。
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_gateway_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`turn_id` integer,
	`occurrence_id` integer,
	`agent` text NOT NULL,
	`route` text NOT NULL,
	`connection_id` text,
	`connection_name` text,
	`host` text,
	`port` integer,
	`method` text,
	`path` text,
	`query_names` text,
	`decision` text,
	`rule` text,
	`outcome` text,
	`refusal` text,
	`status` integer,
	`body_bytes` integer,
	`body_sha256` text,
	`label_connector` text,
	`label_action` text,
	`approval` text,
	`answered_by` text,
	`answered_at` integer,
	`send_started_at` integer,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	CONSTRAINT `fk_gateway_requests_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `fk_gateway_requests_occurrence_id_occurrences_id_fk` FOREIGN KEY (`occurrence_id`) REFERENCES `occurrences`(`id`),
	CONSTRAINT "gateway_requests_route_check" CHECK("route" in ('cli','connector','egress')),
	CONSTRAINT "gateway_requests_outcome_check" CHECK("outcome" in ('sent','refused','unknown')),
	CONSTRAINT "gateway_requests_approval_check" CHECK("approval" in ('approved','denied','unanswered')),
	CONSTRAINT "gateway_requests_owner_check" CHECK(("turn_id" is not null and "occurrence_id" is null) or ("turn_id" is null and "occurrence_id" is not null))
);
--> statement-breakpoint
DELETE FROM `gateway_requests` WHERE `route` = 'mcp';--> statement-breakpoint
INSERT INTO `__new_gateway_requests`(`id`, `turn_id`, `occurrence_id`, `agent`, `route`, `connection_id`, `connection_name`, `host`, `port`, `method`, `path`, `query_names`, `decision`, `rule`, `outcome`, `refusal`, `status`, `body_bytes`, `body_sha256`, `label_connector`, `label_action`, `approval`, `answered_by`, `answered_at`, `send_started_at`, `started_at`, `ended_at`) SELECT `id`, `turn_id`, `occurrence_id`, `agent`, `route`, `connection_id`, `connection_name`, `host`, `port`, `method`, `path`, `query_names`, `decision`, `rule`, `outcome`, `refusal`, `status`, `body_bytes`, `body_sha256`, `label_connector`, `label_action`, `approval`, `answered_by`, `answered_at`, `send_started_at`, `started_at`, `ended_at` FROM `gateway_requests`;--> statement-breakpoint
DROP TABLE `gateway_requests`;--> statement-breakpoint
ALTER TABLE `__new_gateway_requests` RENAME TO `gateway_requests`;--> statement-breakpoint
PRAGMA foreign_keys=ON;