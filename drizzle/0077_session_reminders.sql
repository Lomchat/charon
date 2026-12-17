CREATE TABLE `session_reminders` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`days` text,
	`time` text,
	`timezone` text NOT NULL,
	`next_run_at` integer,
	`state` text DEFAULT 'scheduled' NOT NULL,
	`paused` integer DEFAULT 0 NOT NULL,
	`due_at` integer,
	`client_message_id` text,
	`row_id` integer,
	`wait` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`retry_at` integer,
	`noticed` integer DEFAULT 0 NOT NULL,
	`sent_at` integer,
	`last_result` text,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `agent_sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_session_reminders_session` ON `session_reminders` (`session_id`);--> statement-breakpoint
CREATE INDEX `idx_session_reminders_due` ON `session_reminders` (`state`,`next_run_at`);