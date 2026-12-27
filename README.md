# KeyWatch

[![CI](https://github.com/incognitoalpha/KeyWatch/actions/workflows/ci.yml/badge.svg)](https://github.com/incognitoalpha/KeyWatch/actions/workflows/ci.yml)

KeyWatch alerts owners of Stellar smart wallets when spending access changes, and lets them revoke risky keys with their passkey.

**Stellar testnet only.** There is no mainnet support. Do not use with real funds.

## What it is

Smart wallets (OpenZeppelin `stellar-accounts`) can have extra signers, policies and apps that spend the owner's money. KeyWatch watches those wallets and turns permission changes into plain-language alerts with a severity. A small web page shows every rule on chain and lets the owner revoke a rogue rule or signer with their passkey.

- **Watcher:** reads `getEvents` from Soroban RPC, resumes from a saved cursor, deduplicates events, reads the current rule from chain, classifies it, and alerts to the console and optionally Telegram.
- **Web page:** connects with a passkey, lists every context rule in plain language, highlights risky rules, and supports a clearly labelled **Simulate phishing approval** button plus passkey revoke.
- **Headless demo:** runs the full story on testnet without Telegram or a browser and prints transaction hashes and explorer links.

## Who it is for

- **Wallet owner:** uses a passkey smart account and wants to know when someone gains spending power, then take it back.
- **App team:** ships passkey login and wants monitoring for its users' accounts.

## Honest limits

- **KeyWatch detects, it does not prevent.** A new key can spend before the owner reacts.
- **A key with admin power can remove the owner's rules first.** Monitoring shows what happened; it does not block transactions.
- **Some changes cannot be revoked by the owner alone.** The revoke guard refuses any revoke that would leave no valid admin rule the owner can satisfy and explains why. A rule requiring co-signers or a default rule controlled by another key cannot be fixed with this passkey alone.
- **Events older than the RPC retention window are lost if the watcher was off.** A saved state file resumes from its cursor; if the cursor has fallen out of retention, the watcher warns about the gap and resumes.
- **Testnet only.** The watcher is read-only and holds no private keys. The web demo generates an ephemeral testnet fee payer in memory per page session; its secret is not bundled or persisted.
- **Not supported:** mainnet, custom contracts, blocking transactions, multi-user accounts, a database server.

## Architecture

```
                    +----------------------------------+
                    | Stellar testnet (Soroban RPC)    |
                    |  smart-account contract          |
                    |  spending-limit policy contract  |
                    +-------+------------------+-------+
              events        |                  | chain reads (rules, policy data)
                            v                  |
+-----------------------------------+          |
| apps/watcher (read-only)          |          |
|  poller -> cursor/dedupe state    |          |
|  core decode -> classify -> format|          |
|  notifiers: console + Telegram    |          |
+-----------------+-----------------+          |
                  | uses                       |
                  v                            v
+-------------------------------------------------------------------+
| packages/core (pure, no network)                                  |
|  event decode | severity classify | alert format | revoke guard   |
+-------------------------------------------------------------------+
                  ^                            ^
                  |                            |
       scripts/demo.ts (headless)      apps/web (Vite + TypeScript)
                                        smart-account-kit + WebAuthn passkey
                                        rule list, phishing simulation, revoke
```

Workspace layout:

```
packages/core       pure logic: event decode, classify, format, revoke guard (no network)
apps/watcher        RPC polling, cursor/state store, rule reader, console + Telegram notifiers
apps/web            passkey connect, on-chain rule list, phishing simulation, revoke
scripts/demo.ts     headless end-to-end story
scripts/lib         shared testnet deploy/fund/sign/transfer helpers
docs/events.md      observed event topics and payloads, decoded from real testnet transactions
```

The stack is Node >= 22.12, TypeScript strict, npm workspaces, Vitest, Vite, `smart-account-kit` 0.11.1, `smart-account-kit-bindings` 0.6.0 and `@stellar/stellar-sdk` 17.5.0. No Rust is needed; the code uses already-deployed OpenZeppelin `stellar-accounts` v0.8.0 testnet contracts.

## How to run

Prerequisites: Node >= 22.12, npm, and internet access to Stellar testnet RPC and Friendbot. For the web demo, use a browser with passkey support (Chrome/Edge/Safari).

### 1. Headless demo (no `.env`, no Telegram, no browser)

From a fresh clone in three commands:

```bash
git clone https://github.com/incognitoalpha/KeyWatch.git && cd KeyWatch
npm ci
npm run demo
```

`npm run demo` creates a throwaway testnet smart wallet with a two-key policy-free admin rule, funds it with 10 XLM, proves one owner key alone is rejected, adds an unlimited rogue `CallContract(XLM)` rule named `airdrop-claim` for a throwaway Ed25519 key, runs the watcher pipeline to deliver a CRITICAL alert, checks the lockout guard, lets the rogue key transfer 1 XLM, revokes the rogue rule with both owner keys, and proves the same rogue key fails afterwards. It prints every transaction hash and explorer link. Keys exist only in memory for the run.

### 2. Web demo

Start the Vite dev server:

```bash
npm run dev
```

Open <http://localhost:5173>.

1. Click **Create passkey wallet** and approve the passkey prompt. The page deploys a testnet smart account and shows the connected address.
2. The rule list reads every context rule directly from the smart-account contract and shows scope, signers, policies, expiry and a severity badge. The default admin rule is shown as `CRITICAL · UNLIMITED` because it has no recognised spending limit.
3. Click **Simulate phishing approval** (the clearly labelled testnet demo button). It acts like a fake dapp asking for a passkey approval and adds a new policy-free `CallContract(XLM)` rule for a throwaway rogue Ed25519 key. The new rule appears highlighted as `CRITICAL · UNLIMITED`.
4. Optionally run the watcher (below) to see the CRITICAL alert and click its **Review and revoke** link. The URL parameters `?account=...&rule=...` only select which rule to highlight; rule details are always read from chain.
5. Click **Revoke rule #…** or **Revoke signer** and approve the passkey prompt. Before asking for a passkey, the page re-reads chain state and applies the lockout guard. Revoking the last valid admin rule is refused with a clear message and no transaction; a rule or signer the owner cannot revoke alone is also refused clearly.
6. Cancelling the passkey prompt shows: `Passkey prompt was cancelled or timed out. Nothing was changed.` and leaves chain state unchanged.
7. Reloading the page restores the saved passkey session. **Disconnect** clears the session; **Connect with passkey** reconnects the same device wallet.

The page renders untrusted rule names with `textContent`, never HTML. The watcher's Telegram messages are plain text with no `parse_mode`.

### 3. Watcher

Copy the example config and fill in the wallet address(es) to watch:

```bash
cp .env.example .env          # macOS / Linux
# Copy-Item .env.example .env  # Windows PowerShell
```

Set `WATCHED_ACCOUNTS` to one or more smart-account contract IDs (space or comma separated), then run:

```bash
npm run watch
```

`.env.example` already contains the public testnet verifier and policy IDs. Telegram is optional; set both `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` to enable it. A failed Telegram send is retried and the event is not marked delivered. Never commit `.env`.

Watcher settings:

| Variable | Meaning |
|---|---|
| `RPC_URL` | Soroban RPC endpoint, default `https://soroban-testnet.stellar.org` |
| `NETWORK_PASSPHRASE` | Network passphrase, default `Test SDF Network ; September 2015` |
| `WATCHED_ACCOUNTS` | Required list of smart-account contract IDs |
| `ED25519_VERIFIER_ID`, `WEBAUTHN_VERIFIER_ID`, `SPENDING_LIMIT_POLICY_ID` | Public testnet IDs pre-filled in `.env.example` |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional pair; if set, alerts go to console and Telegram |
| `WEB_BASE_URL` | Base URL used in alert review/revoke links, default `http://localhost:5173` |
| `POLL_INTERVAL_MS` | Poll interval, default `5000` |
| `STATE_FILE` | Cursor and dedupe store, default `data/watcher-state.json` (gitignored) |
| `START_LEDGER` | Optional first ledger for a fresh state file |

### Tests and checks

```bash
npm test             # unit tests, no network
npm run test:int     # testnet integration tests (slower; creates throwaway testnet wallets)
npm run typecheck    # strict TypeScript
npm run lint         # ESLint
npm run build:web    # production build of the web page
npm run demo         # headless testnet end-to-end story
```

Unit tests cover event decoding, severity classification, alert formatting, polling/cursor/dedupe, notifier retry, revoke lockout guard and web rule-view rendering. Integration tests run on Stellar testnet and cover rule reading, spending-limit changes, watcher alerts within 30 seconds, and revoke behavior.

GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm run typecheck`, `npm run lint` and `npm test` on every push to `main` and on pull requests.

## Severity rules

| Severity | Condition |
|---|---|
| CRITICAL | New rule that can move funds or administer the account, with no recognised spending limit |
| CRITICAL | Spending limit policy removed |
| CRITICAL | Signer added to the only admin rule that has no policy (it becomes a required co-signer, so the owner may be locked out) |
| WARNING | New rule with a spending limit; limit raised; expiry extended |
| WARNING | Signer added to any other rule, including threshold rules |
| WARNING | Unknown event, unknown policy, or rule details unavailable |
| INFO | Signer or rule removed, limit lowered, rename |

An unknown policy never counts as a spending limit.

Alert text format:

```
🔴 CRITICAL: A new key can spend from your wallet, with no limit.
Wallet: CABC…WXYZ   Rule #3 "airdrop"
Scope: XLM token    Expires: never
Tx: <explorer link>
Review and revoke: <web link>
```

## Network and contract IDs (Stellar testnet)

| Item | Value |
|---|---|
| Network passphrase | `Test SDF Network ; September 2015` |
| Soroban RPC | `https://soroban-testnet.stellar.org` |
| Horizon | `https://horizon-testnet.stellar.org` |
| Explorer | `https://stellar.expert/explorer/testnet` |
| Smart-account WASM hash (`stellar-accounts` v0.8.0) | `c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1` |
| WebAuthn verifier | `CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F` |
| Ed25519 verifier | `CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4` |
| Spending-limit policy | `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5` |
| Native XLM Stellar Asset Contract | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |

These public testnet IDs were taken from `smart-account-kit` 0.11.1 deployment docs and checked live against Soroban testnet RPC. The event shapes behind the decoder are documented in [`docs/events.md`](docs/events.md).

## Verified testnet runs

Real testnet transactions from the verification runs. Each hash links to Stellar Expert on testnet (all ten transactions were re-checked against Soroban testnet RPC and returned `SUCCESS`).

Headless demo (`npm run demo`), wallet `CB3JMKO2FZCIQRNQKOPSMECS2A653M5A3M7NJVMSONO6PNDUBGS5APGM`:

- Deploy: [`2f57319e220ee6671c5c47d5fb726940e17e9ca02c593733749a4dd975e64982`](https://stellar.expert/explorer/testnet/tx/2f57319e220ee6671c5c47d5fb726940e17e9ca02c593733749a4dd975e64982)
- Fund 10 XLM: [`3c27d83a7cfc8739ef04b17eb2031631e62d2f65617494cc46daba123b8b54ea`](https://stellar.expert/explorer/testnet/tx/3c27d83a7cfc8739ef04b17eb2031631e62d2f65617494cc46daba123b8b54ea)
- Attack rule `airdrop-claim`: [`eb667d124fb67d180e25aae116f15af0cd1daba7672f4efd8de09061a3bb7ea7`](https://stellar.expert/explorer/testnet/tx/eb667d124fb67d180e25aae116f15af0cd1daba7672f4efd8de09061a3bb7ea7)
- Rogue 1 XLM transfer: [`99622b9b51fd9072c2a23bcdb48121eb292f04f0edf155594ac3574459e349e8`](https://stellar.expert/explorer/testnet/tx/99622b9b51fd9072c2a23bcdb48121eb292f04f0edf155594ac3574459e349e8)
- Revoke rogue rule: [`5b1ccf0ed06828e41dbce38dcaac30215f7312ea37ae71059edc01843755d4e3`](https://stellar.expert/explorer/testnet/tx/5b1ccf0ed06828e41dbce38dcaac30215f7312ea37ae71059edc01843755d4e3)
- Alert delivered in 1366 ms; the rejected single-signer attack and post-revoke rogue spend both fail simulation with `Error(Auth, InvalidAction)`.

Real browser run with Chrome and a virtual WebAuthn passkey, wallet `CC2BHJVG6ZRJW5OPT3QNERWOUQYOWGPDBC5BVV7OZDK5TU2CCI5FLJ4O`:

- Simulate phishing approval (add rogue rule): [`63ac98262d335fec310aad83fa226c8a97cade5345547047e8535613feb07971`](https://stellar.expert/explorer/testnet/tx/63ac98262d335fec310aad83fa226c8a97cade5345547047e8535613feb07971) (watcher CRITICAL alert in 14955 ms)
- Revoke rogue rule: [`d74b58ebd079d275296387aa889911c16029b556f8c3a54096daef781d4e0089`](https://stellar.expert/explorer/testnet/tx/d74b58ebd079d275296387aa889911c16029b556f8c3a54096daef781d4e0089)

Signer revoke run, wallet `CDKDOZ7FUAF7YXDMNIJT7JNFPMGTHEMBSEAR6RR3YTINMM4CP57HSUWV`:

- Add second signer to a two-signer rule: [`b4b78f195dea6a53eeb8d2f9c1d1f5516bda678419edaff729e78605527c5f34`](https://stellar.expert/explorer/testnet/tx/b4b78f195dea6a53eeb8d2f9c1d1f5516bda678419edaff729e78605527c5f34)
- Revoke one signer with passkey: [`af397de9c57852230080c1ba52fcd9ead90424be5eed5681063449498359a955`](https://stellar.expert/explorer/testnet/tx/af397de9c57852230080c1ba52fcd9ead90424be5eed5681063449498359a955)

Passkey wallet deployment and restore were also verified in Chrome: wallet `CB5KDJTEDD3URXP7K32A3ZZMCQXBXU2GJ463MU7R72KVHDLJ6XCKONVV`, deploy transaction [`25b9e024b3ae08eeb6b10f724aece70840efe48f774e574ae42e6b3416a36068`](https://stellar.expert/explorer/testnet/tx/25b9e024b3ae08eeb6b10f724aece70840efe48f774e574ae42e6b3416a36068).

## What is unfinished

- **Ship tasks:** all done. DoraHacks build is submitted (status **Under Review**); see `assets/logo.png` / `assets/logo.svg` for the project logo.
- **Final acceptance pass:** AC-1 to AC-5 are verified. T5.3 confirmed the Telegram bot token was never committed, redacted the private numeric Telegram chat ID from `PRD.md` history, and ran the clean-copy check (fresh GitHub copy: `npm ci`, tests and `npm run demo` twice in a row). AC-3 (README) and GitHub Actions CI (T5.2) are done.
- **Stretch items not built:** Telegram `/watch` command, hosted web page, expiry reminders.
- **Operational limits:** the watcher is a local process with a JSON state file; it only alerts while running and while the RPC retention window covers the gap. The web page is a testnet demo that talks to public testnet RPC and Friendbot directly from the browser.

Manual checks M-1, M-2 and M-3 were verified by the project owner in a real browser/phone; details and the full task log are in [`PRD.md`](PRD.md).
