CREATE TABLE `__new_relay_delivery_attempts` (
	`id` text(36) NOT NULL,
	`created_at` text(64) NOT NULL,
	`user_id` text(255),
	`environment_id` text(191),
	`thread_id` text(512),
	`device_id` text(255),
	`kind` text(64) NOT NULL,
	`source_job_id` text(64) PRIMARY KEY,
	`token_suffix` text(16),
	`apns_status` integer,
	`apns_reason` text,
	`apns_id` text(128),
	`transport_error` text
);
--> statement-breakpoint
INSERT INTO `__new_relay_delivery_attempts`(`id`, `created_at`, `user_id`, `environment_id`, `thread_id`, `device_id`, `kind`, `source_job_id`, `token_suffix`, `apns_status`, `apns_reason`, `apns_id`, `transport_error`) SELECT `id`, `created_at`, `user_id`, `environment_id`, `thread_id`, `device_id`, `kind`, `source_job_id`, `token_suffix`, `apns_status`, `apns_reason`, `apns_id`, `transport_error` FROM `relay_delivery_attempts`;--> statement-breakpoint
DROP TABLE `relay_delivery_attempts`;--> statement-breakpoint
ALTER TABLE `__new_relay_delivery_attempts` RENAME TO `relay_delivery_attempts`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_relay_delivery_attempts_created`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_relay_delivery_attempts_user`;--> statement-breakpoint
DROP INDEX IF EXISTS `idx_relay_delivery_attempts_source_job`;--> statement-breakpoint
CREATE INDEX `idx_relay_host_requests_approver` ON `relay_host_requests` (`approver_user_id`) WHERE "relay_host_requests"."status" = 'approved';