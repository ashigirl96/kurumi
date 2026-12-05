CREATE TABLE `access_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`agent` text NOT NULL,
	`room` text NOT NULL,
	`mention` text,
	`joined` text,
	`answer` text,
	`answered_by` text,
	`answered_at` integer,
	`dm_ts` text,
	`created_at` integer NOT NULL,
	CONSTRAINT "access_requests_answer_check" CHECK("answer" in ('user','everyone','denied'))
);
--> statement-breakpoint
CREATE TABLE `control_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`kind` text NOT NULL,
	`agent` text NOT NULL,
	`conversation_id` integer,
	`session_id` text,
	`requested_at` integer NOT NULL,
	`handled_at` integer,
	CONSTRAINT `fk_control_requests_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT "control_requests_kind_check" CHECK("kind" in ('stop','reset')),
	CONSTRAINT "control_requests_shape_check" CHECK("kind" = 'stop' or ("conversation_id" is not null and "session_id" is not null))
);
--> statement-breakpoint
CREATE TABLE `conversations` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`channel` text NOT NULL,
	`agent` text NOT NULL,
	`room` text NOT NULL,
	`thread_root` text NOT NULL,
	`parent_id` integer,
	`kind` text NOT NULL,
	`name` text,
	`style` text,
	`access` text,
	`joined` integer DEFAULT false NOT NULL,
	`created_by` text,
	`resets` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_conversations_parent_id_conversations_id_fk` FOREIGN KEY (`parent_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `conversations_channel_agent_room_thread_root_unique` UNIQUE(`channel`,`agent`,`room`,`thread_root`),
	CONSTRAINT "conversations_kind_check" CHECK("kind" in ('dm','channel')),
	CONSTRAINT "conversations_style_check" CHECK("style" in ('timeline','threads')),
	CONSTRAINT "conversations_access_check" CHECK("access" in ('user','everyone')),
	CONSTRAINT "conversations_created_by_check" CHECK("created_by" in ('user','agent','mention')),
	CONSTRAINT "conversations_shape_check" CHECK(("thread_root" = '' and "parent_id" is null and "style" is not null and "created_by" is null) or ("thread_root" <> '' and "parent_id" is not null and "style" is null and "access" is null and "created_by" is not null)),
	CONSTRAINT "conversations_dm_check" CHECK("kind" <> 'dm' or "thread_root" <> '' or "access" = 'user')
);
--> statement-breakpoint
CREATE TABLE `gateway_requests` (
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
CREATE TABLE `inbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`conversation_id` integer NOT NULL,
	`platform_message_id` text NOT NULL,
	`sender` text NOT NULL,
	`sender_name` text,
	`from_user` integer DEFAULT true NOT NULL,
	`mentioned` integer NOT NULL,
	`after_reset` integer DEFAULT 0 NOT NULL,
	`wakes` integer DEFAULT true NOT NULL,
	`body` text NOT NULL,
	`received_at` integer NOT NULL,
	`attachments` text,
	`turn_id` integer,
	`answered_at` integer,
	`outcome` text,
	`occurrence_id` integer,
	CONSTRAINT `fk_inbound_messages_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `fk_inbound_messages_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `fk_inbound_messages_occurrence_id_occurrences_id_fk` FOREIGN KEY (`occurrence_id`) REFERENCES `occurrences`(`id`),
	CONSTRAINT `inbound_messages_conversation_id_platform_message_id_unique` UNIQUE(`conversation_id`,`platform_message_id`),
	CONSTRAINT "inbound_messages_outcome_check" CHECK("outcome" in ('answered','skipped','interrupted','failed'))
);
--> statement-breakpoint
CREATE TABLE `memory_consolidations` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`agent` text NOT NULL,
	`backup` text NOT NULL,
	`outcome` text NOT NULL,
	`conflicts` text NOT NULL,
	`last_inbound_id` integer DEFAULT 0 NOT NULL,
	`last_outbound_id` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	CONSTRAINT "memory_consolidations_outcome_check" CHECK("outcome" in ('merged','conflicted','failed'))
);
--> statement-breakpoint
CREATE TABLE `occurrences` (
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
CREATE TABLE `outbound_messages` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`turn_id` integer,
	`kind` text NOT NULL,
	`body` text NOT NULL,
	`idempotency_key` text NOT NULL UNIQUE,
	`attachments` text,
	`schedule_id` integer,
	`delivered_files` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	CONSTRAINT `fk_outbound_messages_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT "outbound_messages_kind_check" CHECK("kind" in ('final','progress','notice','schedule','schedule-refresh')),
	CONSTRAINT "outbound_messages_state_check" CHECK("state" in ('pending','sending','delivered','failed'))
);
--> statement-breakpoint
CREATE TABLE `outbound_posts` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`outbound_id` integer NOT NULL,
	`conversation_id` integer NOT NULL,
	`platform_message_id` text NOT NULL,
	CONSTRAINT `fk_outbound_posts_outbound_id_outbound_messages_id_fk` FOREIGN KEY (`outbound_id`) REFERENCES `outbound_messages`(`id`),
	CONSTRAINT `fk_outbound_posts_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `outbound_posts_conversation_id_platform_message_id_unique` UNIQUE(`conversation_id`,`platform_message_id`)
);
--> statement-breakpoint
CREATE TABLE `schedule_cards` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`turn_id` integer,
	`outbound_id` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_schedule_cards_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `fk_schedule_cards_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`),
	CONSTRAINT `fk_schedule_cards_outbound_id_outbound_messages_id_fk` FOREIGN KEY (`outbound_id`) REFERENCES `outbound_messages`(`id`),
	CONSTRAINT `schedule_cards_turn_id_schedule_id_unique` UNIQUE(`turn_id`,`schedule_id`)
);
--> statement-breakpoint
CREATE TABLE `schedule_notices` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`schedule_id` integer NOT NULL,
	`kind` text NOT NULL,
	`event_at` integer NOT NULL,
	`dm_room` text,
	`dm_ts` text,
	`stopped_at` integer,
	CONSTRAINT `fk_schedule_notices_schedule_id_schedules_id_fk` FOREIGN KEY (`schedule_id`) REFERENCES `schedules`(`id`),
	CONSTRAINT `schedule_notices_schedule_id_kind_event_at_unique` UNIQUE(`schedule_id`,`kind`,`event_at`),
	CONSTRAINT "schedule_notices_kind_check" CHECK("kind" in ('registered','expired'))
);
--> statement-breakpoint
CREATE TABLE `schedules` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`agent` text NOT NULL,
	`conversation_id` integer NOT NULL,
	`registered_in` integer,
	`delivery` text DEFAULT 'here' NOT NULL,
	`request` text NOT NULL,
	`summary` text NOT NULL DEFAULT '',
	`rule` text NOT NULL,
	`registrant` text NOT NULL,
	`registrant_name` text,
	`registrant_is_user` integer NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`end_reason` text,
	`next_at` integer,
	`late_limit_ms` integer NOT NULL,
	`created_at` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`check` text,
	`check_state` text,
	CONSTRAINT `fk_schedules_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT `fk_schedules_registered_in_conversations_id_fk` FOREIGN KEY (`registered_in`) REFERENCES `conversations`(`id`),
	CONSTRAINT "schedules_delivery_check" CHECK("delivery" in ('here','new-post')),
	CONSTRAINT "schedules_state_check" CHECK("state" in ('active','paused','ended')),
	CONSTRAINT "schedules_end_reason_check" CHECK("end_reason" in ('done','removed','expired'))
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY,
	`conversation_id` integer NOT NULL,
	`claude_session_id` text,
	`after_reset` integer DEFAULT 0 NOT NULL,
	`fork` text,
	`status` text NOT NULL,
	CONSTRAINT `fk_sessions_conversation_id_conversations_id_fk` FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`),
	CONSTRAINT "sessions_status_check" CHECK("status" in ('active','ended'))
);
--> statement-breakpoint
CREATE TABLE `tool_calls` (
	`tool_use_id` text PRIMARY KEY,
	`turn_id` integer NOT NULL,
	`tool_name` text NOT NULL,
	`input_summary` text NOT NULL,
	`started_at` integer NOT NULL,
	CONSTRAINT `fk_tool_calls_turn_id_turns_id_fk` FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`)
);
--> statement-breakpoint
CREATE TABLE `turns` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`state` text NOT NULL,
	`started_at` integer,
	`ended_at` integer,
	`end_reason` text,
	`prompt_uuid` text,
	`last_assistant_uuid` text,
	`maintenance` text,
	`indicator_anchor` text,
	`closing_decision` text,
	CONSTRAINT "turns_state_check" CHECK("state" in ('queued','running','closing','completed','failed','interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `access_requests_waiting` ON `access_requests` (`channel`,`agent`,`room`) WHERE "access_requests"."answer" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_messages_occurrence` ON `inbound_messages` (`occurrence_id`);--> statement-breakpoint
CREATE INDEX `schedule_cards_schedule` ON `schedule_cards` (`schedule_id`);--> statement-breakpoint
CREATE INDEX `schedule_cards_outbound` ON `schedule_cards` (`outbound_id`);--> statement-breakpoint
CREATE INDEX `schedules_due` ON `schedules` (`state`,`next_at`);--> statement-breakpoint
CREATE INDEX `schedules_registrant` ON `schedules` (`agent`,`registrant`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_active_conversation` ON `sessions` (`conversation_id`) WHERE "sessions"."status" = 'active';--> statement-breakpoint
-- FTS5 の仮想テーブルは drizzle の schema に宣言できないので、手書きの SQL で作る。
CREATE VIRTUAL TABLE `search_index` USING fts5(body, source UNINDEXED, ref UNINDEXED, tokenize = 'trigram');--> statement-breakpoint
CREATE TRIGGER `search_index_inbound` AFTER INSERT ON `inbound_messages` BEGIN
	INSERT INTO `search_index`(body, source, ref) VALUES (new.body, 'inbound', new.id);
END;
