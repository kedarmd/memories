PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_extraction_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`status` text NOT NULL,
	`runner_pid` integer,
	`input_bytes` integer,
	`output_bytes` integer,
	`started_at` text NOT NULL,
	`finished_at` text,
	`outcome` text,
	`error` text,
	FOREIGN KEY (`job_id`) REFERENCES `extraction_jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "extraction_attempts_status_check" CHECK("__new_extraction_attempts"."status" IN ('running','completed','failed','review-required'))
);
--> statement-breakpoint
INSERT INTO `__new_extraction_attempts`("id", "job_id", "status", "runner_pid", "input_bytes", "output_bytes", "started_at", "finished_at", "outcome", "error") SELECT "id", "job_id", "status", "runner_pid", "input_bytes", "output_bytes", "started_at", "finished_at", "outcome", "error" FROM `extraction_attempts`;--> statement-breakpoint
DROP TABLE `extraction_attempts`;--> statement-breakpoint
ALTER TABLE `__new_extraction_attempts` RENAME TO `extraction_attempts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `extraction_attempts_job_started_index` ON `extraction_attempts` (`job_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `__new_extraction_jobs` (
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
	FOREIGN KEY (`project_id`,`task_id`,`checkpoint_id`) REFERENCES `checkpoints`(`project_id`,`task_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "extraction_jobs_status_check" CHECK("__new_extraction_jobs"."status" IN ('queued','running','completed','failed','review-required')),
	CONSTRAINT "extraction_jobs_attempt_count_check" CHECK("__new_extraction_jobs"."attempt_count" >= 0 AND "__new_extraction_jobs"."attempt_count" <= 3)
);
--> statement-breakpoint
INSERT INTO `__new_extraction_jobs`("id", "project_id", "task_id", "checkpoint_id", "idempotency_key", "request_hash", "status", "attempt_count", "consent_version", "last_error", "created_at", "updated_at") SELECT "id", "project_id", "task_id", "checkpoint_id", "idempotency_key", "request_hash", "status", "attempt_count", "consent_version", "last_error", "created_at", "updated_at" FROM `extraction_jobs`;--> statement-breakpoint
DROP TABLE `extraction_jobs`;--> statement-breakpoint
ALTER TABLE `__new_extraction_jobs` RENAME TO `extraction_jobs`;--> statement-breakpoint
CREATE UNIQUE INDEX `extraction_jobs_scope_key_unique` ON `extraction_jobs` (`project_id`,`task_id`,`idempotency_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `extraction_jobs_scope_id_unique` ON `extraction_jobs` (`project_id`,`task_id`,`id`);--> statement-breakpoint
CREATE INDEX `extraction_jobs_status_created_index` ON `extraction_jobs` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `__new_extraction_proposals` (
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
	FOREIGN KEY (`project_id`,`task_id`,`checkpoint_id`) REFERENCES `checkpoints`(`project_id`,`task_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "extraction_proposals_status_check" CHECK("__new_extraction_proposals"."status" = 'proposed-unverified')
);
--> statement-breakpoint
INSERT INTO `__new_extraction_proposals`("id", "project_id", "task_id", "job_id", "checkpoint_id", "status", "payload", "created_at") SELECT "id", "project_id", "task_id", "job_id", "checkpoint_id", "status", "payload", "created_at" FROM `extraction_proposals`;--> statement-breakpoint
DROP TABLE `extraction_proposals`;--> statement-breakpoint
ALTER TABLE `__new_extraction_proposals` RENAME TO `extraction_proposals`;--> statement-breakpoint
CREATE UNIQUE INDEX `extraction_proposals_job_unique` ON `extraction_proposals` (`job_id`);