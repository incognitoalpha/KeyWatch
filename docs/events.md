# Observed smart-account events (T0.4)

Recorded from Soroban testnet with `scripts/harvest-events.ts`. Raw `getEvents` output is saved in
`packages/core/test/fixtures/events-t0.4.json` and can be re-printed with
`npx tsx scripts/summarize-events.ts`.

- Wallet: `CAZPWGUBBTXYJE7RU6RVNFXMPSV24Y63P5PVFXNGFB3O3MEXXJV3LKZQ`
- Spending-limit policy: `CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5`
- XLM SAC: `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`
- Ed25519 verifier: `CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4`

All `txHash` values below are real testnet transactions in the fixture. Event `id` format is
`<toid>-<index>` (e.g. `0027717068933664768-0000000001`).

## Topic and payload shapes

Topics are XDR `ScVal`s: `topic[0]` is always `symbol:<event name>`.

### Smart account contract events

`topic[1]` is a `u32` whose meaning depends on the event: a rule id for rule events, a signer id
for signer registry events, or a policy id for policy registry events.

| Event (`topic[0]`) | `topic[1]` | Value map | Notes |
|---|---|---|---|
| `signer_registered` | `signer_id` | `{ signer: ["External", <verifier address>, <32-byte key>] }` | Emitted when a signer is first registered on the account. |
| `signer_deregistered` | `signer_id` | `{}` | Emitted when a signer is no longer referenced by any rule. |
| `context_rule_added` | `rule_id` | `{ context_type, name, policy_ids: u32[], signer_ids: u32[] }` | `context_type` is `["Default"]` or `["CallContract", <contract id>]`. |
| `context_rule_removed` | `rule_id` | `{}` | |
| `context_rule_meta_updated` | `rule_id` | `{ name: string, valid_until?: u32 }` | `valid_until` is omitted when expiry is cleared/never. Name-only or expiry-only updates emit the same event. |
| `signer_added` | `rule_id` | `{ signer_id: u32 }` | Added signer also emits `signer_registered` if new. |
| `signer_removed` | `rule_id` | `{ signer_id: u32 }` | Last use also emits `signer_deregistered`. |
| `policy_registered` | `policy_id` | `{ policy: <policy contract address> }` | First time a policy contract is used on the account. |
| `policy_added` | `rule_id` | `{ policy_id: u32 }` | Spending-limit policy also emits `spending_limit_installed`. |
| `policy_removed` | `rule_id` | `{ policy_id: u32 }` | Spending-limit policy also emits `spending_limit_uninstalled`. |

### Spending-limit policy contract events

`topic[1]` is the watched wallet contract **address** (not a rule id). The policy contract is shared
by all accounts, so `getEvents` filtered only by its contract id returns events for other wallets
too. The watcher must drop events whose `topic[1]` is not a watched account (the fixture contains
two such `spending_limit_enforced` events for other wallets).

| Event (`topic[0]`) | `topic[1]` | Value map | Notes |
|---|---|---|---|
| `spending_limit_installed` | wallet address | `{ context_rule_id: u32, period_ledgers: u32, spending_limit: i128 }` | Emitted on rule creation/addition of the policy. |
| `spending_limit_changed` | wallet address | `{ context_rule_id: u32, spending_limit: i128 }` | Emitted by `set_spending_limit`. No `period_ledgers` in this payload. |
| `spending_limit_uninstalled` | wallet address | `{ context_rule_id: u32 }` | Emitted on `remove_policy` and when a rule with the policy is removed. |
| `spending_limit_enforced` | wallet address | `{ amount, context, context_rule_id, total_spent_in_period }` | Spend event, not an access change. Watcher ignores it. |

## FR-3 change → event mapping

Verified against the fixture transaction by transaction:

| FR-3 change | Event(s) produced | Fixture tx |
|---|---|---|
| Rule added | account `context_rule_added` (+ `signer_registered`, `policy_registered`, and policy `spending_limit_installed` when applicable) | `914af7d3…` / `7f7e6bd8…` / `982925c6…` |
| Rule removed | account `context_rule_removed` (+ `signer_deregistered` if the signer is unused, + policy `spending_limit_uninstalled` if a spending limit was attached) | `c12599a3…` / `f7423602…` |
| Rule renamed | account `context_rule_meta_updated` with `{ name }` | `1f775976…` |
| Rule expiry extended | account `context_rule_meta_updated` with `{ name, valid_until }` | `0d348595…` |
| Rule expiry cleared | account `context_rule_meta_updated` with `{ name }` (no `valid_until`) | `9beebc9e…` |
| Signer added | account `signer_added` (+ `signer_registered` for a new signer) | `3be118e2…` |
| Signer removed | account `signer_removed` (+ `signer_deregistered` for an unused signer) | `c6642253…` |
| Policy added | account `policy_added` (+ policy `spending_limit_installed` for the spending-limit policy) | `0e762af0…` |
| Policy removed | account `policy_removed` (+ policy `spending_limit_uninstalled`) | `4e472bf9…` |
| Spending limit raised | policy `spending_limit_changed` with new `spending_limit` | `028bcc5c…` |
| Spending limit lowered | policy `spending_limit_changed` with new `spending_limit` | `d291b946…` |

### No dedicated event

- **Generic "rule updated"**: there is no `context_rule_updated` event. Updates are decomposed into
  `context_rule_meta_updated`, `signer_added`/`signer_removed`, and `policy_added`/`policy_removed`.
- **Threshold / weighted signer changes**: not separately harvested here; the account contract
  emits the same `signer_*` / `context_rule_*` events, and rule details (including threshold and
  weighted signer weights) must be read back from chain per FR-4.

## Gate (Phase 0)

Rule and signer changes are fully readable from contract events. The GATE passes; no polling-only
fallback is needed.

## Gotchas for the decoder/watcher

1. `context_rule_meta_updated` is overloaded for rename and expiry changes; distinguish by the
   presence of `valid_until` and compare with the current rule read from chain.
2. A single transaction emits related events in an order that is not guaranteed to put the rule
   event last (e.g. `context_rule_added` is last for new rules, but `signer_added` follows
   `signer_registered`). Decode per event id, then read rule state from chain per FR-4.
3. Policy contract events include other wallets; filter on `topic[1]` matching a watched account.
4. `spending_limit_changed` has no `period_ledgers`; read period from the rule read or keep the
   previously installed period.
5. Rule removal with an attached policy emits `spending_limit_uninstalled` from the policy contract
   *and* `context_rule_removed` from the account, so dedupe/interpret both.
6. Events from the last transaction can appear a few seconds after the transaction is confirmed
   (`getEvents` indexing lag); the watcher must resume from saved cursor and not advance past
   missing events.
