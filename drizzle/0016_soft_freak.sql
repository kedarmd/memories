CREATE TABLE `knowledge_inventory` (
	`project_id` text NOT NULL,
	`path` text NOT NULL,
	`blob` text NOT NULL,
	`category` text NOT NULL,
	`markdown` text NOT NULL,
	`citation` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `knowledge_projects`(`project_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_inventory_scope` ON `knowledge_inventory` (`project_id`,`path`);--> statement-breakpoint
ALTER TABLE `knowledge_sections` ADD `document_key` text;--> statement-breakpoint
ALTER TABLE `knowledge_sections` ADD `title` text;--> statement-breakpoint
ALTER TABLE `knowledge_sections` ADD `parent_id` text;--> statement-breakpoint
ALTER TABLE `knowledge_sections` ADD `source_paths` text;--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_document_key_scope` ON `knowledge_sections` (`project_id`,`document_key`);
--> statement-breakpoint
CREATE VIRTUAL TABLE knowledge_inventory_fts USING fts5(project_id UNINDEXED, path UNINDEXED, markdown, tokenize='porter unicode61');
--> statement-breakpoint
CREATE TRIGGER knowledge_inventory_fts_insert AFTER INSERT ON knowledge_inventory BEGIN
  INSERT INTO knowledge_inventory_fts(project_id,path,markdown) VALUES(new.project_id,new.path,new.markdown);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_inventory_fts_delete AFTER DELETE ON knowledge_inventory BEGIN
  DELETE FROM knowledge_inventory_fts WHERE project_id=old.project_id AND path=old.path;
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_inventory_fts_update AFTER UPDATE ON knowledge_inventory BEGIN
  DELETE FROM knowledge_inventory_fts WHERE project_id=old.project_id AND path=old.path;
  INSERT INTO knowledge_inventory_fts(project_id,path,markdown) VALUES(new.project_id,new.path,new.markdown);
END;
--> statement-breakpoint
CREATE TRIGGER knowledge_section_fts_update AFTER UPDATE ON knowledge_sections BEGIN
  DELETE FROM knowledge_fts WHERE project_id=old.project_id AND section_id=old.id;
  INSERT INTO knowledge_fts(project_id,section_id,markdown) VALUES(new.project_id,new.id,new.markdown);
END;
