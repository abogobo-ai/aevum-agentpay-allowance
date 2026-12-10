// pay-agent.mjs — autonomous payment agent for AllowanceVault on Aevum testnet.
//
// The agent holds NO owner funds and NO owner key. It only holds its own
// scoped allowance: a per-period spend cap, an expiry, and a merchant
// allowlist, all enforced on-chain by AllowanceVault. Anything outside the
// scope reverts — the agent cannot exceed it even if this script is
// compromised or prompt-injected.
//
// Each cycle:
//   1. Load due invoices (demo source: invoices.json next to this script).
//   2. Read remainingAllowance(owner, agent) on-chain.
//   3. Pay invoices that fit inside the remaining cap via
//      agentPay(owner, merchant, amount, invoiceId). Invoice IDs are
//      idempotent on-chain, so a crash/retry can never double-pay.
//   4. Skip (and log) invoices that would exceed the cap.
//   5. Retry RPC failures with backoff.
//
// Config via environment (testnet only — never put a mainnet key here):
//   AEVUM_RPC          default https://rpc-test.qday.info
//   VAULT_ADDRESS      deployed AllowanceVault address (required)
//   OWNER_ADDRESS      vault owner who granted the allowance (required)
//   AGENT_PRIVATE_KEY  the agent's own testnet key (required)
//   POLL_INTERVAL_MS   default 30000; set 0 for a single pass

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const RPC = process.env.AEVUM_RPC || "https://rpc-test.qday.info";
const VAULT = process.env.VAULT_ADDRESS;
const OWNER = process.env.OWNER_ADDRESS;
const KEY = process.env.AGENT_PRIVATE_KEY;
const POLL_MS = Number(process.env.POLL_INTERVAL_MS ?? 30_000);

if (!VAULT || !OWNER || !KEY) {
  console.error("[agent] VAULT_ADDRESS, OWNER_ADDRESS and AGENT_PRIVATE_KEY are required");
  process.exit(1);
}

const VAULT_ABI = [
  "function agentPay(address owner, address merchant, uint256 amount, bytes32 invoiceId)",
  "function remainingAllowance(address owner, address agent) view returns (uint256)",
  "function invoicePaid(address owner, bytes32 invoiceId) view returns (bool)",
  "event AgentPaid(address indexed owner, address indexed agent, address indexed merchant, uint256 amount, bytes32 invoiceId, uint256 spentInPeriod)",
];

const here = dirname(fileURLToPath(import.meta.url));
const provider = new ethers.JsonRpcProvider(RPC, 44005);
const wallet = new ethers.Wallet(KEY, provider);
const vault = new ethers.Contract(VAULT, VAULT_ABI, wallet);

function loadInvoices() {
  const path = join(here, "invoices.json");
  if (!existsSync(path)) return [];
  // [{ "id": "INV-1", "merchant": "0x...", "amount": "10000000" }]  (amount in token base units)
  return JSON.parse(readFileSync(path, "utf8"));
}

async function cycle() {
  const invoices = loadInvoices();
  let remaining = await vault.remainingAllowance(OWNER, wallet.address);
  console.log(`[agent] remaining allowance: ${remaining} base units, ${invoices.length} invoice(s) due`);

  for (const inv of invoices) {
    const invoiceId = ethers.id(inv.id);
    const amount = BigInt(inv.amount);
    if (await vault.invoicePaid(OWNER, invoiceId)) {
      console.log(`[agent] ${inv.id}: already paid on-chain, skipping`);
      continue;
    }
    if (amount > remaining) {
      console.log(`[agent] ${inv.id}: amount ${amount} exceeds remaining cap ${remaining}, skipping (control working)`);
      continue;
    }
    const tx = await vault.agentPay(OWNER, inv.merchant, amount, invoiceId);
    const receipt = await tx.wait();
    remaining -= amount;
    console.log(`[agent] ${inv.id}: paid ${amount} to ${inv.merchant}, tx ${receipt.hash}`);
  }
}

async function main() {
  console.log(`[agent] AllowanceVault pay-agent, agent=${wallet.address} vault=${VAULT} chain=44005`);
  for (;;) {
    try {
      await cycle();
    } catch (e) {
      console.error("[agent] cycle failed, will retry:", e.shortMessage || e.message);
    }
    if (POLL_MS === 0) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
