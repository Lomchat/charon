ALTER TABLE `agent_sessions` ADD `auto_slept_at` integer;--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `auto_sleep_exempt` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_sessions` ADD `last_viewed_ms` integer;