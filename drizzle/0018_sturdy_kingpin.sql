ALTER TABLE `projects` ADD `git_identity` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `lifecycle_version` integer DEFAULT 0 NOT NULL;