PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_session_associations` (
	`project_id` text NOT NULL,
	`session_id` text PRIMARY KEY NOT NULL,
	`session_agent` text NOT NULL,
	`workspace` text NOT NULL,
	`task_id` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`,`task_id`) REFERENCES `tasks`(`project_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_session_associations`("project_id", "session_id", "session_agent", "workspace", "task_id", "updated_at") SELECT "project_id", "session_id", "session_agent", "workspace", "task_id", "updated_at" FROM `session_associations`;--> statement-breakpoint
DROP TABLE `session_associations`;--> statement-breakpoint
ALTER TABLE `__new_session_associations` RENAME TO `session_associations`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `session_associations_scope_task_index` ON `session_associations` (`project_id`,`task_id`);