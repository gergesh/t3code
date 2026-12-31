import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceAccount } from "@t3tools/contracts/providerUsageLimits";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { balancedQuotaRouting, soonestResetPriorities } from "./hubRoutingPriorities.ts";

const NOW = Date.parse("2026-11-14T12:00:00Z");
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const inDays = (days: number) => iso(NOW + days * 86_400_000);
const weekly = (usedPercent: number, resetsAt?: string) => ({
  id: "seven_day",
  kind: "weekly" as const,
  label: "Weekly",
  windowDurationMins: 7 * 24 * 60,
  usedPercent,
  ...(resetsAt ? { resetsAt } : {}),
});

describe("balancedQuotaRouting", () => {
  const usedAccount = (id: string, used: number, days: number, successfulRequests = 10) => ({
    ...account(id, [weekly(used, inDays(days))]),
    successfulRequests,
  });

  it("weights remaining allowance by its deadline, with capacity scaling and separate provider pools", () => {
    const result = balancedQuotaRouting(
      [
        usedAccount("soon", 40, 1),
        usedAccount("later", 40, 3),
        { ...usedAccount("codex", 40, 1), driver: codex },
      ],
      NOW,
    );
    const soon = result.routing.get("soon")!;
    const later = result.routing.get("later")!;
    expect(soon.priority).toBe(later.priority);
    expect(soon.weight / later.weight).toBeCloseTo(3, 1);
    expect(result.routing.get("codex")?.weight).toBe(1000);

    const scaled = balancedQuotaRouting(
      [usedAccount("small", 40, 1), usedAccount("large", 40, 1)],
      NOW,
      undefined,
      { large: 4 },
    );
    expect(scaled.routing.get("large")!.weight / scaled.routing.get("small")!.weight).toBeCloseTo(
      4,
    );
  });

  it("prefers the next overdue account until successful traffic is observed, then resumes weighting", () => {
    const accounts = [usedAccount("a", 40, 1), usedAccount("b", 40, 3)];
    const readAt = (now: number) =>
      accounts.map((a) => ({ ...a, usageLimits: { ...a.usageLimits, checkedAt: iso(now) } }));
    const initial = balancedQuotaRouting(accounts, NOW);
    const idle = balancedQuotaRouting(
      readAt(NOW + 6 * 3_600_000),
      NOW + 6 * 3_600_000,
      initial.activity,
    );
    expect(idle.routing.get("a")!.priority).toBeGreaterThan(idle.routing.get("b")!.priority);
    const repeated = balancedQuotaRouting(
      readAt(NOW + 6 * 3_600_000 + 60_000),
      NOW + 6 * 3_600_000 + 60_000,
      idle.activity,
    );
    expect(repeated.routing.get("a")!.priority).toBeGreaterThan(
      repeated.routing.get("b")!.priority,
    );

    const afterA = balancedQuotaRouting(
      readAt(NOW + 6 * 3_600_000 + 120_000).map((a) => ({
        ...a,
        successfulRequests: a.id === "a" ? 11 : 10,
      })),
      NOW + 6 * 3_600_000 + 120_000,
      repeated.activity,
    );
    expect(afterA.routing.get("b")!.priority).toBeGreaterThan(afterA.routing.get("a")!.priority);
    const afterBoth = balancedQuotaRouting(
      readAt(NOW + 6 * 3_600_000 + 180_000).map((a) => ({ ...a, successfulRequests: 11 })),
      NOW + 6 * 3_600_000 + 180_000,
      afterA.activity,
    );
    expect(afterBoth.routing.get("a")!.priority).toBe(afterBoth.routing.get("b")!.priority);
  });

  it("excludes exhausted, unreadable and stale readings without blocking healthy model-specific traffic", () => {
    const accounts = [
      usedAccount("healthy", 40, 1),
      {
        ...usedAccount("session-spent", 40, 1),
        usageLimits: {
          checkedAt: iso(NOW),
          windows: [session(100, inDays(0.1)), weekly(40, inDays(1))],
        },
      },
      usedAccount("weekly-spent", 100, 1),
      {
        ...usedAccount("unreadable", 40, 1),
        usageLimits: {
          checkedAt: iso(NOW),
          windows: [],
          unavailable: { reason: "probeFailed" as const },
        },
      },
      {
        ...usedAccount("stale", 40, 1),
        usageLimits: { checkedAt: iso(NOW - 3_600_000), windows: [weekly(40, inDays(1))] },
      },
      {
        ...usedAccount("scoped", 40, 1),
        usageLimits: {
          checkedAt: iso(NOW),
          windows: [
            weekly(40, inDays(1)),
            { ...weekly(100, inDays(1)), modelIds: ["claude-fable-5-1"] },
          ],
        },
      },
    ];
    const { routing } = balancedQuotaRouting(accounts, NOW);
    for (const id of ["session-spent", "weekly-spent", "unreadable", "stale"]) {
      expect(routing.get(id)).toEqual({ priority: 0, weight: 0 });
    }
    expect(routing.get("healthy")!.weight).toBeGreaterThan(0);
    expect(routing.get("scoped")!.weight).toBeGreaterThan(0);
  });

  it("uses a full window for fresh accounts, bounds near-reset urgency, and rejects expired snapshots", () => {
    const { routing } = balancedQuotaRouting(
      [
        account("fresh", [weekly(0)]),
        account("fresh-after-reset", [weekly(0, iso(NOW - 1))]),
        account("soon", [weekly(1, iso(NOW + 1))]),
        account("reset-passed", [weekly(80, iso(NOW - 1))]),
        account("unknown", []),
      ],
      NOW,
    );
    expect(routing.get("fresh")!.weight).toBeGreaterThan(0);
    expect(routing.get("fresh-after-reset")!.weight).toBe(routing.get("fresh")!.weight);
    expect(routing.get("soon")!.weight).toBeLessThanOrEqual(1000);
    expect(routing.get("reset-passed")!.weight).toBe(0);
    expect(routing.get("unknown")!.weight).toBe(0);
  });

  it("does not confuse quota polls, counter resets, or a replacement login with successful traffic", () => {
    const a = usedAccount("a", 40, 1);
    const first = balancedQuotaRouting([a], NOW);
    const reset = balancedQuotaRouting(
      [{ ...a, successfulRequests: 0 }],
      NOW + 1000,
      first.activity,
    );
    expect(reset.activity.get("a")!.lastUsedAt).toBe(NOW);
    const replaced = balancedQuotaRouting(
      [{ ...a, email: "replacement@example.com" }],
      NOW + 2000,
      reset.activity,
    );
    expect(replaced.activity.get("a")!.lastUsedAt).toBe(NOW + 2000);
    const removed = balancedQuotaRouting([], NOW + 3000, replaced.activity);
    expect(removed.activity.size).toBe(0);
  });
});
const session = (usedPercent: number, resetsAt: string) => ({
  id: "five_hour",
  kind: "session" as const,
  label: "Session",
  windowDurationMins: 5 * 60,
  usedPercent,
  resetsAt,
});
const account = (
  id: string,
  windows: UsageLimitSourceAccount["usageLimits"]["windows"],
  driver = claude,
): UsageLimitSourceAccount => ({
  id,
  driver,
  usageLimits: { checkedAt: iso(NOW), windows },
});

describe("soonestResetPriorities", () => {
  it("ranks accounts by when their weekly quota expires, not by how much is left", () => {
    const priorities = soonestResetPriorities(
      [
        account("later-mostly-unused", [weekly(10, inDays(2))]),
        account("soon-nearly-spent", [weekly(95, inDays(0.05))]),
        account("latest", [weekly(50, inDays(5))]),
        account("last", [weekly(50, inDays(6))]),
      ],
      NOW,
    );
    expect(Object.fromEntries(priorities)).toEqual({
      "soon-nearly-spent": 4,
      "later-mostly-unused": 3,
      latest: 2,
      last: 1,
    });
  });

  it("orders by the outer window and only lets an inner window take an account out", () => {
    const priorities = soonestResetPriorities(
      [
        // Its session resets first, but its weekly quota expires after the other account's.
        account("session-soon", [session(20, inDays(0.1)), weekly(30, inDays(4))]),
        account("weekly-soon", [session(20, inDays(0.2)), weekly(30, inDays(1))]),
        account("session-spent", [session(100, inDays(0.1)), weekly(10, inDays(0.5))]),
      ],
      NOW,
    );
    expect(Object.fromEntries(priorities)).toEqual({
      "weekly-soon": 2,
      "session-soon": 1,
      "session-spent": 0,
    });
  });

  it("puts not-yet-started, spent and unreadable accounts behind started ones", () => {
    const priorities = soonestResetPriorities(
      [
        account("fresh-b", [weekly(0)]),
        account("fresh-a", [weekly(0)]),
        account("spent", [weekly(100, inDays(1))]),
        {
          ...account("unreadable", []),
          usageLimits: {
            checkedAt: iso(NOW),
            windows: [],
            unavailable: { reason: "probeFailed" },
          },
        },
        account("started", [weekly(40, inDays(3))]),
      ],
      NOW,
    );
    expect(Object.fromEntries(priorities)).toEqual({
      started: 3,
      "fresh-a": 2,
      "fresh-b": 1,
      spent: 0,
      unreadable: 0,
    });
  });

  it("ignores spend caps and model-scoped allowances, and ranks each provider on its own", () => {
    const priorities = soonestResetPriorities(
      [
        account("claude-a", [
          weekly(20, inDays(3)),
          { ...weekly(100, inDays(0.5)), id: "seven_day_fable", label: "Weekly · Fable" },
          { id: "spend", kind: "monthly", label: "Spend", usedPercent: 100, resetsAt: inDays(1) },
        ]),
        account("codex-a", [weekly(20, inDays(4))], codex),
      ],
      NOW,
    );
    expect(Object.fromEntries(priorities)).toEqual({ "claude-a": 1, "codex-a": 1 });
  });
});
