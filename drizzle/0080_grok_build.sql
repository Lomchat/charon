-- Grok Build takes Cursor's place (hand-written: drizzle cannot express a rename).
ALTER TABLE `vps` RENAME COLUMN "cursor_available" TO "grok_available";--> statement-breakpoint
ALTER TABLE `vps` RENAME COLUMN "cursor_sdk_version" TO "grok_version";--> statement-breakpoint
ALTER TABLE `vps` RENAME COLUMN "cursor_logged_in" TO "grok_logged_in";--> statement-breakpoint
ALTER TABLE `vps` RENAME COLUMN "cursor_logged_in_checked_at" TO "grok_logged_in_checked_at";--> statement-breakpoint
UPDATE `vps` SET `grok_available` = NULL, `grok_version` = NULL, `grok_logged_in` = NULL, `grok_logged_in_checked_at` = NULL;--> statement-breakpoint
UPDATE `agent_sessions` SET `kind` = 'grok', `effort` = NULL, `provider_config` = NULL, `permission_mode` = CASE `permission_mode`
  WHEN 'plan' THEN 'plan' WHEN 'ask' THEN 'default' WHEN 'force' THEN 'always-approve' ELSE 'auto' END
WHERE `kind` = 'cursor';--> statement-breakpoint
DELETE FROM `provider_accounts` WHERE `provider` = 'cursor';--> statement-breakpoint
UPDATE `usage_sessions` SET `provider` = 'grok' WHERE `provider` = 'cursor';--> statement-breakpoint
UPDATE `app_settings` SET `key` = 'grok.' || substr(`key`, 8) WHERE `key` IN ('cursor.enabled', 'cursor.auto_update', 'cursor.default_model', 'cursor.default_effort');--> statement-breakpoint
UPDATE `app_settings` SET `value` = replace(`value`, 'reasoning_effort=', 'effort=') WHERE `key` = 'grok.default_effort';--> statement-breakpoint
UPDATE `app_settings` SET `value` = replace(`value`, '"cursor"', '"grok"') WHERE `key` = 'models.notices';--> statement-breakpoint
DELETE FROM `app_settings` WHERE `key` LIKE 'cursor.%';
