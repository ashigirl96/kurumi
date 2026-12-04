-- rebuild reviewed: gateway_requests の INSERT ... SELECT は、旧い表の全部の列（29 列）を名前で写し、足した occurrence_id は null のまま。旧い行は turn_id が NOT NULL だったので、足した owner の CHECK（turn_id と occurrence_id のちょうど一方）に全行が当たる。occurrences の INSERT ... SELECT は、旧い 5 列を名前で写し、足した check_* は null のまま。旧い outcome 4 値は新しい CHECK の部分集合。inbound_messages.occurrence_id と新しい gateway_requests.occurrence_id は、外部キーを切って id のまま写し表の名前を戻すので保たれる。作り直す 2 つの表に、表の外の索引は無い。
ALTER TABLE `schedules` ADD `check` text;--> statement-breakpoint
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
	`rpc_method` text,
	`tool` text,
	`tool_changed` integer,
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
	CONSTRAINT "gateway_requests_route_check" CHECK("route" in ('cli','connector','mcp','egress')),
	CONSTRAINT "gateway_requests_outcome_check" CHECK("outcome" in ('sent','refused','unknown')),
	CONSTRAINT "gateway_requests_approval_check" CHECK("approval" in ('approved','denied','unanswered')),
	CONSTRAINT "gateway_requests_owner_check" CHECK(("turn_id" is not null and "occurrence_id" is null) or ("turn_id" is null and "occurrence_id" is not null))
);
--> statement-breakpoint
INSERT INTO `__new_gateway_requests`(`id`, `turn_id`, `agent`, `route`, `connection_id`, `connection_name`, `host`, `port`, `method`, `path`, `query_names`, `decision`, `rule`, `outcome`, `refusal`, `status`, `body_bytes`, `body_sha256`, `rpc_method`, `tool`, `tool_changed`, `label_connector`, `label_action`, `approval`, `answered_by`, `answered_at`, `send_started_at`, `started_at`, `ended_at`) SELECT `id`, `turn_id`, `agent`, `route`, `connection_id`, `connection_name`, `host`, `port`, `method`, `path`, `query_names`, `decision`, `rule`, `outcome`, `refusal`, `status`, `body_bytes`, `body_sha256`, `rpc_method`, `tool`, `tool_changed`, `label_connector`, `label_action`, `approval`, `answered_by`, `answered_at`, `send_started_at`, `started_at`, `ended_at` FROM `gateway_requests`;--> statement-breakpoint
DROP TABLE `gateway_requests`;--> statement-breakpoint
ALTER TABLE `__new_gateway_requests` RENAME TO `gateway_requests`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_occurrences` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`scheduled_at` integer NOT NULL,
	`recorded_at` integer NOT NULL,
	`outcome` text NOT NULL,
	`check_started_at` integer,
	`check_result` text,
	`check_note` text,
	`check_failure` text,
	CONSTRAINT `fk_occurrences_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `occurrences_schedule_id_scheduled_at_unique` UNIQUE(`schedule_id`,`scheduled_at`),
	CONSTRAINT "occurrences_outcome_check" CHECK("outcome" in ('woke','late','overlap','access','checking','quiet','check-failed','stopped')),
	CONSTRAINT "occurrences_check_result_check" CHECK("check_result" in ('wake','quiet','failed'))
);
--> statement-breakpoint
INSERT INTO `__new_occurrences`(`id`, `schedule_id`, `scheduled_at`, `recorded_at`, `outcome`) SELECT `id`, `schedule_id`, `scheduled_at`, `recorded_at`, `outcome` FROM `occurrences`;--> statement-breakpoint
DROP TABLE `occurrences`;--> statement-breakpoint
ALTER TABLE `__new_occurrences` RENAME TO `occurrences`;--> statement-breakpoint
PRAGMA foreign_keys=ON;