import type {
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
} from "@t3tools/contracts/providerUsageLimits";

import { windowLimitsModel } from "@t3tools/shared/usageLimits";

/** The hub's default priority; spent and unreadable accounts share it as the last fallback. */
const BASE_PRIORITY = 0;

// Monthly windows are spend caps, and model-scoped windows block only their own model.
const isQuotaWindow = (window: ServerProviderUsageWindow) =>
  (window.kind === "session" || window.kind === "weekly") &&
  !window.modelIds?.length &&
  windowLimitsModel(window, null);

const span = (window: ServerProviderUsageWindow) =>
  window.windowDurationMins ?? (window.kind === "weekly" ? 7 * 24 * 60 : 5 * 60);

/**
 * When the account's unused quota expires: the reset of its longest window, since an inner window
 * only paces spending. `Infinity` means its quota has not started a window, so nothing expires yet.
 * `null` means it cannot take traffic now or its usage is unknown.
 */
function expiresAt(account: UsageLimitSourceAccount, now: number): number | null {
  if (account.usageLimits.unavailable) return null;
  const windows = account.usageLimits.windows.filter(isQuotaWindow);
  if (windows.length === 0 || windows.some((window) => window.usedPercent >= 100)) return null;
  const outer = windows.reduce((longest, window) =>
    span(window) > span(longest) ? window : longest,
  );
  const reset = Date.parse(outer.resetsAt ?? "");
  return Number.isFinite(reset) && reset > now ? reset : Number.POSITIVE_INFINITY;
}

/**
 * Hub priorities that spend each provider's accounts strictly earliest-expiry first; the hub uses
 * only the highest priority it can. Accounts that have not started a window come last, ordered by
 * id, so only one fresh window starts at a time.
 */
export function soonestResetPriorities(
  accounts: ReadonlyArray<UsageLimitSourceAccount>,
  now: number,
): ReadonlyMap<string, number> {
  const priorities = new Map<string, number>();
  const pools = Map.groupBy(accounts, (account) => account.driver);
  for (const pool of pools.values()) {
    const ranked = pool
      .flatMap((account) => {
        const expiry = expiresAt(account, now);
        priorities.set(account.id, BASE_PRIORITY);
        return expiry === null ? [] : [{ id: account.id, expiry }];
      })
      .toSorted((a, b) => a.expiry - b.expiry || a.id.localeCompare(b.id));
    ranked.forEach(({ id }, rank) => priorities.set(id, BASE_PRIORITY + ranked.length - rank));
  }
  return priorities;
}

interface AccountActivity {
  readonly identity: string;
  readonly successfulRequests: number | undefined;
  readonly lastUsedAt: number;
}

export type HubRoutingActivity = ReadonlyMap<string, AccountActivity>;

export function balancedQuotaRouting(
  accounts: ReadonlyArray<UsageLimitSourceAccount>,
  now: number,
  previous: HubRoutingActivity = new Map(),
  capacities: Readonly<Record<string, number>> = {},
) {
  const activity = new Map<string, AccountActivity>();
  const routing = new Map<string, { priority: number; weight: number }>();
  for (const account of accounts) {
    const identity = JSON.stringify([account.driver, account.email, account.workspaceId]);
    const before = previous.get(account.id);
    const sameLogin = before?.identity === identity;
    const successfulRequests = account.successfulRequests;
    const used =
      successfulRequests !== undefined &&
      before?.successfulRequests !== undefined &&
      successfulRequests > before.successfulRequests;
    activity.set(account.id, {
      identity,
      successfulRequests,
      lastUsedAt: sameLogin && !used ? before.lastUsedAt : now,
    });
    routing.set(account.id, {
      priority: 0,
      weight: account.driver === "claudeAgent" || account.driver === "codex" ? 0 : 1,
    });
  }

  for (const pool of Map.groupBy(accounts, (account) => account.driver).values()) {
    if (pool[0]?.driver !== "claudeAgent" && pool[0]?.driver !== "codex") continue;
    const eligible = pool.flatMap((account) => {
      const checkedAt = Date.parse(account.usageLimits.checkedAt);
      if (!Number.isFinite(checkedAt) || Math.abs(now - checkedAt) > 15 * 60_000) return [];
      if (expiresAt(account, now) === null) return [];
      const windows = account.usageLimits.windows.filter(isQuotaWindow);
      // A reset that has passed needs a fresh reading, not an invented full allowance.
      if (
        windows.some((window) => window.usedPercent > 0 && Date.parse(window.resetsAt ?? "") <= now)
      )
        return [];
      const outer = windows.reduce((longest, window) =>
        span(window) > span(longest) ? window : longest,
      );
      const reset = Date.parse(outer.resetsAt ?? "");
      const hours =
        Number.isFinite(reset) && reset > now
          ? (reset - now) / 3_600_000
          : Math.max(1, span(outer)) / 60;
      const capacity = capacities[account.id] ?? 1;
      if (!Number.isFinite(capacity) || capacity <= 0) return [];
      // The five-minute floor keeps the weight finite at a reset boundary.
      const urgency = (capacity * (100 - outer.usedPercent)) / Math.max(hours, 5 / 60);
      return [{ account, urgency, activity: activity.get(account.id)! }];
    });
    const overdue = eligible
      .filter(
        ({ activity }) =>
          activity.successfulRequests !== undefined && now - activity.lastUsedAt >= 6 * 3_600_000,
      )
      .toSorted(
        (a, b) =>
          a.activity.lastUsedAt - b.activity.lastUsedAt || a.account.id.localeCompare(b.account.id),
      )[0];
    const highest = Math.max(0, ...eligible.map(({ urgency }) => urgency));
    for (const entry of eligible) {
      routing.set(entry.account.id, {
        priority: entry === overdue ? 2 : 1,
        weight: Math.max(1, Math.round((1000 * entry.urgency) / highest)),
      });
    }
  }
  return { routing, activity };
}
