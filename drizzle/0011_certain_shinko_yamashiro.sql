CREATE TABLE `refresh_attempts` (
	`job_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`status` text NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text,
	`error` text,
	FOREIGN KEY (`job_id`) REFERENCES `refresh_jobs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "refresh_attempt_ordinal_check" CHECK("refresh_attempts"."ordinal" BETWEEN 1 AND 3),
	CONSTRAINT "refresh_attempt_status_check" CHECK("refresh_attempts"."status" IN ('running','completed','failed','review-required'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `refresh_attempt_scope` ON `refresh_attempts` (`job_id`,`ordinal`);
--> statement-breakpoint
CREATE INDEX `extraction_proposals_project_recent` ON `extraction_proposals` (`project_id`,"created_at" DESC,`id`);
