CREATE TABLE `session_associations` (
	`project_id` text NOT NULL,
	`session_id` text NOT NULL,
	`session_agent` text NOT NULL,
	`workspace` text NOT NULL,
	`task_id` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`task_id`) REFERENCES `tasks`(`project_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `session_associations_scope_session_unique` ON `session_associations` (`project_id`,`session_id`);--> statement-breakpoint
CREATE INDEX `session_associations_scope_task_index` ON `session_associations` (`project_id`,`task_id`);