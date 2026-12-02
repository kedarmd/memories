CREATE TABLE `knowledge_changes` (
	`job_id` text NOT NULL,
	`section_id` text NOT NULL,
	`previous_citation` text NOT NULL,
	`next_citation` text,
	`rationale` text NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `refresh_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_change_scope` ON `knowledge_changes` (`job_id`,`section_id`);--> statement-breakpoint
CREATE TABLE `knowledge_projects` (
	`project_id` text PRIMARY KEY NOT NULL,
	`branch` text NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`verified_branch` text,
	`verified_commit` text,
	`verified_job` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `knowledge_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`resolution` text,
	`rationale` text,
	`resolved_at` text,
	FOREIGN KEY (`id`) REFERENCES `refresh_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `knowledge_sections` (
	`project_id` text NOT NULL,
	`id` text NOT NULL,
	`category` text NOT NULL,
	`markdown` text NOT NULL,
	`citation` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `knowledge_projects`(`project_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_section_scope` ON `knowledge_sections` (`project_id`,`id`);--> statement-breakpoint
CREATE TABLE `refresh_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`branch` text NOT NULL,
	`revision` integer NOT NULL,
	`commit_id` text,
	`base_job` text,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`snapshot` text,
	`error` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `knowledge_projects`(`project_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `refresh_jobs_queue` ON `refresh_jobs` (`status`,`created_at`);
--> statement-breakpoint
CREATE VIRTUAL TABLE knowledge_fts USING fts5(project_id UNINDEXED, section_id UNINDEXED, markdown, tokenize='porter unicode61');
--> statement-breakpoint
CREATE VIRTUAL TABLE knowledge_task_fts USING fts5(checkpoint_id UNINDEXED, summary, details, tokenize='porter unicode61');
--> statement-breakpoint
INSERT INTO knowledge_task_fts(checkpoint_id,summary,details) SELECT id,summary,details FROM checkpoints WHERE status='saved';
--> statement-breakpoint
CREATE TRIGGER knowledge_task_fts_insert AFTER INSERT ON checkpoints WHEN new.status='saved' BEGIN
  INSERT INTO knowledge_task_fts(checkpoint_id,summary,details) VALUES(new.id,new.summary,new.details);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_task_fts_delete AFTER DELETE ON checkpoints BEGIN
  DELETE FROM knowledge_task_fts WHERE checkpoint_id=old.id;
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_section_fts_insert AFTER INSERT ON knowledge_sections BEGIN
  INSERT INTO knowledge_fts(project_id,section_id,markdown) VALUES(new.project_id,new.id,new.markdown);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_section_fts_delete AFTER DELETE ON knowledge_sections BEGIN
  DELETE FROM knowledge_fts WHERE project_id=old.project_id AND section_id=old.id;
END;
