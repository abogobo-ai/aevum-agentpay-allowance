# AgentPay Allowance

**Scoped spending allowances for AI payment agents on Aevum testnet (QDay).**

Built for the Aevum Builder Challenge #1 (DoraHacks × QDay).

## The problem

AI agents are increasingly asked to pay for things — subscriptions, invoices,
top-ups. Giving an agent your wallet key is reckless; approving every payment
by hand defeats the point of an agent. Agent payments need *bounded
permission*, not full keys.

## The solution

`AllowanceVault` is a vault contract on Aevum testnet. The owner deposits
tUSD8 and grants an agent a **scoped allowance**:

- **Spend cap per period** (e.g. max 50 tUSD8/day), resetting each period
  without drift.
- **Session expiry** — the allowance dies automatically at a set time.
- **Merchant allowlist** — the agent can only pay addresses the owner approved.
- **Idempotent invoices** — an `invoiceId` can be paid exactly once, so an
  agent crash/retry can never double-pay.
- **Instant revoke** — the owner can kill the allowance in one transaction;
  funds stay the owner's and remain fully withdrawable.
- **Per-owner accounting** — deposits are isolated per owner; nobody can
  spend or withdraw another owner's balance.
- **Full audit trail** — every deposit, grant, payment, rollover and revoke
  is an on-chain event with post-state balances.

Anything outside the scope reverts with a descriptive custom error
(`OverSpendCap`, `AllowanceExpired`, `MerchantNotAllowed`,
`InvoiceAlreadyPaid`, …). Even a compromised or prompt-injected agent cannot
exceed the cap, pay a stranger, or pay twice — the limits are enforced by the
contract, not by the agent's good behavior.

## Architecture

```
Owner ──deposit tUSD8──▶ AllowanceVault ──agentPay (in scope)──▶ Merchant
  │                            ▲
  └──grantAllowance(cap,       │ agentPay(owner, merchant, amount, invoiceId)
      period, expiry,          │
      merchants)          Pay-agent (Node.js)
                          polls due invoices, checks remainingAllowance
                          on-chain, pays what fits, logs tx hashes
```

- `contracts/AllowanceVault.sol` — the vault (Solidity 0.8, self-contained
  reentrancy guard + SafeERC20-lite tolerant of non-standard ERC-20 returns).
- `contracts/MockMerchant.sol` — demo merchant: issues invoices and only
  acknowledges payment when its token balance actually increased, so fake
  `InvoicePaid` events cannot be forged.
- `contracts/MockERC20.sol` — 6-decimal test token for local tests only.
- `agent/pay-agent.mjs` — autonomous payer: reads due invoices, checks the
  remaining cap on-chain, pays in-scope invoices, skips/logs the rest,
  retries RPC failures. Holds only its own scoped key.
- `scripts/deploy.mjs` — deploys vault + merchant to Aevum testnet.
- `test/run-tests.mjs` — 29 assertions across 11 scenarios on an in-process
  EVM (ganache + ethers v6): per-owner isolation, cap enforcement (single
  and cumulative), allowlist add/remove, double-pay protection, period
  rollover, expiry, revoke, forged-settlement rejection.

## Network (Aevum testnet)

| | |
|---|---|
| Chain ID | 44005 (`0xabe5`) |
| RPC | https://rpc-test.qday.info |
| Explorer | https://explorer-test.qday.info |
| Gas token | tQDAY (faucet: https://faucet.qday.info) |
| Stablecoin | tUSD8 `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals) |

Deployed addresses: see `deployments.md` (filled in at deploy time).

## Reproduce

```bash
npm install
npm test            # compile + 29/29 local tests
npm run compile     # artifacts in build/
```

Deploy to Aevum testnet (deployer needs tQDAY gas from the faucet):

```bash
DEPLOYER_PRIVATE_KEY=0x... node scripts/deploy.mjs
```

Run the agent (testnet key only):

```bash
VAULT_ADDRESS=0x... OWNER_ADDRESS=0x... AGENT_PRIVATE_KEY=0x... \
  node agent/pay-agent.mjs
```

Due invoices are read from `agent/invoices.json`:
`[{ "id": "INV-1", "merchant": "0x...", "amount": "10000000" }]`
(amount in tUSD8 base units; 10 tUSD8 = `10000000`).

## Demo flow

1. Owner deposits tUSD8 into the vault and grants the agent an allowance
   (cap 50 tUSD8/day, 7-day expiry, merchant = MockMerchant).
2. Merchant issues an invoice; the agent pays it automatically within cap —
   tx hash + `AgentPaid` event on the explorer.
3. An over-cap invoice is skipped by the agent and reverts if forced
   (`OverSpendCap`) — proof the control works.
4. Owner revokes; the agent can no longer pay (`AllowanceInactive`), and the
   owner withdraws the full remaining balance.

## Roadmap

- Session-key integration with QDay smart accounts when the platform tooling
  ships (ERC-8004 agent identity, x402 payments).
- Recurring-subscription scheduler + invoice sources (webhooks, email).
- A reusable allowance SDK so other builders can drop scoped agent payments
  into their apps.
- Mainnet launch with QDay (Feb 2027) via the builder fast track.

## License

MIT
