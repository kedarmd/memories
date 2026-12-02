ALTER TABLE `extraction_attempts` ADD `runner_active` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `extraction_attempts` ADD `evidence_manifest` text;