ALTER TABLE `agent_sessions` ADD `model_substitution` text;--> statement-breakpoint
ALTER TABLE `session_messages` ADD `substituted_for` text;