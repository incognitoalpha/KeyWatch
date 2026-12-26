# KeyWatch

Alerts owners of Stellar smart wallets when spending access changes. Testnet only.

The full spec, tasks and tests are in @PRD.md

## Every session
1. Re-read PRD.md section 0 and the Progress Log before doing anything.
2. State which task you are starting.
3. After verifying it, cross it off in PRD.md: `- [ ] **T1.1** ...` becomes `- [x] ~~**T1.1** ...~~`.
4. Add a Progress Log line and commit.

## Never
- Cross off unverified work.
- Invent contract IDs, hashes, event names or SDK methods.
- Commit `.env`, secret keys or bot tokens.
- Add mainnet support.

## Commands (keep this list current as you create them)
- `npm test`: unit tests
- `npm run test:int`: testnet integration tests
- `npm run lint`
- `npm run watch`: start the watcher
- `npm run dev`: web page
- `npm run demo`: headless end-to-end demo
