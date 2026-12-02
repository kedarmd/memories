CREATE TABLE `executor_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`consent_categories` text NOT NULL,
	`enabled` integer NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `extraction_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`status` text NOT NULL,
	`runner_pid` integer,
	`started_at` text NOT NULL,
	`finished_at` text,
	`outcome` text,
	`error` text,
	FOREIGN KEY (`job_id`) REFERENCES `extraction_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `extraction_attempts_job_started_index` ON `extraction_attempts` (`job_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `extraction_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text NOT NULL,
	`checkpoint_id` text NOT NULL,
	`idempotency_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`status` text NOT NULL,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`consent_version` text,
	`last_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`,`task_id`) REFERENCES `tasks`(`project_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`task_id`,`checkpoint_id`) REFERENCES `checkpoints`(`project_id`,`task_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `extraction_jobs_scope_key_unique` ON `extraction_jobs` (`project_id`,`task_id`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `extraction_jobs_scope_id_unique` ON `extraction_jobs` (`project_id`,`task_id`,`id`);--> statement-breakpoint
CREATE INDEX `extraction_jobs_status_created_index` ON `extraction_jobs` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `extraction_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text NOT NULL,
	`job_id` text NOT NULL,
	`checkpoint_id` text NOT NULL,
	`status` text DEFAULT 'proposed-unverified' NOT NULL,
	`payload` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `extraction_jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`task_id`) REFERENCES `tasks`(`project_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`task_id`,`checkpoint_id`) REFERENCES `checkpoints`(`project_id`,`task_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `extraction_proposals_job_unique` ON `extraction_proposals` (`job_id`);