// SPDX-License-Identifier: MIT
// AllowanceVault — Aevum Builder Challenge #1 (v1, 2026-11-16)
//
// AgentPay Allowance: pengguna mengunci tUSD8 di vault, lalu memberi agen AI
// izin berbatas (scoped allowance):
//   - spend cap per periode (jendela bergulir, reset otomatis tiap periode)
//   - expiry sesi (sesudahnya agen tidak bisa membayar sama sekali)
//   - allowlist merchant per (owner, agent)
//   - revoke instan oleh owner + penarikan dana owner kapan saja
//   - idempotency: invoiceId yang sama tidak bisa dibayar dua kali
//   - audit trail: semua aksi penting memancarkan event
//
// Keamanan: checks-effects-interactions di semua fungsi yang memindahkan
// token, ReentrancyGuard, SafeERC20-lite (toleran token yang return false
// atau tidak me-return apa pun), custom errors, accounting saldo per owner
// (dana antar-owner TIDAK tercampur — flaw kritis v0.1 yang diperbaiki).
pragma solidity ^0.8.20;

interface IERC20 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Guard reentrancy minimal, self-contained (tanpa dependensi eksternal).
abstract contract ReentrancyGuard {
    uint256 private _status = 1;
    modifier nonReentrant() {
        require(_status == 1, "REENTRANCY");
        _status = 2;
        _;
        _status = 1;
    }
}

contract AllowanceVault is ReentrancyGuard {
    // ---------- errors ----------
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientBalance(uint256 available, uint256 requested);
    error InvalidAllowanceParams();
    error AllowanceInactive();
    error AllowanceExpired();
    error MerchantNotAllowed();
    error OverSpendCap(uint256 cap, uint256 spent, uint256 amount);
    error InvoiceAlreadyPaid(bytes32 invoiceId);
    error TransferFailed();

    // ---------- state ----------
    struct Allowance {
        uint256 capPerPeriod;  // maks token per periode
        uint256 spentInPeriod; // terpakai di periode berjalan
        uint256 periodStart;   // awal periode berjalan (unix)
        uint256 periodLength;  // panjang periode (detik)
        uint256 expiry;        // akhir masa berlaku (unix, inklusif)
        bool active;
    }

    IERC20 public immutable token;

    /// Saldo vault per owner — deposit owner A tidak bisa ditarik owner B.
    mapping(address => uint256) public balances;

    /// owner => agent => allowance
    mapping(address => mapping(address => Allowance)) public allowances;

    /// owner => agent => merchant => diizinkan
    mapping(address => mapping(address => mapping(address => bool))) public merchantAllowed;

    /// owner => invoiceId => sudah dibayar (idempotency untuk agen)
    mapping(address => mapping(bytes32 => bool)) public invoicePaid;

    // ---------- events ----------
    event Deposited(address indexed owner, uint256 amount, uint256 newBalance);
    event Withdrawn(address indexed owner, uint256 amount, uint256 newBalance);
    event AllowanceGranted(
        address indexed owner, address indexed agent,
        uint256 capPerPeriod, uint256 periodLength, uint256 expiry
    );
    event AllowanceRevoked(address indexed owner, address indexed agent);
    event MerchantAllowedSet(address indexed owner, address indexed agent, address indexed merchant, bool allowed);
    event PeriodRolledOver(address indexed owner, address indexed agent, uint256 newPeriodStart);
    event AgentPaid(
        address indexed owner, address indexed agent, address indexed merchant,
        uint256 amount, bytes32 invoiceId, uint256 spentInPeriod
    );

    constructor(address _token) {
        if (_token == address(0)) revert ZeroAddress();
        token = IERC20(_token);
    }

    // ---------- SafeERC20-lite ----------
    // Berhasil bila call sukses DAN (return kosong ATAU return true).
    function _safeTransfer(address to, uint256 amount) internal {
        (bool ok, bytes memory data) =
            address(token).call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address from, address to, uint256 amount) internal {
        (bool ok, bytes memory data) =
            address(token).call(abi.encodeWithSelector(IERC20.transferFrom.selector, from, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    // ---------- dana owner ----------
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        balances[msg.sender] += amount;
        _safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount, balances[msg.sender]);
    }

    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 bal = balances[msg.sender];
        if (amount > bal) revert InsufficientBalance(bal, amount);
        balances[msg.sender] = bal - amount;
        _safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount, balances[msg.sender]);
    }

    // ---------- pengelolaan allowance (owner) ----------
    function grantAllowance(
        address agent,
        uint256 capPerPeriod,
        uint256 periodLength,
        uint256 expiry,
        address[] calldata merchants
    ) external {
        if (agent == address(0)) revert ZeroAddress();
        if (capPerPeriod == 0 || periodLength == 0 || expiry <= block.timestamp) {
            revert InvalidAllowanceParams();
        }
        Allowance storage a = allowances[msg.sender][agent];
        a.capPerPeriod = capPerPeriod;
        a.periodLength = periodLength;
        a.expiry = expiry;
        a.periodStart = block.timestamp;
        a.spentInPeriod = 0;
        a.active = true;
        for (uint256 i = 0; i < merchants.length; i++) {
            if (merchants[i] == address(0)) revert ZeroAddress();
            merchantAllowed[msg.sender][agent][merchants[i]] = true;
            emit MerchantAllowedSet(msg.sender, agent, merchants[i], true);
        }
        emit AllowanceGranted(msg.sender, agent, capPerPeriod, periodLength, expiry);
    }

    /// Tambah/cabut merchant dari allowlist tanpa mengubah parameter lain.
    function setMerchantAllowed(address agent, address merchant, bool allowed) external {
        if (agent == address(0) || merchant == address(0)) revert ZeroAddress();
        merchantAllowed[msg.sender][agent][merchant] = allowed;
        emit MerchantAllowedSet(msg.sender, agent, merchant, allowed);
    }

    /// Revoke darurat: instan, agen tidak bisa membayar lagi mulai blok ini.
    /// Dana tetap milik owner dan bisa ditarik penuh kapan saja via withdraw().
    function revokeAllowance(address agent) external {
        allowances[msg.sender][agent].active = false;
        emit AllowanceRevoked(msg.sender, agent);
    }

    // ---------- pembayaran oleh agen ----------
    function agentPay(address owner, address merchant, uint256 amount, bytes32 invoiceId)
        external
        nonReentrant
    {
        if (amount == 0) revert ZeroAmount();
        if (merchant == address(0)) revert ZeroAddress();
        Allowance storage a = allowances[owner][msg.sender];
        if (!a.active) revert AllowanceInactive();
        if (block.timestamp > a.expiry) revert AllowanceExpired();
        if (!merchantAllowed[owner][msg.sender][merchant]) revert MerchantNotAllowed();
        if (invoicePaid[owner][invoiceId]) revert InvoiceAlreadyPaid(invoiceId);

        // Rollover periode: majukan periodStart per kelipatan periodLength
        // (tanpa drift) dan reset spent bila sudah masuk periode baru.
        if (block.timestamp >= a.periodStart + a.periodLength) {
            uint256 elapsed = (block.timestamp - a.periodStart) / a.periodLength;
            a.periodStart += elapsed * a.periodLength;
            a.spentInPeriod = 0;
            emit PeriodRolledOver(owner, msg.sender, a.periodStart);
        }
        if (a.spentInPeriod + amount > a.capPerPeriod) {
            revert OverSpendCap(a.capPerPeriod, a.spentInPeriod, amount);
        }
        uint256 bal = balances[owner];
        if (amount > bal) revert InsufficientBalance(bal, amount);

        // effects dulu, interaksi terakhir (CEI)
        a.spentInPeriod += amount;
        balances[owner] = bal - amount;
        invoicePaid[owner][invoiceId] = true;

        _safeTransfer(merchant, amount);
        emit AgentPaid(owner, msg.sender, merchant, amount, invoiceId, a.spentInPeriod);
    }

    // ---------- views untuk agen/UI ----------
    /// Sisa kuota periode berjalan (memperhitungkan rollover yang belum dieksekusi).
    function remainingAllowance(address owner, address agent) external view returns (uint256) {
        Allowance storage a = allowances[owner][agent];
        if (!a.active || block.timestamp > a.expiry) return 0;
        if (block.timestamp >= a.periodStart + a.periodLength) return a.capPerPeriod;
        return a.capPerPeriod - a.spentInPeriod;
    }

    function getAllowance(address owner, address agent) external view returns (Allowance memory) {
        return allowances[owner][agent];
    }
}
