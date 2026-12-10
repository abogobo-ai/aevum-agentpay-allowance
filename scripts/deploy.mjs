// deploy.mjs — deploy AllowanceVault + MockMerchant to Aevum testnet (chain 44005).
//
// Prereqs: the deployer wallet holds testnet tQDAY for gas
// (faucet: https://faucet.qday.info). Testnet only — no real funds.
//
//   DEPLOYER_PRIVATE_KEY=0x... node scripts/deploy.mjs
//
// Optional env: AEVUM_RPC (default https://rpc-test.qday.info),
// TUSD8_ADDRESS (default: official tUSD8 on Aevum testnet from the faucet
// info endpoint, 0x456569838f1d43009A91ebA4263147Afd7233483, 6 decimals).

import { readFileSync } from "node:fs";
import { ethers } from "ethers";

const RPC = process.env.AEVUM_RPC || "https://rpc-test.qday.info";
const TUSD8 = process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483";
const KEY = process.env.DEPLOYER_PRIVATE_KEY;
if (!KEY) { console.error("DEPLOYER_PRIVATE_KEY required"); process.exit(1); }

const provider = new ethers.JsonRpcProvider(RPC, 44005);
const wallet = new ethers.Wallet(KEY, provider);
console.log("deployer:", wallet.address);
console.log("balance (tQDAY wei):", (await provider.getBalance(wallet.address)).toString());

for (const name of ["AllowanceVault", "MockMerchant"]) {
  const art = JSON.parse(readFileSync(new URL(`../build/${name}.json`, import.meta.url), "utf8"));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, wallet);
  const contract = await factory.deploy(TUSD8);
  await contract.waitForDeployment();
  const addr = await contract.getAddress();
  console.log(`${name}: ${addr}`);
  console.log(`  explorer: https://explorer-test.qday.info/address/${addr}`);
}
