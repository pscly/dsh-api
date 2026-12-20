# AI Gateway · dsh-apis

[中文](README.md) · English · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/pscly/dsh-api/issues)

Connect a **New API** account to DeepSeek Harness. Use the author's optional [SVP AI](https://ai.svpai.net) service or your own New API deployment. The plugin reuses or creates a token named `dsh`, loads your model list and shows the site's prices, quota and usage.

**The package is `dsh-apis` with a final s.** The repository is named `dsh-api`. For sub2api accounts use [dsh-sub2api](https://github.com/pscly/dsh-sub2api).

```sh
dsh plugin --profile web add dsh-apis@latest
```

Replace `web` with your active profile. Restart its DSH process after installing or upgrading, then open **Settings → AI 网关**. Check the version under diagnostics. The current release is 0.3.33.

**Reload every open DSH tab after upgrading.** An older tab may be unable to submit an action because it lacks the current sign-in identifier. If asked to refresh the panel, check which account is active. If a payment, redemption or key change was interrupted, verify the result on the original account before trying again.

**Which model is active?** Check the name in the composer. DSH may save the default for new conversations a little later. Open panels follow that change. Selecting a model sends no test message. Verify the model and site pricing before sending a message.

On a phone, open the sidebar and tap **AI 网关** near the bottom. You can also open **Settings** from the bottom account menu and swipe the top row of tabs to the left.

**Changing accounts?** Wait for active tools and replies to finish. Switching the login, key or site during a DSH turn stops the automatic follow-up on supported hosts. Earlier requests may still be billed. Refresh other tabs, confirm the active account and start a new conversation to avoid sending previous messages. Use separate DSH profiles for independent logins.

Run `dsh plugin --profile web list dsh-apis dsh-sub2api --depth 0` on an existing profile to check the installed versions. If the panel shows a different version, check which device, profile and running DSH process you are connected to.

**Multiple profiles on one machine?** You can inspect the [offline version checker](https://github.com/pscly/dsh-sub2api/blob/main/scripts/check-dsh-versions.mjs), save the raw file and run `node check-dsh-versions.mjs` with Node 22+. It reads local package manifests under `DSH_HOME/profiles` (default `~/.dsh/profiles`) without loading plugins or contacting a site. Profile names are hidden unless you add `--show-names`. Look for `legacy` first (before probe removal), then `titles` (earlier title defaults), `picker` (a stale chat model list after top-up), `logout` (earlier sign-out handling), `account` (stale tabs can mix up usage after an account switch), `timeout` (a partial response can leave the panel waiting) and `pricing` (prices may be missing after a top-up). `view` means a tab may keep displaying the previous account after a new sign-in. `baseline` checks the installed version only. Check `other`, `unverified` and `incomplete` manually. Repeat on each device and restart DSH.

**Still on an older version?** Some DSH installations use pnpm with a 24-hour release age check. During that window `@latest` may select the previous version. Keep the check enabled and retry after the waiting period. See the [latest release](https://github.com/pscly/dsh-api/releases/latest) for the version and package checksum. If you see `ERR_PNPM_NO_MATCHING_VERSION`, check whether your package mirror lists that version. Keep your plugin and account in place.

To pin this release, verify the release and checksum, then run `dsh plugin --profile web add dsh-apis@0.3.33 --save-exact`. Specify the next version explicitly on future upgrades.

An upgrade can require a fresh sign-in if local records cannot confirm which site owns the old session. Check the domain and use your existing account. You do not need to register or pay again.

## First conversation

1. You can [review SVP AI models and prices](https://ai.svpai.net/pricing) before signing up. Select SVP AI or enter the root URL of your own site. Check the address before entering credentials. The selected site receives your sign-in and chat requests. No site is selected by default.
2. Register on that website if necessary. Complete its verification and agreements there. Sign in separately in the plugin. The plugin does not store the password.
3. Check the token group, remaining quota and pricing. Some sites deny access to the catalogue until an account has credit. Redeem a code or open the site wallet only if needed, then refresh after delivery. After redeeming a code, use **去选模型** to open the catalogue.
4. Choose a visible model. Check the site and pricing, then select **确认并回到对话**. This switches the current chat without sending a message. If the action is unavailable, choose a model under `newapi` in the chat composer.

**Which chats change?** On the DSH versions tested, both the plugin switch and the native composer also remember your choice for new chats. Use the separate default action to change future conversations only.

**Paid but the composer still shows no models?** Some sites withhold the catalogue at zero balance. After redemption or a change to a positive balance, the plugin checks a missing catalogue once, without sending a test chat. Return to the panel and refresh your balance after paying on the website. If the list is unavailable, refresh models again later. Do not pay twice. On small screens, close settings and the sidebar. If the composer already shows a model, tap its name, then **模型** to see the list.

![Model selection and rates using a simulated site](https://cdn.jsdelivr.net/npm/dsh-apis@0.3.30/assets/screenshots/models.png)

This example uses a simulated site. Models, pricing and balances vary. [Open the screenshot](https://github.com/pscly/dsh-api/blob/main/assets/screenshots/models.png)

## Charges and records

Sign-in, synchronisation and diagnostics read management endpoints or the model list. They send no inference probes. By default this provider handles DSH session titles locally and does not retry disconnected chat requests. A server can still charge for an interrupted request. Check usage before resending.

Actual conversations, follow-up model calls after tools and host compaction can incur separate charges. Enabling `billableSessionTitles` or automatic retries can add requests. Model prices are estimates that may include a token or account group ratio. A base price alone cannot predict the final debit. The site's usage log can include other clients and can lag behind the balance.

**If the offline check reports `legacy`**, stop the old process first. Versions 0.2.0 through 0.3.24 had a manual probe that could incur charges. Scheduled probing was off by default. With `healthProbe` enabled, the old process checked every 30 minutes. Versions 0.3.23 and 0.3.24 added a 72-hour cache. Manual checks could still bypass it. A version number alone cannot establish the cause of a charge. Avoid running an old version to reproduce a charge.

Automatic probes were removed in 0.3.25. Upgrade **every** device and restart old processes, especially those running 0.3.24 or earlier. When reporting an unexpected debit, include the timestamp and zone, model, token counts and amount. Keep credentials, email addresses, payment links and complete statements private.

**Several models in a minute?** Open **用量**. The panel checks up to 30 visible records and highlights the latest minute with non-streaming usage across at least eight distinct models. Other clients can appear here. This sample cannot identify the source or establish a full charge. Refresh older tabs after switching accounts.

**Check usage after a timeout.** Automatic retries are off by default. Even with `retries` enabled, the plugin stops on recognized cancellations, timeouts and HTTP 408, 504 or 524. Other failures such as HTTP 429 and 502 may still trigger an opted-in retry before the first output. The site may have processed the original request and may charge for another attempt.

**Compare this DSH process with your bill.** In usage history, expand up to eight completed attempts for the current account. Compare the local time and model with the site's records. A tool result, context compaction, automatic review or timeline report can trigger another request. Unknown purposes are grouped under Other. An attempt can fail, stop early or be retried. Only the site can confirm a charge. These local records reset on a restart or account change.

**More than one charge for one message?** A model may ask to read a file and answer after the tool returns. [Check the local steps and token counts](https://github.com/pscly/dsh-sub2api/blob/main/scripts/check-dsh-turn.md#check-one-conversation-offline) against site usage. Keep your original conversation file private.

## Troubleshooting

**The balance changed but prices are missing.** Starting in 0.3.32, a newly unlocked model list waits for the site’s pricing and capability data. If prices are missing or marked as older, refresh the catalog or check the site. A model can still incur charges without a displayed price. Do not pay or redeem again after the balance has increased.

Since 0.3.31, the panel request deadline includes reading the response body. If sign-in, redemption or a token change times out, refresh and check the site before repeating it. The operation may already have completed.

| Symptom | Check |
|---|---|
| Settings panel missing | Confirm the exact package name, active profile and restarted DSH process. Use the DSH plugin installer. |
| Additional verification required | Keep account protection enabled. Check the website's authentication requirements. |
| Empty list or 401 | Inspect quota, token and group permissions. A listed model may still be unavailable upstream. |
| DSH 403 | Open the authenticated DSH page. A reverse proxy must preserve the expected host, protocol and authentication. |
| Usage missing | Confirm account, site and time range. Retry after the site updates its logs. An unavailable log does not mean zero usage. |
| Switching sites | Finish active tasks first. Switching clears the old site login and catalogue for this profile. A URL pinned in configuration must be changed there. |

## Deployment

The package declares Node `>=22` and DSH `>=0.2.2-rc.1 <0.3.0`. The DSH version you install can require newer Node. Web profiles were checked on 0.2.2-rc.1, 0.2.2-rc.5, 0.2.3-alpha.4, 0.3.0-rc.1, 0.3.0-rc.2 and 0.3.0-rc.3. The site must support New API access tokens, refresh cookies and token management. A standalone OpenAI-compatible endpoint or a legacy cookie-only login is insufficient.

To pin a self-hosted site, merge the following entry into your profile's `cordis.patch.yml`. Keep secrets out of this file.

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://relay.example.com"
    keyName: "dsh"
    retries: 0
    billableSessionTitles: false
    autoDefaultModel: false
```

Management calls use `controlTimeoutMs` (12000). The model request and idle limits are `requestTimeoutMs` and `streamIdleTimeoutMs` (300000 each). All values are in milliseconds.

[Security](docs/security.md) · [Endpoints](docs/endpoints.md) · [Development](DEVELOPMENT.md) · [Gateway interface](docs/gateway-plugging.md) · [GPL-3.0-only](LICENSE)
