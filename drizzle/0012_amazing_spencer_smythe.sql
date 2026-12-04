CREATE TABLE `refresh_provider_settings` (
	`project_id` text PRIMARY KEY NOT NULL,
	`model` text NOT NULL,
	`categories` text NOT NULL,
	`version` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `knowledge_projects`(`project_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `knowledge_sections` ADD `review_evidence` text;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `runner_id` text;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `runner_pid` integer;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `runner_start_time` text;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `runner_active` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `manifest` text;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `provider_started_at` text;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `input_bytes` integer;--> statement-breakpoint
ALTER TABLE `refresh_attempts` ADD `output_bytes` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `refresh_runner_id` ON `refresh_attempts` (`runner_id`);--> statement-breakpoint
ALTER TABLE `refresh_jobs` ADD `provider_consent` text;--> statement-breakpoint
ALTER TABLE `refresh_jobs` ADD `provider_proposal` text;