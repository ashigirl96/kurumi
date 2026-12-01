-- 全文検索の索引は drizzle の schema に無いので、Digest の trigger と行は手書きで消す。
DROP TRIGGER IF EXISTS `search_index_digest`;--> statement-breakpoint
DELETE FROM `search_index` WHERE `source` = 'digest';--> statement-breakpoint
DROP TABLE `digest_deliveries`;--> statement-breakpoint
DROP TABLE `digests`;--> statement-breakpoint
ALTER TABLE `conversations` DROP COLUMN `compacted_at`;
