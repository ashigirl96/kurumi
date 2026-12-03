-- rebuild reviewed: 参照元は inbound_messages・outbound_posts・sessions・control_requests と自己参照の parent_id で、foreign_keys=OFF の間に作り直して名前を戻すので切れず、全列を写し、conversations に付く trigger と index は無い
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_conversations` (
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
INSERT INTO `__new_conversations`(`id`, `channel`, `agent`, `room`, `thread_root`, `parent_id`, `kind`, `name`, `style`, `access`, `joined`, `created_by`, `resets`) SELECT `id`, `channel`, `agent`, `room`, `thread_root`, `parent_id`, `kind`, `name`, `style`, `access`, `joined`, `created_by`, `resets` FROM `conversations`;--> statement-breakpoint
DROP TABLE `conversations`;--> statement-breakpoint
ALTER TABLE `__new_conversations` RENAME TO `conversations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;
--> statement-breakpoint
-- DM の型は選べなかったので、既存の親の行は初期値のスレッドに揃える。チャンネルの timeline は明示の選択なので触らない
UPDATE `conversations` SET `style` = 'threads' WHERE `kind` = 'dm' AND `thread_root` = '';
