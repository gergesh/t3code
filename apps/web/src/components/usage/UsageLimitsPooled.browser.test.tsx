import { EnvironmentId, ProviderDriverKind, UsageLimitSourceId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import * as session from "../../state/session";
import { UsageLimitsSection } from "./UsageLimitsPooled";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  presentationsAtom: Symbol("presentationsWithProvidersAtom"),
  presentations: new Map<unknown, unknown>(),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsWithProvidersAtom: mocks.presentationsAtom },
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) =>
      atom === mocks.presentationsAtom
        ? mocks.presentations
        : (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest),
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.execute }));
vi.mock("../../state/session", { spy: true });

const checkedAt = "2026-10-25T16:00:00.000Z";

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
  mocks.presentations = presentations;
  await using screen = await render(
    <UsageLimitsSection now={Date.parse(checkedAt)} accessPrompts={[]} />,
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

it("edits hub weights, restores automatic routing, and confirms reset redemption", async () => {
  using _scope = vi.spyOn(session, "useEnvironmentScope").mockReturnValue(true);
  using _readScope = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
  mocks.execute.mockReset().mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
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
                  id: "account.json",
                  email: "synthetic@example.com",
                  driver: ProviderDriverKind.make("claudeAgent"),
                  routing: { weight: 1000, priority: 1, manual: true },
                  usageLimits: {
                    checkedAt,
                    windows: [],
                    resetCredits: {
                      availableCount: 1,
                      nextCreditId: "weekly_grant",
                      options: [
                        {
                          creditId: "weekly_grant",
                          label: "Weekly reset",
                          description: "Refills your weekly limit.",
                          availableCount: 1,
                        },
                      ],
                    },
                  },
                },
              ],
            },
          ],
        },
      },
    ],
  ]);
  mocks.presentations = presentations;
  await using screen = await render(
    <UsageLimitsSection now={Date.parse(checkedAt)} accessPrompts={[]} />,
  );
  await screen.getByLabelText("Weight", { exact: true }).fill("0");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(mocks.execute).toHaveBeenLastCalledWith({
    environmentId,
    input: { sourceId, accountId: "account.json", routing: { weight: 0, priority: 1 } },
  });
  await screen.getByRole("button", { name: "Automatic", exact: true }).click();
  expect(mocks.execute).toHaveBeenLastCalledWith({
    environmentId,
    input: { sourceId, accountId: "account.json", routing: null },
  });
  await screen.getByRole("button", { name: "Use", exact: true }).click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Use credit", exact: true })
    .click();
  expect(mocks.execute).toHaveBeenLastCalledWith({
    environmentId,
    input: { sourceId, accountId: "account.json", creditId: "weekly_grant" },
  });
  await expect.element(screen.getByText("Reset applied. Your windows have cleared.")).toBeVisible();
});
