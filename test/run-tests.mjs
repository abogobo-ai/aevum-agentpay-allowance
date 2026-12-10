// run-tests.mjs — test lokal AllowanceVault v1 di EVM in-process (ganache).
// Jalan: node test/run-tests.mjs — exit 0 bila semua skenario lolos.
// Token uji: MockERC20 (6 desimal, seperti USD8). Semua lokal, tanpa jaringan.
import ganache from "ganache";
import { ethers } from "ethers";
import { compileAll } from "../scripts/compile.mjs";

const U = (n) => ethers.parseUnits(String(n), 6); // mUSD8
const inv = (s) => ethers.id(s); // bytes32 invoiceId dari string

let passed = 0, failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name} ${extra}`); }
}

async function expectRevert(name, promise, errName, iface) {
  try {
    await promise;
    check(name, false, "(tidak revert)");
  } catch (e) {
    const sel = iface.getError(errName).selector.toLowerCase();
    const hay = (JSON.stringify(e, Object.getOwnPropertyNames(e)) + "|" + (e.data || "") + "|" + (e.message || "")).toLowerCase();
    check(name, hay.includes(sel) || hay.includes(errName.toLowerCase()), `(revert lain: ${e.shortMessage || e.message})`);
  }
}

async function main() {
  const artifacts = compileAll();
  const provider = ganache.provider({ logging: { quiet: true } });
  const eth = new ethers.BrowserProvider(provider);
  const [owner, agent, owner2, stranger] = await Promise.all([0, 1, 2, 3].map((i) => eth.getSigner(i)));
  const ownerA = await owner.getAddress(), agentA = await agent.getAddress(), owner2A = await owner2.getAddress(), strangerA = await stranger.getAddress();

  async function deploy(name, signer, ...args) {
    const a = artifacts[name];
    const f = new ethers.ContractFactory(a.abi, a.bytecode, signer);
    const c = await f.deploy(...args);
    await c.waitForDeployment();
    return c;
  }
  const now = async () => (await eth.getBlock("latest")).timestamp;
  const increaseTime = async (sec) => {
    await provider.request({ method: "evm_increaseTime", params: [sec] });
    await provider.request({ method: "evm_mine", params: [] });
  };

  const token = await deploy("MockERC20", owner);
  const tokenA = await token.getAddress();
  const vault = await deploy("AllowanceVault", owner, tokenA);
  const vaultA = await vault.getAddress();
  const merchant = await deploy("MockMerchant", owner, tokenA);
  const merchantA = await merchant.getAddress();
  const vaultIface = vault.interface;

  console.log(`\n[setup] token=${tokenA} vault=${vaultA} merchant=${merchantA}`);
  await (await token.mint(ownerA, U(1000))).wait();
  await (await token.mint(owner2A, U(500))).wait();
  await (await token.connect(owner).approve(vaultA, U(1000))).wait();
  await (await token.connect(owner2).approve(vaultA, U(500))).wait();

  console.log("\nS1 deposit + accounting per-owner");
  await (await vault.connect(owner).deposit(U(300))).wait();
  await (await vault.connect(owner2).deposit(U(100))).wait();
  check("balances(owner) == 300", (await vault.balances(ownerA)) === U(300));
  check("balances(owner2) == 100", (await vault.balances(owner2A)) === U(100));
  check("token di vault == 400", (await token.balanceOf(vaultA)) === U(400));
  await expectRevert("deposit 0 revert ZeroAmount", vault.connect(owner).deposit.staticCall(0), "ZeroAmount", vaultIface);

  console.log("\nS2 grant allowance (cap 50/hari, expiry +7 hari, merchant allowlist)");
  const expiry = (await now()) + 7 * 86400;
  await (await vault.connect(owner).grantAllowance(agentA, U(50), 86400, expiry, [merchantA])).wait();
  const al = await vault.getAllowance(ownerA, agentA);
  check("allowance aktif, cap 50", al.active === true && al.capPerPeriod === U(50));
  check("merchant allowlist true", (await vault.merchantAllowed(ownerA, agentA, merchantA)) === true);
  check("remainingAllowance == 50", (await vault.remainingAllowance(ownerA, agentA)) === U(50));
  await expectRevert("grant cap 0 revert", vault.connect(owner).grantAllowance.staticCall(agentA, 0, 86400, expiry, []), "InvalidAllowanceParams", vaultIface);

  console.log("\nS3 spend dalam cap ke merchant allowlist -> lolos + merchant settle");
  await (await merchant.createInvoice(inv("INV-1"), U(20))).wait();
  await (await vault.connect(agent).agentPay(ownerA, merchantA, U(20), inv("INV-1"))).wait();
  check("merchant terima 20", (await token.balanceOf(merchantA)) === U(20));
  check("balances(owner) == 280", (await vault.balances(ownerA)) === U(280));
  check("remainingAllowance == 30", (await vault.remainingAllowance(ownerA, agentA)) === U(30));
  check("invoicePaid tercatat", (await vault.invoicePaid(ownerA, inv("INV-1"))) === true);
  await (await merchant.acknowledgePayment(vaultA, U(20), inv("INV-1"))).wait();
  check("merchant settle INV-1", (await merchant.isSettled(inv("INV-1"))) === true);

  console.log("\nS4 spend di atas cap -> revert");
  await (await merchant.createInvoice(inv("INV-2"), U(40))).wait();
  await expectRevert("20+40 > cap 50 revert OverSpendCap",
    vault.connect(agent).agentPay.staticCall(ownerA, merchantA, U(40), inv("INV-2")), "OverSpendCap", vaultIface);
  await expectRevert("satu pembayaran 60 > cap revert OverSpendCap",
    vault.connect(agent).agentPay.staticCall(ownerA, merchantA, U(60), inv("INV-3")), "OverSpendCap", vaultIface);

  console.log("\nS5 merchant non-allowlist -> revert");
  await expectRevert("bayar EOA tak dikenal revert MerchantNotAllowed",
    vault.connect(agent).agentPay.staticCall(ownerA, strangerA, U(10), inv("INV-4")), "MerchantNotAllowed", vaultIface);
  // cabut merchant via setMerchantAllowed lalu coba lagi
  await (await vault.connect(owner).setMerchantAllowed(agentA, merchantA, false)).wait();
  await expectRevert("merchant yang dicabut revert MerchantNotAllowed",
    vault.connect(agent).agentPay.staticCall(ownerA, merchantA, U(10), inv("INV-2")), "MerchantNotAllowed", vaultIface);
  await (await vault.connect(owner).setMerchantAllowed(agentA, merchantA, true)).wait();

  console.log("\nS6 invoice yang sama dibayar dua kali -> revert");
  await expectRevert("INV-1 lagi revert InvoiceAlreadyPaid",
    vault.connect(agent).agentPay.staticCall(ownerA, merchantA, U(20), inv("INV-1")), "InvoiceAlreadyPaid", vaultIface);

  console.log("\nS7 isolasi dana antar-owner + withdraw");
  await expectRevert("owner2 tarik 150 > saldo 100 revert InsufficientBalance",
    vault.connect(owner2).withdraw.staticCall(U(150)), "InsufficientBalance", vaultIface);
  // owner2: saldo vault cuma 100 tapi cap dibuat 500 -> pembayaran 200 lolos cap, jatuh di saldo
  const exp2 = (await now()) + 7 * 86400;
  await (await vault.connect(owner2).grantAllowance(agentA, U(500), 86400, exp2, [merchantA])).wait();
  await expectRevert("agentPay 200 > saldo owner2 (100) revert InsufficientBalance",
    vault.connect(agent).agentPay.staticCall(owner2A, merchantA, U(200), inv("INV-5")), "InsufficientBalance", vaultIface);
  await (await vault.connect(owner).withdraw(U(50))).wait();
  check("owner withdraw 50 -> balances 230", (await vault.balances(ownerA)) === U(230));

  console.log("\nS8 rollover periode: spent reset periode berikutnya");
  await increaseTime(86400 + 1);
  check("remainingAllowance kembali 50 sesudah rollover", (await vault.remainingAllowance(ownerA, agentA)) === U(50));
  await (await merchant.createInvoice(inv("INV-6"), U(50))).wait();
  await (await vault.connect(agent).agentPay(ownerA, merchantA, U(50), inv("INV-6"))).wait();
  check("bayar penuh cap 50 di periode baru lolos", (await token.balanceOf(merchantA)) === U(70));
  await (await merchant.acknowledgePayment(vaultA, U(50), inv("INV-6"))).wait();
  check("merchant settle INV-6, totalSettled 70", (await merchant.totalSettled()) === U(70));

  console.log("\nS9 spend sesudah expiry -> revert");
  const shortExpiry = (await now()) + 3600;
  await (await vault.connect(owner).grantAllowance(agentA, U(50), 86400, shortExpiry, [merchantA])).wait();
  await increaseTime(3601);
  await expectRevert("bayar sesudah expiry revert AllowanceExpired",
    vault.connect(agent).agentPay.staticCall(ownerA, merchantA, U(10), inv("INV-7")), "AllowanceExpired", vaultIface);

  console.log("\nS10 revoke darurat -> agen tidak bisa bayar; owner tarik semua");
  const longExpiry = (await now()) + 7 * 86400;
  await (await vault.connect(owner).grantAllowance(agentA, U(50), 86400, longExpiry, [merchantA])).wait();
  await (await vault.connect(agent).agentPay(ownerA, merchantA, U(10), inv("INV-8"))).wait();
  check("bayar 10 sebelum revoke lolos", (await vault.balances(ownerA)) === U(170));
  await (await vault.connect(owner).revokeAllowance(agentA)).wait();
  await expectRevert("bayar sesudah revoke revert AllowanceInactive",
    vault.connect(agent).agentPay.staticCall(ownerA, merchantA, U(10), inv("INV-9")), "AllowanceInactive", vaultIface);
  const balBefore = await token.balanceOf(ownerA);
  await (await vault.connect(owner).withdraw(U(170))).wait();
  check("owner tarik sisa 170 penuh", (await vault.balances(ownerA)) === 0n && (await token.balanceOf(ownerA)) === balBefore + U(170));

  console.log("\nS11 merchant: acknowledge tanpa pembayaran nyata -> revert");
  await (await merchant.createInvoice(inv("INV-FAKE"), U(5))).wait();
  await expectRevert("settle tanpa dana masuk revert PaymentNotReceived",
    merchant.acknowledgePayment.staticCall(vaultA, U(5), inv("INV-FAKE")), "PaymentNotReceived", merchant.interface);

  console.log(`\n===== HASIL: ${passed} PASS, ${failed} FAIL =====`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
