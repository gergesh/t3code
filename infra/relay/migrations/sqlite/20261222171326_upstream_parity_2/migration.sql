CREATE TABLE `relay_host_request_addresses` (
	`user_id` text(255) PRIMARY KEY,
	`digests` text NOT NULL,
	`expires_at` text(64) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `relay_agent_activity_rows` ADD `proof_window_start` integer;--> statement-breakpoint
ALTER TABLE `relay_agent_activity_rows` ADD `proof_jtis` text;--> statement-breakpoint
ALTER TABLE `relay_agent_activity_rows` ADD `previous_proof_jtis` text;--> statement-breakpoint
ALTER TABLE `relay_host_requests` ADD `network_digest` text(64);--> statement-breakpoint
ALTER TABLE `relay_managed_endpoint_allocations` ADD `connector_token` text;