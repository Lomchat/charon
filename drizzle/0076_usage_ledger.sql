CREATE TABLE `usage_gauges` (
	`owner` integer NOT NULL,
	`win` integer NOT NULL,
	`ts` integer NOT NULL,
	`pct` real NOT NULL,
	`resets_at` integer NOT NULL,
	PRIMARY KEY(`owner`, `win`, `ts`)
);
--> statement-breakpoint
CREATE TABLE `usage_names` (
	`id` integer PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_usage_names_kind_name` ON `usage_names` (`kind`,`name`);--> statement-breakpoint
CREATE TABLE `usage_prices` (
	`model` text NOT NULL,
	`since` integer NOT NULL,
	`price` text NOT NULL,
	PRIMARY KEY(`model`, `since`)
);
--> statement-breakpoint
CREATE TABLE `usage_requests` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` integer NOT NULL,
	`ts` integer NOT NULL,
	`session` integer NOT NULL,
	`model` integer NOT NULL,
	`owner` integer,
	`sub` integer DEFAULT 0 NOT NULL,
	`fast` integer DEFAULT 0 NOT NULL,
	`input` integer NOT NULL,
	`output` integer NOT NULL,
	`cache_read` integer NOT NULL,
	`cache_write_5m` integer NOT NULL,
	`cache_write_1h` integer NOT NULL,
	`miss` integer DEFAULT 0 NOT NULL,
	`usd` real
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_usage_requests_key` ON `usage_requests` (`key`);--> statement-breakpoint
CREATE INDEX `idx_usage_requests_ts` ON `usage_requests` (`ts`);--> statement-breakpoint
CREATE TABLE `usage_resets` (
	`owner` integer NOT NULL,
	`ts` integer NOT NULL,
	PRIMARY KEY(`owner`, `ts`)
);
--> statement-breakpoint
CREATE TABLE `usage_sessions` (
	`id` integer PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`native_id` text NOT NULL,
	`cwd` text DEFAULT '' NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`name` text,
	`charon_id` text,
	`parent_charon_id` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_usage_sessions_provider_native` ON `usage_sessions` (`provider`,`native_id`);