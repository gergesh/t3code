import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import * as session from "../../state/session";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.execute }));
vi.mock("../../state/session", { spy: true });

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

it("lets a remote hub account retry a failed sign-in and submit its callback", async () => {
  using _scope = vi.spyOn(session, "useEnvironmentScope").mockReturnValue(true);
  mocks.execute.mockReset();
  const waiting = {
    requestId: "synthetic-state",
    status: "waiting",
    authorizationUrl: "https://claude.ai/oauth/authorize",
    needsCallback: true,
  };
  mocks.execute
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Sign-in expired. Start again.")),
    })
    .mockResolvedValueOnce({ _tag: "Success", value: waiting })
    .mockResolvedValueOnce({ _tag: "Success", value: { ...waiting, status: "success" } });
  const environmentId = EnvironmentId.make("remote");
  const sourceId = UsageLimitSourceId.make("hub");
  const presentations = new Map([
    [
      environmentId,
      {
        entry: { target: { label: "Remote" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: sourceId,
              kind: "cliproxy" as const,
              label: "Hub",
              checkedAt,
              accounts: [
                {
                  id: "expired.json",
                  email: "sample@example.com",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  auth: { status: "needsSignIn" as const, canReauthenticate: true },
                  usageLimits: {
                    checkedAt,
                    windows: [],
                    unavailable: { reason: "probeFailed" as const },
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await screen.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect
    .element(screen.getByText("Sign-in expired. Start again.", { exact: true }))
    .toBeVisible();
  await screen.getByRole("button", { name: "Start again" }).click();
  await expect.element(screen.getByText("Sign in with the same account.")).toBeVisible();
  const callbackUrl = "http://localhost:54545/callback?code=synthetic&state=synthetic-state";
  await screen.getByLabelText("Callback URL").fill(callbackUrl);
  await screen.getByRole("button", { name: "Finish sign-in" }).click();
  await expect.element(screen.getByText("Signed in", { exact: true })).toBeVisible();
  expect(mocks.execute).toHaveBeenLastCalledWith({
    environmentId,
    input: {
      sourceId,
      accountId: "expired.json",
      action: "complete",
      requestId: "synthetic-state",
      callbackUrl,
    },
  });
});
