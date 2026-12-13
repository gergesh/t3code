import { sql } from "drizzle-orm";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  RelayHostRequestObserved,
  RelayHostRequestReported,
  RelayHostRequestStatus,
  RelayManagedEndpointOrigin,
} from "@t3tools/contracts/relay";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const relayMobileDevices = sqliteTable(
  "relay_mobile_devices",
  {
    userId: text("user_id", { length: 255 }).notNull(),
    deviceId: text("device_id", { length: 255 }).notNull(),
    label: text("label").notNull().default("iOS device"),
    platform: text("platform", { length: 16 }).notNull().$type<"ios" | "android">(),
    iosMajorVersion: integer("ios_major_version"),
    androidApiLevel: integer("android_api_level"),
    appVersion: text("app_version", { length: 64 }),
    bundleId: text("bundle_id", { length: 255 }),
    apsEnvironment: text("aps_environment", { length: 16 }).$type<"sandbox" | "production">(),
    pushToken: text("push_token"),
    pushToStartToken: text("push_to_start_token"),
    preferencesJson: text("preferences_json", { mode: "json" })
      .notNull()
      .$type<RelayAgentAwarenessPreferences>(),
    createdAt: text("created_at", { length: 64 }).notNull(),
    updatedAt: text("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_mobile_devices_push_token").on(table.pushToken),
    uniqueIndex("idx_relay_mobile_devices_push_to_start_token").on(table.pushToStartToken),
  ],
);

export const relayLiveActivities = sqliteTable(
  "relay_live_activities",
  {
    userId: text("user_id", { length: 255 }).notNull(),
    deviceId: text("device_id", { length: 255 }).notNull(),
    activityPushToken: text("activity_push_token"),
    remoteStartQueuedAt: text("remote_start_queued_at", { length: 64 }),
    remoteStartedAt: text("remote_started_at", { length: 64 }),
    endedAt: text("ended_at", { length: 64 }),
    lastAggregateJson: text("last_aggregate_json", {
      mode: "json",
    }).$type<RelayAgentActivityAggregateState>(),
    lastLiveActivityDeliveryAt: text("last_live_activity_delivery_at", { length: 64 }),
    createdAt: text("created_at", { length: 64 }).notNull(),
    updatedAt: text("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_live_activities_activity_push_token").on(table.activityPushToken),
  ],
);

export const relayEnvironmentLinks = sqliteTable(
  "relay_environment_links",
  {
    userId: text("user_id", { length: 191 }).notNull(),
    environmentId: text("environment_id", { length: 191 }).notNull(),
    environmentLabel: text("environment_label").notNull().default("T3 Environment"),
    environmentPublicKey: text("environment_public_key").notNull(),
    endpointHttpBaseUrl: text("endpoint_http_base_url").notNull(),
    endpointWsBaseUrl: text("endpoint_ws_base_url").notNull(),
    endpointProviderKind: text("endpoint_provider_kind", { length: 32 }).notNull(),
    notificationsEnabled: integer("notifications_enabled", { mode: "boolean" })
      .notNull()
      .default(true),
    liveActivitiesEnabled: integer("live_activities_enabled", { mode: "boolean" })
      .notNull()
      .default(true),
    managedTunnelsEnabled: integer("managed_tunnels_enabled", { mode: "boolean" })
      .notNull()
      .default(false),
    holdWebhooksWhileOffline: integer("hold_webhooks_while_offline", { mode: "boolean" })
      .notNull()
      .default(false),
    createdByDeviceId: text("created_by_device_id", { length: 191 }),
    revokedAt: text("revoked_at", { length: 64 }),
    createdAt: text("created_at", { length: 64 }).notNull(),
    updatedAt: text("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    index("idx_relay_environment_links_environment").on(table.environmentId, table.revokedAt),
  ],
);

export const relayManagedEndpointAllocations = sqliteTable(
  "relay_managed_endpoint_allocations",
  {
    userId: text("user_id", { length: 191 }).notNull(),
    environmentId: text("environment_id", { length: 191 }).notNull(),
    hostname: text("hostname").notNull(),
    tunnelId: text("tunnel_id", { length: 191 }),
    tunnelName: text("tunnel_name").notNull(),
    dnsRecordId: text("dns_record_id", { length: 191 }),
    readyAt: text("ready_at", { length: 64 }),
    recoveryEnabledAt: text("recovery_enabled_at", { length: 64 }),
    recoveryEnvironmentPublicKey: text("recovery_environment_public_key"),
    tunnelReleasedAt: text("tunnel_released_at", { length: 64 }),
    origin: text("origin", { mode: "json" }).$type<RelayManagedEndpointOrigin>(),
    generation: integer("generation").notNull().default(0),
    createdAt: text("created_at", { length: 64 }).notNull(),
    updatedAt: text("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    uniqueIndex("idx_relay_managed_endpoint_allocations_hostname").on(table.hostname),
    uniqueIndex("idx_relay_managed_endpoint_allocations_tunnel_name").on(table.tunnelName),
  ],
);

export const relayManagedTunnelLimits = sqliteTable("relay_managed_tunnel_limits", {
  userId: text("user_id", { length: 191 }).primaryKey(),
  maxTunnels: integer("max_tunnels").notNull(),
  createdAt: text("created_at", { length: 64 }).notNull(),
  updatedAt: text("updated_at", { length: 64 }).notNull(),
});

export const relayEnvironmentCredentials = sqliteTable(
  "relay_environment_credentials",
  {
    credentialId: text("credential_id", { length: 64 }).primaryKey(),
    environmentId: text("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    credentialHash: text("credential_hash", { length: 191 }).notNull(),
    revokedAt: text("revoked_at", { length: 64 }),
    createdAt: text("created_at", { length: 64 }).notNull(),
    updatedAt: text("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_environment_credentials_hash").on(table.credentialHash),
    index("idx_relay_environment_credentials_environment_key").on(
      table.environmentId,
      table.environmentPublicKey,
      table.revokedAt,
    ),
  ],
);

export const relayAgentActivityRows = sqliteTable(
  "relay_agent_activity_rows",
  {
    environmentId: text("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    threadId: text("thread_id", { length: 512 }).notNull(),
    stateJson: text("state_json", { mode: "json" }).notNull().$type<RelayAgentActivityState>(),
    updatedAt: text("updated_at", { length: 64 }).notNull(),
    createdAt: text("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.environmentId, table.environmentPublicKey, table.threadId] }),
  ],
);

export const relayDeliveryAttempts = sqliteTable(
  "relay_delivery_attempts",
  {
    id: text("id", { length: 36 }).primaryKey(),
    createdAt: text("created_at", { length: 64 }).notNull(),
    userId: text("user_id", { length: 255 }),
    environmentId: text("environment_id", { length: 191 }),
    threadId: text("thread_id", { length: 512 }),
    deviceId: text("device_id", { length: 255 }),
    kind: text("kind", { length: 64 }).notNull(),
    sourceJobId: text("source_job_id", { length: 64 }),
    tokenSuffix: text("token_suffix", { length: 16 }),
    apnsStatus: integer("apns_status"),
    apnsReason: text("apns_reason"),
    apnsId: text("apns_id", { length: 128 }),
    transportError: text("transport_error"),
  },
  (table) => [
    index("idx_relay_delivery_attempts_created").on(table.createdAt),
    uniqueIndex("idx_relay_delivery_attempts_source_job").on(table.sourceJobId),
  ],
);

export const relayDpopProofs = sqliteTable(
  "relay_dpop_proofs",
  {
    thumbprint: text("thumbprint", { length: 128 }).notNull(),
    jti: text("jti", { length: 255 }).notNull(),
    iat: integer("iat").notNull(),
    expiresAt: text("expires_at", { length: 64 }).notNull(),
    createdAt: text("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    // No index on expires_at: pruning a few minutes of proofs is cheaper as a scan than
    // maintaining a second index on every request's insert.
    primaryKey({ columns: [table.thumbprint, table.jti] }),
  ],
);

// Clerk account deletions: pending until a pass succeeds after every relay token issued before
// the request has expired, then kept as the record of what was deleted and when. Re-run after a
// backup restore by clearing completed_at.
export const relayAccountDeletions = sqliteTable(
  "relay_account_deletions",
  {
    userId: text("user_id", { length: 255 }).primaryKey(),
    requestedAt: text("requested_at", { length: 64 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    completedAt: text("completed_at", { length: 64 }),
    // Where to send the deletion notice. Cleared once it is sent, or given up on.
    notifyEmail: text("notify_email", { length: 320 }),
    // When sending the notice last failed, so the next sweep tries untried notices first.
    notifyFailedAt: text("notify_failed_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_account_deletions_pending")
      .on(table.attempts, table.requestedAt)
      .where(sql`${table.completedAt} is null`),
  ],
);

// Machines asking to join an account without holding its credentials. Rows store a digest of the
// intended address, never the address. `linked` means the approval was claimed once; it is terminal.
// The cron deletes rows a week after they expire.
export const relayHostRequests = sqliteTable(
  "relay_host_requests",
  {
    requestId: text("request_id", { length: 64 }).primaryKey(),
    environmentId: text("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    hostKeyThumbprint: text("host_key_thumbprint", { length: 64 }).notNull(),
    addressDigest: text("address_digest", { length: 64 }).notNull(),
    managedTunnelsEnabled: integer("managed_tunnels_enabled", { mode: "boolean" }).notNull(),
    reportedJson: text("reported_json", { mode: "json" })
      .notNull()
      .$type<RelayHostRequestReported>(),
    observedJson: text("observed_json", { mode: "json" }).$type<RelayHostRequestObserved>(),
    status: text("status", { length: 16 }).notNull().$type<RelayHostRequestStatus>(),
    approverUserId: text("approver_user_id", { length: 255 }),
    createdAt: text("created_at", { length: 64 }).notNull(),
    lastSeenAt: text("last_seen_at", { length: 64 }).notNull(),
    expiresAt: text("expires_at", { length: 64 }).notNull(),
    decidedAt: text("decided_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_host_requests_address").on(table.addressDigest, table.createdAt),
    uniqueIndex("idx_relay_host_requests_active_key")
      .on(table.environmentId, table.hostKeyThumbprint)
      .where(sql`${table.status} in ('pending', 'approved')`),
    index("idx_relay_host_requests_expires").on(table.expiresAt),
  ],
);
