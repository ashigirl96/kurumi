-- FTS5 の仮想テーブルは drizzle の schema に宣言できないので、手書きの SQL で作る。
CREATE VIRTUAL TABLE `search_index` USING fts5(body, source UNINDEXED, ref UNINDEXED, tokenize = 'trigram');--> statement-breakpoint
INSERT INTO `search_index`(body, source, ref) SELECT body, 'inbound', id FROM `inbound_messages`;--> statement-breakpoint
INSERT INTO `search_index`(body, source, ref) SELECT body, 'outbound', id FROM `outbound_messages` WHERE kind <> 'notice';--> statement-breakpoint
INSERT INTO `search_index`(body, source, ref) SELECT headline || ' ' || body, 'digest', id FROM `digests`;--> statement-breakpoint
CREATE TRIGGER `search_index_inbound` AFTER INSERT ON `inbound_messages` BEGIN
	INSERT INTO `search_index`(body, source, ref) VALUES (new.body, 'inbound', new.id);
END;--> statement-breakpoint
CREATE TRIGGER `search_index_outbound` AFTER INSERT ON `outbound_messages` WHEN new.kind <> 'notice' BEGIN
	INSERT INTO `search_index`(body, source, ref) VALUES (new.body, 'outbound', new.id);
END;--> statement-breakpoint
CREATE TRIGGER `search_index_digest` AFTER INSERT ON `digests` BEGIN
	INSERT INTO `search_index`(body, source, ref) VALUES (new.headline || ' ' || new.body, 'digest', new.id);
END;
