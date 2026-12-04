ALTER TABLE `refresh_provider_settings` ADD `selection_version` text;
--> statement-breakpoint
UPDATE `refresh_provider_settings` SET `selection_version`=`version`;
