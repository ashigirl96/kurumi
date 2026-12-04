CREATE TABLE `home_settings` (
	`id` integer PRIMARY KEY,
	`occurrence_slots` integer DEFAULT 2 NOT NULL,
	CONSTRAINT "home_settings_single_row" CHECK("id" = 1),
	CONSTRAINT "home_settings_slots_positive" CHECK("occurrence_slots" >= 1)
);
