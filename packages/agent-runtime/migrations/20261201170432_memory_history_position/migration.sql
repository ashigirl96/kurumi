ALTER TABLE `memory_consolidations` ADD `last_inbound_id` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `memory_consolidations` ADD `last_outbound_id` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- 更新の前の統合は Digest を時刻で読んでいたので、その統合を始めた時刻までの History を読んだものとして扱う。
UPDATE `memory_consolidations` SET
  `last_inbound_id` = (SELECT coalesce(max(`id`), 0) FROM `inbound_messages` WHERE `received_at` <= `memory_consolidations`.`started_at`),
  `last_outbound_id` = (SELECT coalesce(max(`id`), 0) FROM `outbound_messages` WHERE `created_at` <= `memory_consolidations`.`started_at`);
