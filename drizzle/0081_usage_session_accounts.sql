CREATE TABLE `usage_session_accounts` (
	`charon_id` text NOT NULL,
	`since` integer NOT NULL,
	`owner` integer,
	PRIMARY KEY(`charon_id`, `since`)
);
