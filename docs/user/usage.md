# Usage and limits

Open **Usage** (`mod+u`) and enable **Show in Usage** for each provider you want scanned under **Settings → Providers**. This allows reading local history and, for some providers, sign-in data. Costs estimate API prices and can differ from your bill. `/wrapped` shows your year.

Scanned history defaults to 92 days. Change `usageHistoryRetentionDays` in `userdata/settings.json`. Views cover up to 90 days.

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices and `accessRequests` for providers awaiting permission.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity can count the same Google account once per environment. **Use reset** spends banked Codex or Claude reset credits where supported.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

Expired hub logins stay visible as **Needs sign-in**. Choose **Sign in**, open the sign-in page, and use the same account. When prompted, paste the final callback URL and choose **Finish sign-in**, even if the callback page did not load; this also works with a remote hub. For a device-code sign-in, approve the displayed code and choose **Check sign-in**. Reauthentication requires permission to manage providers and a hub with the v8 targeted sign-in API. The existing account and its routing settings are preserved.

Turn on **Spend soonest reset first** for a hub to spend the account whose weekly quota resets soonest first, so usage is not lost at reset. After every usage check T3 Code rewrites each account's hub priority; the hub sends new conversations to the highest-priority account it can use, and the next one takes over when it runs out or cools down. A spent session window only takes an account out until it refills. Works with any `routing.strategy`; turn on `routing.session-affinity` to keep a conversation on one account. While on, T3 Code replaces any priorities set on the hub's accounts; turning it off or removing the hub resets them. If T3 Code stops, the last priorities stay in place.

Hub accounts on the Usage page show their current routing weight and priority. Save a manual override to keep it across refreshes, or choose **Automatic** to return the account to T3's policy. Zero weight excludes an account when the hub uses `weighted-round-robin`; higher priorities are selected before lower ones, and weights distribute traffic within a priority. Keep session affinity enabled to preserve conversations.

For balanced spending, set `balancedQuotaRouting: true` and `routeBySoonestReset: false` on the hub. This requires `weighted-round-robin`. New conversations are weighted by remaining allowance divided by time until its reset. Accounts with exhausted or unreadable quota are excluded. T3 clears an old quota cooldown only after a fresh usage check confirms that the account's reported session and weekly windows have room; other cooldowns remain intact.

Available Claude and Codex usage resets appear with each hub account. Review which allowance the reset refills before confirming redemption. A successful redemption refreshes the account and clears its hub quota cooldown. Only one T3 environment should manage a hub's routing.

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
