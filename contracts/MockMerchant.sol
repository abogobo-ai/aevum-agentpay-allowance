// SPDX-License-Identifier: MIT
// MockMerchant — merchant demo untuk AllowanceVault (v1, 2026-11-16).
//
// Alur demo end-to-end:
//   1. Merchant menerbitkan invoice: createInvoice(invoiceId, amount).
//   2. AllowanceVault.agentPay mentransfer tUSD8 langsung ke alamat merchant.
//   3. Merchant (atau siapa pun yang memantau) memanggil acknowledgePayment
//      untuk menandai invoice lunas — TAPI hanya diterima bila saldo token
//      merchant benar-benar bertambah sejumlah tagihan sejak invoice dibuat
//      (snapshot saldo saat createInvoice). Event palsu tanpa pembayaran
//      nyata tidak bisa lagi diterbitkan sembarangan seperti di v0.1.
pragma solidity ^0.8.20;

interface IERC20View {
    function balanceOf(address account) external view returns (uint256);
}

contract MockMerchant {
    error ZeroAddress();
    error ZeroAmount();
    error InvoiceExists(bytes32 invoiceId);
    error InvoiceUnknown(bytes32 invoiceId);
    error InvoiceAlreadySettled(bytes32 invoiceId);
    error PaymentNotReceived(bytes32 invoiceId, uint256 expected, uint256 received);

    IERC20View public immutable token;

    struct Invoice {
        uint256 amount;
        uint256 balanceAtIssue; // saldo token merchant saat invoice diterbitkan
        bool settled;
    }

    mapping(bytes32 => Invoice) public invoices;
    uint256 public totalSettled;
    uint256 public settledCount;

    event InvoiceCreated(bytes32 indexed invoiceId, uint256 amount);
    event InvoicePaid(address indexed payer, uint256 amount, bytes32 indexed invoiceId);

    constructor(address _token) {
        if (_token == address(0)) revert ZeroAddress();
        token = IERC20View(_token);
    }

    function createInvoice(bytes32 invoiceId, uint256 amount) external {
        if (amount == 0) revert ZeroAmount();
        if (invoices[invoiceId].amount != 0) revert InvoiceExists(invoiceId);
        invoices[invoiceId] = Invoice({amount: amount, balanceAtIssue: token.balanceOf(address(this)), settled: false});
        emit InvoiceCreated(invoiceId, amount);
    }

    /// Tandai invoice lunas setelah pembayaran vault masuk.
    /// `payer` dicatat untuk audit trail (dalam demo nyata: alamat vault).
    function acknowledgePayment(address payer, uint256 amount, bytes32 invoiceId) external {
        Invoice storage inv = invoices[invoiceId];
        if (inv.amount == 0) revert InvoiceUnknown(invoiceId);
        if (inv.settled) revert InvoiceAlreadySettled(invoiceId);
        if (amount != inv.amount) revert PaymentNotReceived(invoiceId, inv.amount, amount);
        uint256 received = token.balanceOf(address(this)) - inv.balanceAtIssue;
        if (received < inv.amount) revert PaymentNotReceived(invoiceId, inv.amount, received);
        inv.settled = true;
        totalSettled += inv.amount;
        settledCount += 1;
        emit InvoicePaid(payer, inv.amount, invoiceId);
    }

    function isSettled(bytes32 invoiceId) external view returns (bool) {
        return invoices[invoiceId].settled;
    }
}
