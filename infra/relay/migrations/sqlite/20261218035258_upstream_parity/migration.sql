CREATE TABLE `relay_upstream_api_pauses` (
	`api` text(64) PRIMARY KEY,
	`paused_until_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_relay_delivery_attempts_user` ON `relay_delivery_attempts` (`user_id`);--> statement-breakpoint
-- Rows written before this migration hold JSON in insertion order. enableRecovery compares `origin`
-- as text against JSON with sorted keys (src/persistence/sqliteCore.ts), so rewrite it that way.
UPDATE `relay_managed_endpoint_allocations` SET `origin` = json_object('localHttpHost', json_extract(`origin`, '$.localHttpHost'), 'localHttpPort', json_extract(`origin`, '$.localHttpPort')) WHERE `origin` IS NOT NULL;
