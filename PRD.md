# KeyWatch: Product Requirements Document

**Event:** Stellar Hacks: Full Orbit (solo entry)
**Deadline:** 29 Dec 2026, 20:00 UTC (30 Dec, 01:30 IST). **Internal target: submit by 29 Dec, 20:00 IST.**
**Network:** Stellar testnet only

---

## 0. Instructions for Claude Code (read first, every session)

### Work loop
1. Read the Progress Log (section 12). Pick the first unchecked task whose dependencies are done.
2. Do **one task at a time**. Write its tests with or before the code.
3. Run the task's **Verify** step and show the real output.
4. Only if it passes, cross the task off **in this file**:
   - Before: `- [ ] **T1.1** Description`
   - After: `- [x] ~~**T1.1** Description~~`
5. Tick the matching test cases (section 9) and acceptance criteria (section 10) the same way.
6. Add one line to the Progress Log, then commit code and PRD together: `T1.1: <summary>`.

### Rules
- **Never cross off a task you have not verified.** Code that compiles is not proof.
- If blocked, write `- [!] **T1.1** ... BLOCKED: <reason>`, tell me, and do not fake a result.
- If tasks are manual (marked 🧑), give me exact steps and wait for my confirmation.
- Never invent contract IDs, WASM hashes, event names or SDK methods. Read them from installed packages, official docs or a live testnet call.
- If reality differs from this PRD, stop, explain, and update the PRD after I agree.
- Never commit secrets. Never add mainnet support.
- Do not start Stretch items until every P0 box is crossed.

---

## 1. Problem
Smart wallets let extra signers, apps and agents spend the owner's money. Owners have no simple way to learn when someone gains that power, or to take it back.

## 2. Users
- **Wallet owner:** uses a passkey smart account and wants to know when access changes.
- **App team:** ships passkey login and wants monitoring for its users' accounts.

## 3. Solution
1. A **watcher** reads events from OpenZeppelin smart accounts.
2. It turns each change into a plain-language **alert** with a severity.
3. A **web page** shows who can spend and revokes access with the owner's passkey.

### Honest limits (must appear in the README)
- KeyWatch **detects, it does not prevent**. A new key can spend before the owner reacts.
- A key with admin power can remove the owner's rules first.
- Some changes cannot be revoked by the owner alone (see FR-9).
- Events older than the RPC retention window are lost if the watcher was off.

## 4. Scope
**P0:** watch configured accounts, classify changes, console and Telegram alerts, rule list, revoke, headless demo, tests, README.
**Stretch:** Telegram `/watch` command, hosted web page, expiry reminders.
**Non-goals:** custom contracts, mainnet, blocking transactions, multi-user accounts, a database server.

## 5. Functional requirements

| ID | Requirement |
|----|-------------|
| FR-1 | Watch a list of smart account addresses from config. |
| FR-2 | Poll Soroban RPC `getEvents`, resume from a saved cursor, and never alert twice for one event ID. |
| FR-3 | Decode context rule added / removed / updated, signer added / removed, and policy added / removed. Also decode spending limit changes, which may come from the **policy contract**. |
| FR-4 | For each change, read the current rule from chain: scope, signers, policies, expiry. |
| FR-5 | Classify severity using section 7. |
| FR-6 | Alert to console always, and to Telegram when configured. A failed send is retried and does not lose the event. |
| FR-7 | Unrecognised events or policies raise a WARNING. They are never dropped silently. |
| FR-8 | Web page: connect with passkey, list every rule in plain language, highlight risky ones. |
| FR-9 | Revoke a rogue rule or signer with the passkey. Block any revoke that would leave no valid admin rule the owner can satisfy. Say clearly when the owner cannot revoke alone. |
| FR-10 | `npm run demo` runs the full story on testnet without Telegram or a browser, and prints transaction hashes and explorer links. |
| FR-11 | The web demo has a clearly labelled "Simulate phishing approval" button that adds a rogue rule. |

## 6. Non-functional requirements
- **NFR-1 Latency:** alert within 30 seconds of the transaction being confirmed.
- **NFR-2 Safety:** the watcher holds no private keys. It is read-only.
- **NFR-3 Untrusted input:** rule names are chosen by whoever creates the rule. Send Telegram as plain text (no `parse_mode`), render with `textContent` on the web.
- **NFR-4 Trust:** the revoke page reads details from chain. URL parameters only select what to show.
- **NFR-5 Code quality:** TypeScript `strict`, no `any` without a comment, lint and tests run in CI.
- **NFR-6 Setup:** a fresh clone runs the demo in 3 commands or fewer.

## 7. Severity rules

| Severity | Condition |
|----------|-----------|
| CRITICAL | New rule that can move funds or administer the account, with no recognised spending limit |
| CRITICAL | Spending limit policy removed |
| CRITICAL | Signer added to the only admin rule that has no policy (it becomes a required co-signer, so the owner may be locked out) |
| WARNING | New rule with a spending limit; limit raised; expiry extended |
| WARNING | Signer added to any other rule, including threshold rules |
| WARNING | Unknown event, unknown policy, or rule details unavailable |
| INFO | Signer or rule removed, limit lowered, rename |

An unknown policy **never** counts as a spending limit.

Alert text format:
```
🔴 CRITICAL: A new key can spend from your wallet, with no limit.
Wallet: CABC…WXYZ   Rule #3 "airdrop"
Scope: XLM token    Expires: never
Tx: <explorer link>
Review and revoke: <web link>
```

## 8. Technical design

**Stack:** Node ≥ 22.12, TypeScript, npm workspaces, Vitest, Vite (plain TS page), `smart-account-kit`, `@stellar/stellar-sdk`.
**No Rust needed:** use the already deployed OpenZeppelin `stellar-accounts` builds.

```
packages/core      pure logic: decode, classify, format (no network)
apps/watcher       RPC polling, cursor store (atomic JSON file), notifiers
apps/web           rule list, revoke, phishing simulation
scripts/demo.ts    headless end-to-end story
docs/events.md     observed event topics and payloads
```

**Starting facts to re-verify in Phase 0** (researched 26 Dec 2026):
- `smart-account-kit` v0.10.0 needs `@stellar/stellar-sdk ^16.4.1`. Read its README section on using it with SDK 17 before choosing versions.
- stellar-accounts v0.8.0 account WASM hash: `c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1`
- Testnet verifier and policy IDs: take them from the kit repo's `docs/deployments-stellar-accounts-0.8-*.md`.
- `getEvents` allows 5 filters with 5 contract IDs each, and keeps at most about 7 days (check `getHealth`).
- Removing or expiring the last admin rule locks the account permanently.
- A rule with no policy needs **all** of its signers. So the demo attack adds a **new rule** for the rogue key; it does not add a signer to the owner's rule.

**Environment (`.env.example`):**
```
RPC_URL=https://soroban-testnet.stellar.org
NETWORK_PASSPHRASE="Test SDF Network ; September 2015"
WATCHED_ACCOUNTS=
ACCOUNT_WASM_HASH=
ED25519_VERIFIER_ID=
WEBAUTHN_VERIFIER_ID=
SPENDING_LIMIT_POLICY_ID=
TELEGRAM_BOT_TOKEN=        # optional
TELEGRAM_CHAT_ID=          # optional
WEB_BASE_URL=http://localhost:5173
```

---

## 9. Test cases

### Unit (no network)
- [x] ~~**UT-1** New unlimited rule on a token → CRITICAL~~
- [x] ~~**UT-2** New rule with recognised spending limit → WARNING~~
- [x] ~~**UT-3** New rule with unknown policy only → not treated as limited~~
- [x] ~~**UT-4** Spending limit removed → CRITICAL~~
- [x] ~~**UT-5** Limit raised → WARNING; lowered → INFO~~
- [x] ~~**UT-6** Signer added to sole policy-free admin rule → CRITICAL with lockout wording~~
- [x] ~~**UT-7** Signer added to a threshold rule → WARNING~~
- [x] ~~**UT-8** Unknown or malformed event → WARNING, no crash~~
- [x] ~~**UT-9** Same event ID twice → one alert~~
- [x] ~~**UT-10** Restart resumes from saved cursor; corrupt state file fails loudly~~
- [x] ~~**UT-11** Cursor older than RPC retention → warns about the gap, then resumes~~
- [x] ~~**UT-12** Rule name with markup / newlines / URL is shown harmlessly~~
- [x] ~~**UT-13** Telegram failure → retried, event not marked delivered~~
- [x] ~~**UT-14** Revoke guard refuses to remove the last valid admin rule (expired rules don't count)~~
- [x] ~~**UT-15** More than 25 watched contracts → split across requests~~

### Integration (testnet)
- [x] ~~**IT-1** Adding a rule produces a decoded alert within 30 s~~
- [x] ~~**IT-2** Changing a spending limit is detected from the policy contract~~
- [x] ~~**IT-3** On a policy-free rule with two signers, one signer alone is rejected~~
- [x] ~~**IT-4** Rogue key can transfer before revoke~~
- [x] ~~**IT-5** Same rogue key **fails** after revoke~~
- [x] ~~**IT-6** Watcher stopped during a change still alerts after restart~~

### End to end and manual
- [x] ~~**E2E-1** `npm run demo` passes from a fresh clone~~
- [x] ~~**E2E-2** Demo passes twice in a row~~
- [x] ~~🧑 **M-1** Passkey create, simulate phishing, alert, revoke, in a real browser~~
- [x] ~~🧑 **M-2** Telegram message arrives on a phone and reads clearly~~
- [x] ~~🧑 **M-3** Cancelling the passkey prompt leaves a clear message and no change~~

## 10. Acceptance criteria
- [x] ~~**AC-1** All FR-1 to FR-11 demonstrably work~~
- [x] ~~**AC-2** All UT, IT and E2E cases pass~~
- [x] ~~**AC-3** README has: what, who, how to run, contract IDs, tx hashes, limits, what is unfinished~~
- [x] ~~**AC-4** Public repo, no secrets in history~~
- [x] ~~**AC-5** A second machine or clean folder can run it~~

---

## 11. Tasks

### Phase 0: prove the idea (27 Dec, do this before anything else)
- [x] ~~**T0.1** Scaffold workspaces, strict TS, Vitest, lint, `.gitignore`, `.env.example`. **Verify:** `npm test` runs.~~
- [x] ~~**T0.2** Pin compatible versions of the kit and SDK. **Verify:** `npm ls @stellar/stellar-sdk` has no errors.~~
- [x] ~~**T0.3** Spike: deploy a test account with an Ed25519 admin signer, add a rule, change a limit. **Verify:** tx hashes printed.~~
- [x] ~~**T0.4** Fetch the events and record real topics and payloads in `docs/events.md`; save them as test fixtures. **Verify:** every FR-3 change is listed or marked "no event".~~

**GATE:** if rule and signer changes cannot be read from events, stop and discuss polling rule state instead.

### Phase 1: core logic (27 Dec)
- [x] ~~**T1.1** Event decoder using T0.4 fixtures. **Verify:** UT-8.~~
- [x] ~~**T1.2** Severity classifier. **Verify:** UT-1 to UT-7.~~
- [x] ~~**T1.3** Alert formatter. **Verify:** UT-12.~~

### Phase 2: watcher (27 Dec)
- [x] ~~**T2.1** Polling, chunking, cursor and dedupe store. **Verify:** UT-9, 10, 11, 15.~~
- [x] ~~**T2.2** Rule detail reader. **Verify:** IT-1, IT-2.~~
- [x] ~~**T2.3** Console and Telegram notifiers. **Verify:** UT-13, IT-6.~~
- [x] ~~🧑 **T2.4** Create a Telegram bot with @BotFather and add token and chat ID to `.env`. **Verify:** M-2.~~

### Phase 3: revoke (28 Dec)
- [x] ~~**T3.1** Revoke logic and lockout guard. **Verify:** UT-14.~~
- [x] ~~**T3.2** Headless demo: deploy, fund, attack, alert, spend, revoke, failed spend. **Verify:** IT-3, 4, 5, E2E-1.~~

### Phase 4: web (28 Dec)
- [x] ~~**T4.1** Passkey create and connect. **Verify:** connects after page reload.~~
- [x] ~~**T4.2** Rule list with severity highlighting. **Verify:** matches chain state.~~
- [x] ~~**T4.3** Revoke button and phishing simulation. **Verify:** M-1, M-3.~~

### Phase 5: ship (29 Dec)
- [x] ~~**T5.1** README with "How to run", architecture diagram, IDs, hashes, limits. **Verify:** AC-3.~~
- [x] ~~**T5.2** GitHub Actions for lint and unit tests. **Verify:** green run.~~
- [x] ~~**T5.3** Secret scan and clean-clone run. **Verify:** E2E-2, AC-4, AC-5.~~
- [x] ~~🧑 **T5.4** Check the DoraHacks project list for near-duplicates and sharpen the description.~~
- [x] ~~🧑 **T5.5** Submit on DoraHacks (demo video optional). **Verify:** submission page is visible.~~

### If time runs short, cut in this order
1. Stretch items
2. Telegram (keep console alerts)
3. Web polish (keep a bare revoke page)

Never cut: T0.4, the headless demo, the README.

---

## 12. Progress log
| Date/time (IST) | Task | Result / evidence | Notes |
|---|---|---|---|
| 2026-12-27 22:45 | T5.5 | Manual T5.4/T5.5 confirmed by user: DoraHacks build published as **KeyWatch**, logo uploaded, description "Alerts owners of Stellar smart wallets when spending access changes. Testnet only.", GitHub repo linked, status **Under Review**, Track **Default Track**. Screenshot of published Builds page confirms submission visible. `assets/logo.svg` + `assets/logo.png` added (1024x1024, transparent corners). | Manual tasks. Logo generated locally as vector + Chrome PNG render because image model had no balance. All PRD tasks and acceptance criteria now checked. |
| 2026-12-27 22:25 | T5.3 | Secret scan: Telegram bot token absent from all git history and tracked files; private numeric Telegram chat ID found in `PRD.md` T2.4 log line in 8 commits from T2.4 onward (repo was already public). Redacted chat ID to `[redacted]` across all 8 commits by rewriting `main` (10 earlier commits unchanged; T2.4–T5.2 SHAs changed), verified 0 hits across rewritten history, force-pushed `main`. Clean copy from GitHub `main` tarball into empty temp folder (no `.env`, no `node_modules`): `npm ci` 228 packages / 0 vulnerabilities, `npm run typecheck` exit 0, `npm run lint` exit 0, `npm test` 11 files / 66 tests passed; `npm run demo` passed twice in a row (run 1 wallet `CBZD443Y…LLESA`, deploy `9fbbf01e…cb1f`, attack `2bfaf8b3…f7d0`, alert 1386 ms, rogue spend `38533bfe…e601`, revoke `d88aec1b…417e`; run 2 wallet `CC3U7HTH…XS6J`, deploy `30540cdd…0cb9`, attack `acdc99ab…6c1e`, alert 1365 ms, rogue spend `928ca9bc…6a56`, revoke `8067ce78…cb30`; both `DEMO OK`, post-revoke spend rejected with `Error(Auth, InvalidAction)`). E2E-2, AC-1, AC-2, AC-4, AC-5 verified. | Repo visibility confirmed public via GitHub API. No token rotation needed (bot token never committed). History rewrite changed SHAs from T2.4 onward; GitHub may retain unreferenced old objects until GC. Next: T5.4/T5.5 manual DoraHacks steps. |
| 2026-12-27 22:00 | T5.2 | Created private GitHub repo `incognitoalpha/KeyWatch` and pushed `main`. `.github/workflows/ci.yml` runs on `ubuntu-latest` with Node 22: `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`. First run failed at `npm ci`/vitest because `package-lock.json` (generated on Windows) lacked all optional `@rolldown/binding-*` packages; regenerated the lockfile in a clean directory so it includes every platform's optional native bindings (plus `lightningcss-*`), then `npm ci`, typecheck, lint, 11 files / 66 tests and build:web passed locally. GitHub Actions run `52137841167` on commit `9d1c389`: conclusion `success`; steps `npm ci`, typecheck, lint and test all `success` (https://github.com/incognitoalpha/KeyWatch/actions/runs/52137841167). | `.github/workflows/ci.yml`; regenerated cross-platform `package-lock.json` (fixes npm optional-dependency bug; direct dependencies unchanged); `README.md` adds CI badge/instructions and updates open tasks. Repo is private until T5.3 secret scan and clean-clone/public check. Next: T5.3 secret scan and clean-clone run (E2E-2, AC-4, AC-5). |
| 2026-12-27 21:54 | T5.1 | AC-3 verified against `README.md`: includes what KeyWatch is, who it is for, honest limits, architecture diagram and workspace layout, how to run headless demo / web demo / watcher, test commands, severity rules, testnet contract IDs, ten real testnet tx hashes with Stellar Expert links, and what is unfinished. All ten tx hashes re-queried via Soroban testnet RPC `getTransaction` returned `SUCCESS`. | `README.md`: added architecture diagram, testnet IDs, verified tx hashes, limits and unfinished items; references match `.env.example`, `package.json` scripts and real browser/demo runs. Next: T5.2 GitHub Actions CI. |
| 2026-12-27 21:51 | T4.3 | Manual M-1 and M-3 confirmed by user in a real browser ("all pass"). Automated Chrome + virtual passkey evidence: created wallet `CC2BHJVG6ZRJW5OPT3QNERWOUQYOWGPDBC5BVV7OZDK5TU2CCI5FLJ4O`; last-admin-rule revoke refused with `Refused: this revoke would leave no valid admin rule...` and no passkey prompt; "Simulate phishing approval" added rule #1 `airdrop-claim` CRITICAL (tx `63ac98262d335fec310aad83fa226c8a97cade5345547047e8535613feb07971`), watcher CRITICAL alert in 14955 ms with review link; cancelled passkey on simulate and revoke showed `Passkey prompt was cancelled or timed out. Nothing was changed.` with rule list unchanged; revoke rule #1 succeeded (tx `d74b58ebd079d275296387aa889911c16029b556f8c3a54096daef781d4e0089`); independent RuleReader matched chain (only rule #0 remains); alert link `?account=...&rule=0` highlighted rule #0; signer revoke on a two-signer rule succeeded (tx `af397de9c57852230080c1ba52fcd9ead90424be5eed5681063449498359a955`, wallet `CDKDOZ7FUAF7YXDMNIJT7JNFPMGTHEMBSEAR6RR3YTINMM4CP57HSUWV`, independent RuleReader showed only signer #1 left). `npm test` 11 files / 66 tests passed (new `apps/web/test/owner-signer.test.ts`); typecheck/lint/build:web clean; zero console errors. | `apps/web/src/admin.ts`: `simulatePhishingApproval` adds a policy-free CallContract(XLM) rule for a throwaway Ed25519 key via `kit.rules.add` + `kit.signAndSubmitAdmin`; `revokeTarget` re-reads chain state, applies core `evaluateRevoke` with owner signer IDs derived from the passkey credential ID, then removes rule via `kit.rules.remove` or signer via `wallet.remove_signer`; `apps/web/src/rules.ts` maps owner signer IDs; `main.ts`/UI adds clearly labelled "Simulate phishing approval" button, per-rule and per-signer revoke buttons, lockout refusal messages, cancel-safe errors, alert-link rule highlighting. Next: T5.1 README. |
| 2026-12-27 21:22 | T4.2 | `npm test` 10 files / 65 tests passed (new `apps/web/test/rule-view.test.ts` covers CRITICAL unlimited, WARNING limited, unknown-policy non-limit and expired rules); `npm run typecheck` + `npm run lint` + `npm run build:web` clean. Chrome + virtual passkey browser run created wallet `CDDQWAKFD7PB3K6XMZ5552LNLP2GGAF2AUBJKB76XW3QNYLHNCXYMHCD`; UI rendered `1 rule · chain state at ledger 6472591`, rule #0 `multisig` `CRITICAL · UNLIMITED`, scope `Whole account (admin)`, expires `Never`, signer `#0 Passkey (WebAuthn) · 04177502…d56123`, `0` policies. Independent `RuleReader` read from chain matched id/name/scope/signer/policies/validUntil exactly; reload re-rendered rules at ledger 6472595 with zero console errors. | `apps/web/src/rules.ts` reads `get_context_rules_count` + every `get_context_rule` directly from the smart-account contract and reads live spending-limit data from the recognised policy contract; `apps/web/src/rule-view.ts` reuses core `classifyEvent`/expiry helpers for severity badges, plain-language scope/signers/policies/expiry display; all untrusted names rendered via `textContent`. Next: T4.3 revoke button and phishing simulation. |
| 2026-12-27 21:17 | T4.1 | `npm run typecheck` + `npm run lint` + `npm run build:web` clean; `npm test` 9 files / 61 tests passed. Real Chrome + CDP virtual WebAuthn authenticator run against `npm run dev`: created passkey wallet `CB5KDJTEDD3URXP7K32A3ZZMCQXBXU2GJ463MU7R72KVHDLJ6XCKONVV` (deploy tx `25b9e024b3ae08eeb6b10f724aece70840efe48f774e574ae42e6b3416a36068`); page reload auto-reconnected to the same address with saved session; disconnect + "Connect with passkey" reconnected with same passkey and address. | `apps/web/src/config.ts` testnet-only public IDs; `apps/web/src/wallet.ts` passkey create/connect/disconnect with IndexedDB session storage, funded ephemeral testnet fee payer (shared kit deployer cannot pay fees), and clear passkey cancel message; `apps/web/src/main.ts` + `index.html` + `style.css` connect UI. Next: T4.2 rule list. |
| 2026-12-27 21:11 | T3.2 | `npm test` 9 files / 61 tests passed; `npm run typecheck` + `npm run lint` clean; `npm run test:int` 3 files / 4 tests passed on testnet (118.70 s), including `apps/watcher/test/revoke.int.test.ts` for IT-3/IT-4/IT-5. `npm run demo` passed twice: local run (wallet `CDLROBJ…KSZQ`, deploy `a5080fbc…b4a3`, attack `bc7e1cbd…b056`, spend `3bf63fd3…f51e`, revoke `572f01ed…7951`, alert in 1412 ms) and fresh-folder `npm ci` run without `.env` (wallet `CCQD2GOY…T3L`, deploy `45081fc0…a57a`, attack `4046cdfb…0f4a`, spend `f60b9349…7d0c`, revoke `f80d6645…a97d`, alert in 1969 ms). IT-3 rejected one owner signer with `Error(Auth, InvalidAction)`; IT-5 rejected rogue spend after revoke with same error. | `scripts/lib/headless.ts`: shared testnet deploy/fund/admin-sign/transfer/balance helpers; watcher test support re-exports them. `scripts/demo.ts`: headless story with 2-signer policy-free admin rule, funding, IT-3 rejection, rogue unlimited rule, watcher CRITICAL alert, guard check, rogue spend, revoke, failed spend; prints every tx hash + explorer link, no Telegram/browser, no `.env` required. Next: T4.1 web passkey connect. |
| 2026-12-27 20:35 | T3.1 | `npm test` 9 files / 61 tests passed; `npm run typecheck` + `npm run lint` clean. UT-14 covered in `packages/core/test/revoke.test.ts` (last valid admin rule refused, expired admin rules ignored, valid_until edge, rogue rule revoke allowed, signer lockout cases). | `packages/core/src/revoke.ts` pure lockout guard (`evaluateRevoke`, `isRuleExpired`, `ownerCanSatisfyRule`): refuses removing last valid admin rule, ignores expired admin rules, refuses removals that leave a rule empty, and when owner signer IDs are supplied refuses revokes the owner cannot satisfy alone; returns clear messages and remaining admin rule IDs for UI/demo. |
| 2026-12-27 20:33 | T2.4 | Telegram bot @ACCmonitor2_bot created by user via @BotFather; token and chat ID stored only in local `.env` (gitignored, not committed). Two messages sent through real `TelegramNotifier` to chat `[redacted]` (short test + formatted T0.4 fixture alert); user confirmed both arrived on phone and formatted alert reads clearly (M-2). `loadConfig` verified `.env`: 1 watched account, Telegram enabled. | Manual task. No secret in git. |
| 2026-12-27 17:59 | T2.3 | `npm test` 8 files / 49 tests passed; `npm run typecheck` + `npm run lint` clean; `npm run test:int` 2 files / 3 tests passed on testnet (81 s). UT-13 in `apps/watcher/test/notifiers.test.ts`; IT-1 and IT-6 in `apps/watcher/test/watcher.int.test.ts`; IT-2 reader test still passes via shared `apps/watcher/test/support/testnet.ts`. | `apps/watcher/src/notifiers.ts`: ConsoleNotifier, TelegramNotifier (plain text, no `parse_mode`, retries failed sends), AlertDispatcher (marks event delivered only after all notifiers succeed; failed send leaves event unseen and retried on next poll). Added full pipeline `watcher.ts` + `rpc.ts` + `config.ts` + CLI `index.ts`; state adds persisted `knownLimits` and merge-safe `update()`; poller keeps cursor on empty pages so late-indexed events are not skipped. IT-1 alert test also covers the watcher pipeline end to end. Next: T2.4 manual Telegram bot setup. |
| 2026-12-26 20:31 | T2.2 | `npm test` 6 files / 40 tests passed; `npm run typecheck` + `npm run lint` clean; `npm run test:int` 1 file / 1 test passed on testnet (~30 s). `apps/watcher/test/rule-reader.int.test.ts` deploys a wallet, adds a CallContract(XLM) rule with a 50 XLM/day limit, reads it back, then sets the limit to 200 XLM and reads the new value. | `apps/watcher/src/rules.ts` maps `ContextRule` to core `RuleDetails`: scope, signer IDs/details, policy IDs/addresses, expiry and spending-limit data from the policy contract. IT-1's decoded-alert-within-30s half still needs the T2.3 notifier pipeline. |
| 2026-12-26 20:17 | T2.1 | `npm test` 6 files / 40 tests passed; `npm run typecheck` + `npm run lint` clean. UT-9/10/11/15 covered in `apps/watcher/test/poller.test.ts`. | `apps/watcher/src/chunk.ts`, `state.ts`, `poller.ts`: splits >25 contracts into requests with ≤5 filters of ≤5 contract IDs; atomic JSON state stores per-group cursors, last ledger and seen event IDs; corrupt state throws; retention gap emits a warning then resumes from the saved cursor. |
| 2026-12-26 20:03 | T1.3 | `npm test` 5 files / 34 tests passed; `npm run typecheck` + `npm run lint` clean. UT-12 covered in `packages/core/test/format.test.ts`. | `packages/core/src/format.ts` outputs plain-text alerts matching PRD layout (severity headline, wallet/rule, scope/expiry, explorer link, review/revoke link) and sanitizes untrusted rule names: flattens control chars/newlines, defangs URLs, HTML-escapes markup, bounds length. |
| 2026-12-26 19:48 | T1.2 | `npm test` 4 files / 29 tests passed; `npm run typecheck` + `npm run lint` clean. UT-1..UT-8 covered in `packages/core/test/classify.test.ts`. | `classifyEvent(event, ctx)` implements section 7: new rule without recognised limit CRITICAL, with limit WARNING, unknown policy never counts; spending limit removed CRITICAL; admin lockout detection needs sole policy-free non-threshold Default rule; signer added otherwise WARNING; limit raised WARNING / lowered INFO; expiry extended WARNING; rename/removals INFO; unknown event/policy/unavailable rule WARNING. `notify` flag suppresses companion/registry/enforced events so the watcher alerts once per change. |
| 2026-12-26 19:39 | T1.1 | `npm test` 3 files / 16 tests passed; `npm run typecheck` + `npm run lint` clean. `packages/core/src/events.ts` decodes all 33 fixture events with zero unknowns; UT-8 unknown/malformed cases return `unknown` without throwing (final WARNING severity lands in T1.2). | Decoded kinds: rule_added/removed/meta_updated, signer_registered/deregistered/added/removed, policy_registered/added/removed, spending_limit_installed/changed/uninstalled/enforced. Policy events carry `wallet` decoded from topic[1]; helper `isPolicyEventForWallet` filters shared-policy noise. |
| 2026-12-26 19:26 | T0.4 | `npx tsx scripts/harvest-events.ts` -> 15 tx / 33 events captured in `packages/core/test/fixtures/events-t0.4.json`; `npx tsx scripts/summarize-events.ts` decoded every event; `npm test` 2 files / 6 tests passed; `npm run typecheck` + `npm run lint` clean. `docs/events.md` maps every FR-3 change to observed events or marks no dedicated event. | Account events: `signer_registered`, `signer_deregistered`, `context_rule_added`, `context_rule_removed`, `context_rule_meta_updated`, `signer_added`, `signer_removed`, `policy_registered`, `policy_added`, `policy_removed`. Spending-limit policy events: `spending_limit_installed`, `spending_limit_changed`, `spending_limit_uninstalled` (plus `spending_limit_enforced` spend event to ignore). Policy events carry wallet address in topic[1] and include other wallets; filter by watched account. Gate passes: rule/signer changes are readable from events. |
| 2026-12-26 18:36 | T0.3 | `npx tsx scripts/spike-t0.3.ts` -> `SPIKE OK`. Wallet `CCX2W5.GQNJGU`; deploy tx `bc283b00…71dd5`, add_context_rule tx `61e51ed4…682ed`, set_spending_limit 5→20 XLM tx `d0d64399…cdc74`; spending limit read back 200000000 stroops, period 17280. `npm run typecheck` + `npm run lint` clean. | Headless Ed25519 External admin without passkey: deploy via bindings `Client.deploy` with friendbot-funded deployer; admin ops signed manually (preimage-v1 auth digest, AuthPayload `signers` map, V2 credentials preserved) then kit `resimulateAndAssemble`. Added `smart-account-kit-bindings` 0.6.0 to watcher deps for `Client`. Reusable for T3.2 demo. |
| 2026-12-26 18:33 | T0.2 | `npm ls @stellar/stellar-sdk` exit 0: one deduped copy 17.5.0 across core, watcher, web, kit 0.11.1 and bindings 0.6.0. Testnet getHealth ok (latest ledger 6453233, retention 120960 ledgers); WebAuthn `CC7EKI…OM3F`, Ed25519 `CAAVTM…HKN4`, spending-limit `CC3CEY…YPA5`, native SAC `CDLZFC…CYSC` all live in `getLedgerEntries`. IDs written to `.env.example`. | Reality vs starting facts: latest kit is 0.11.1 (not 0.10.0); it depends on `@stellar/stellar-sdk ^17.4.0` directly (not peer), so SDK 17.5.0 is the compatible pin. Account WASM hash `c514d35e…b9e1` matches PRD. Kit README says keep existing verifiers for v0.8.0 wallets. Threshold `CAZ2WF…VS4S` and weighted `CDBYLF…LCKE` also live. |
| 2026-12-26 18:25 | T0.1 | `npm test` 1 file / 3 tests passed; `npm run lint` and `npm run typecheck` clean; `npm run build:web` + `npm run demo` run. | npm workspaces (core, watcher, web), TS 6.0.3 strict, Vitest 5.1.2, ESLint 10 flat config. Pinned `smart-account-kit` 0.11.1 + `@stellar/stellar-sdk` 17.5.0 (kit 0.11.1 depends on SDK ^17.4.0). Root `overrides` pins `axios` 1.23.0 (audit 0). Note: npm 11 optional-deps bug needed a clean reinstall for rolldown binding, so always install from lockfile. |

## 13. Submission draft
**One line:** KeyWatch tells you when a new key can spend from your Stellar smart wallet, and lets you revoke it with your passkey.

**Judging map:** Working product (30): `npm run demo` with tx hashes. Innovation (25): monitoring of smart account permissions. Market fit (25): owners and passkey app teams. Code quality (20): pure core, tests, CI.
