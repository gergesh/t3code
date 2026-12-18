import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceAccount } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  collectHubAccountControls,
  collectHubAccountsNeedingSignIn,
} from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { HubAccountRoutingForm } from "./HubAccountControls";
import { HubAccountReauthView } from "./HubAccountReauth";
import { type HubAccountAuthExecute, useHubAccountAuthFlow } from "./useHubAccountAuth";
import { type HubAccountRoutingExecute, useHubAccountRoutingFlow } from "./useHubAccountRouting";

const checkedAt = "2026-10-25T16:00:00.000Z";
const environmentId = EnvironmentId.make("remote");
const sourceId = UsageLimitSourceId.make("hub");

function presentations(account: UsageLimitSourceAccount) {
  return new Map([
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
              accounts: [account],
            },
          ],
        },
      },
    ],
  ]);
}

type SignInAccount = ReturnType<typeof collectHubAccountsNeedingSignIn>[number];
type RoutingTarget = ReturnType<typeof collectHubAccountControls>[number];

function SignIn(props: { account: SignInAccount; execute: HubAccountAuthExecute }) {
  const auth = useHubAccountAuthFlow(props.account, true, props.execute);
  return <HubAccountReauthView account={props.account} auth={auth} />;
}

function Routing(props: { target: RoutingTarget; execute: HubAccountRoutingExecute }) {
  const state = useHubAccountRoutingFlow(props.target, true, props.execute);
  return <HubAccountRoutingForm target={props.target} state={state} />;
}

it("lets a remote hub account retry a failed sign-in and submit its callback", async () => {
  const waiting = {
    requestId: "synthetic-state",
    status: "waiting" as const,
    authorizationUrl: "https://claude.ai/oauth/authorize",
    needsCallback: true,
  };
  const execute = vi
    .fn<HubAccountAuthExecute>()
    .mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Sign-in expired. Start again."))),
    )
    .mockResolvedValueOnce(AsyncResult.success(waiting))
    .mockResolvedValueOnce(AsyncResult.success({ ...waiting, status: "success" as const }));
  const [account] = collectHubAccountsNeedingSignIn(
    presentations({
      id: "expired.json",
      email: "sample@example.com",
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "needsSignIn", canReauthenticate: true },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    }),
  );
  if (!account) throw new Error("The account needing sign-in was not collected.");
  await using screen = await render(<SignIn account={account} execute={execute} />);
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
  expect(execute).toHaveBeenLastCalledWith({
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

it("edits hub weights and restores automatic routing", async () => {
  const execute = vi.fn<HubAccountRoutingExecute>().mockResolvedValue(AsyncResult.success(null));
  const [target] = collectHubAccountControls(
    presentations({
      id: "account.json",
      email: "synthetic@example.com",
      driver: ProviderDriverKind.make("claudeAgent"),
      routing: { weight: 1000, priority: 1, manual: true },
      usageLimits: { checkedAt, windows: [] },
    }),
  );
  if (!target) throw new Error("The hub account was not collected.");
  await using screen = await render(<Routing target={target} execute={execute} />);
  await screen.getByLabelText("Weight", { exact: true }).fill("0");
  await screen.getByRole("button", { name: "Save", exact: true }).click();
  expect(execute).toHaveBeenLastCalledWith({
    environmentId,
    input: { sourceId, accountId: "account.json", routing: { weight: 0, priority: 1 } },
  });
  await screen.getByRole("button", { name: "Automatic", exact: true }).click();
  expect(execute).toHaveBeenLastCalledWith({
    environmentId,
    input: { sourceId, accountId: "account.json", routing: null },
  });
});
