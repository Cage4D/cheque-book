// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC3009} from "./interfaces/IERC3009.sol";
import {IPQVerifier} from "./interfaces/IPQVerifier.sol";

interface IERC20Minimal {
    function transfer(address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IEIP712Domain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4);
}

/// @title ChequeRegistry
/// @notice Post-dated tUSD8 cheques paid to a merchant payout route sealed with ML-DSA-65.
///         A cheque is an EIP-3009 `ReceiveWithAuthorization` naming this contract as `to`, so it can only
///         be cashed here, and is forwarded to the sealed payout in the same transaction.
///         This contract never ends a transaction holding tUSD8.
/// @dev Targets Aevum (Shanghai): no transient storage, no MCOPY.
contract ChequeRegistry {
    // ───────────────────────────── constants ─────────────────────────────

    bytes32 public constant PQ_DOMAIN = keccak256("Chequebook/v1");
    bytes32 public constant REGISTER = keccak256("REGISTER");
    bytes32 public constant SCHEDULE_PAYOUT = keccak256("SCHEDULE_PAYOUT");
    bytes32 public constant CANCEL_PAYOUT_CHANGE = keccak256("CANCEL_PAYOUT_CHANGE");
    bytes32 public constant ROTATE_KEY = keccak256("ROTATE_KEY");

    /// @dev keccak256("ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)")
    bytes32 public constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH =
        0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8;

    uint16 public constant MAX_CHEQUES = 12;
    uint64 public constant MIN_INTERVAL = 60;
    uint64 public constant MIN_CASH_WINDOW = 60;

    /// @dev secp256k1n / 2, as in FiatToken's ECRecover (rejects malleable high-s signatures).
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // ───────────────────────────── storage ─────────────────────────────

    IERC3009 public immutable token;
    uint64 public immutable routeDelay;

    IPQVerifier public pqVerifier;
    address public attestor;
    address public owner;
    bool public verifierLocked;

    struct Merchant {
        address admin; // everyday ECDSA wallet: plans only, cannot move money
        bytes32 pqKeyHash; // keccak256(ML-DSA-65 public key, 1,952 bytes)
        address payout; // sealed payout
        address pendingPayout;
        uint64 pendingAt;
        uint64 pqNonce;
        bytes32 domainHash;
    }

    struct Plan {
        uint256 merchantId;
        uint256 amount;
        uint64 interval;
        uint16 count;
        uint64 cashWindow;
        bool active;
    }

    mapping(uint256 => Merchant) public merchants; // ids start at 1
    mapping(uint256 => Plan) public plans; // ids start at 1
    mapping(bytes32 => uint8) public bounceCount; // by cheque nonce
    mapping(address => uint256) public merchantIdOf; // admin => merchantId
    uint256 public merchantCount;
    uint256 public planCount;

    uint256 private _lock = 1;

    // ───────────────────────────── events ─────────────────────────────

    event MerchantRegistered(uint256 indexed id, address indexed admin, address payout, bytes32 pqKeyHash);
    event RouteChangeScheduled(uint256 indexed id, address newPayout, uint64 pendingAt);
    event RouteChangeCancelled(uint256 indexed id);
    event RouteChanged(uint256 indexed id, address oldPayout, address newPayout);
    event PQKeyRotated(uint256 indexed id, bytes32 oldHash, bytes32 newHash);
    event PlanCreated(
        uint256 indexed planId,
        uint256 indexed merchantId,
        uint256 amount,
        uint64 interval,
        uint16 count,
        uint64 cashWindow,
        string name
    );
    event PlanDeactivated(uint256 indexed planId);
    event ChequeCashed(
        uint256 indexed planId, address indexed from, uint16 i, uint256 amount, address payout, bytes32 indexed nonce
    );
    event ChequeBounced(
        uint256 indexed planId,
        address indexed from,
        uint16 i,
        bytes32 indexed nonce,
        uint8 bounceCount,
        bytes32 reasonHash
    );
    event ChequeCancelled(address indexed from, bytes32 indexed nonce);
    event DomainSet(uint256 indexed id, bytes32 domainHash);
    event AttestorSet(address attestor);
    event PQVerifierSet(address pqVerifier);
    event PQVerifierLocked(address pqVerifier);

    // ───────────────────────────── errors ─────────────────────────────

    error NotAdmin();
    error BadPQKey();
    error BadPQSignature();
    error PQDeadlinePassed();
    error NoPendingChange();
    error RouteDelayActive();
    error PlanInactive();
    error BadIndex();
    error NotDue();
    error Expired();
    error ZeroAddress();
    error VerifierLocked();
    // Additions to the §4.4 list (see docs/phase-reports/BE-1.md):
    error NotOwner();
    error NotAttestor();
    error InvalidPlan();
    error AlreadyRegistered();
    error BadChequeSignature();
    error ChequeUsed();
    error ForwardFailed();
    error Reentrancy();

    // ───────────────────────────── modifiers ─────────────────────────────

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IERC3009 token_, IPQVerifier pqVerifier_, uint64 routeDelay_, address attestor_) {
        if (address(token_) == address(0) || address(pqVerifier_) == address(0)) revert ZeroAddress();
        token = token_;
        pqVerifier = pqVerifier_;
        routeDelay = routeDelay_;
        attestor = attestor_;
        owner = msg.sender;
    }

    // ───────────────────────────── PQ digest ─────────────────────────────

    /// @notice The 32 bytes an ML-DSA-65 key signs for a PQ action (§4.3).
    function pqDigest(bytes32 action, uint256 merchantId, bytes32 paramsHash, uint64 nonce, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(PQ_DOMAIN, block.chainid, address(this), action, merchantId, paramsHash, nonce, deadline)
        );
    }

    /// @dev Checks deadline + signature, then consumes the merchant's PQ nonce.
    function _consumePQ(
        Merchant storage m,
        uint256 id,
        bytes32 action,
        bytes32 paramsHash,
        bytes calldata pk,
        uint64 deadline,
        bytes calldata sig
    ) private {
        if (deadline < block.timestamp) revert PQDeadlinePassed();
        if (keccak256(pk) != m.pqKeyHash) revert BadPQKey();
        bytes32 digest = pqDigest(action, id, paramsHash, m.pqNonce, deadline);
        if (!pqVerifier.verify(pk, digest, sig)) revert BadPQSignature();
        unchecked {
            m.pqNonce++;
        }
    }

    // ───────────────────────────── merchants ─────────────────────────────

    /// @notice Register the caller as a merchant admin, sealing the first payout route with ML-DSA-65.
    function registerMerchant(bytes calldata pqPublicKey, address payout, uint64 deadline, bytes calldata pqSig)
        external
        returns (uint256 id)
    {
        if (payout == address(0)) revert ZeroAddress();
        if (merchantIdOf[msg.sender] != 0) revert AlreadyRegistered();
        if (deadline < block.timestamp) revert PQDeadlinePassed();

        bytes32 keyHash = keccak256(pqPublicKey);
        bytes32 digest = pqDigest(REGISTER, 0, keccak256(abi.encode(msg.sender, payout, keyHash)), 0, deadline);
        if (!pqVerifier.verify(pqPublicKey, digest, pqSig)) revert BadPQSignature();

        id = ++merchantCount;
        merchants[id] = Merchant({
            admin: msg.sender,
            pqKeyHash: keyHash,
            payout: payout,
            pendingPayout: address(0),
            pendingAt: 0,
            pqNonce: 1, // REGISTER consumed nonce 0
            domainHash: bytes32(0)
        });
        merchantIdOf[msg.sender] = id;
        emit MerchantRegistered(id, msg.sender, payout, keyHash);
    }

    function schedulePayoutChange(
        uint256 id,
        address newPayout,
        bytes calldata pqPublicKey,
        uint64 deadline,
        bytes calldata pqSig
    ) external {
        if (newPayout == address(0)) revert ZeroAddress();
        Merchant storage m = merchants[id];
        _consumePQ(m, id, SCHEDULE_PAYOUT, keccak256(abi.encode(newPayout)), pqPublicKey, deadline, pqSig);
        uint64 at = uint64(block.timestamp) + routeDelay;
        m.pendingPayout = newPayout;
        m.pendingAt = at;
        emit RouteChangeScheduled(id, newPayout, at);
    }

    function cancelPayoutChange(uint256 id, bytes calldata pqPublicKey, uint64 deadline, bytes calldata pqSig)
        external
    {
        Merchant storage m = merchants[id];
        if (m.pendingPayout == address(0)) revert NoPendingChange();
        _consumePQ(m, id, CANCEL_PAYOUT_CHANGE, keccak256(""), pqPublicKey, deadline, pqSig);
        m.pendingPayout = address(0);
        m.pendingAt = 0;
        emit RouteChangeCancelled(id);
    }

    function activatePayout(uint256 id) external {
        Merchant storage m = merchants[id];
        address next = m.pendingPayout;
        if (next == address(0)) revert NoPendingChange();
        if (block.timestamp < m.pendingAt) revert RouteDelayActive();
        address old = m.payout;
        m.payout = next;
        m.pendingPayout = address(0);
        m.pendingAt = 0;
        emit RouteChanged(id, old, next);
    }

    /// @notice Crypto-agility: both the old and the new key sign the same ROTATE_KEY digest.
    function rotatePQKey(
        uint256 id,
        bytes calldata oldPk,
        bytes calldata newPk,
        uint64 deadline,
        bytes calldata sigOld,
        bytes calldata sigNew
    ) external {
        Merchant storage m = merchants[id];
        if (deadline < block.timestamp) revert PQDeadlinePassed();
        bytes32 oldHash = m.pqKeyHash;
        if (keccak256(oldPk) != oldHash) revert BadPQKey();
        bytes32 newHash = keccak256(newPk);
        bytes32 digest = pqDigest(ROTATE_KEY, id, keccak256(abi.encode(newHash)), m.pqNonce, deadline);
        if (!pqVerifier.verify(oldPk, digest, sigOld)) revert BadPQSignature();
        if (!pqVerifier.verify(newPk, digest, sigNew)) revert BadPQSignature();
        unchecked {
            m.pqNonce++;
        }
        m.pqKeyHash = newHash;
        emit PQKeyRotated(id, oldHash, newHash);
    }

    // ───────────────────────────── plans ─────────────────────────────

    function createPlan(
        uint256 id,
        uint256 amount,
        uint64 interval,
        uint16 count,
        uint64 cashWindow,
        string calldata name
    ) external returns (uint256 planId) {
        if (msg.sender != merchants[id].admin || msg.sender == address(0)) revert NotAdmin();
        if (amount == 0 || count == 0 || count > MAX_CHEQUES || interval < MIN_INTERVAL || cashWindow < MIN_CASH_WINDOW)
        {
            revert InvalidPlan();
        }
        planId = ++planCount;
        plans[planId] = Plan({
            merchantId: id, amount: amount, interval: interval, count: count, cashWindow: cashWindow, active: true
        });
        emit PlanCreated(planId, id, amount, interval, count, cashWindow, name);
    }

    function deactivatePlan(uint256 planId) external {
        Plan storage p = plans[planId];
        if (msg.sender != merchants[p.merchantId].admin || msg.sender == address(0)) revert NotAdmin();
        if (!p.active) revert PlanInactive();
        p.active = false;
        emit PlanDeactivated(planId);
    }

    // ───────────────────────────── cheques ─────────────────────────────

    /// @notice The EIP-3009 nonce of cheque `i` in a book.
    function chequeNonce(uint256 planId, address from, uint64 startTime, uint16 i) public pure returns (bytes32) {
        return keccak256(abi.encode(planId, from, startTime, i));
    }

    /// @notice `validAfter` / `validBefore` of cheque `i` in a book.
    function chequeWindow(uint256 planId, uint64 startTime, uint16 i)
        public
        view
        returns (uint256 validAfter, uint256 validBefore)
    {
        Plan storage p = plans[planId];
        validAfter = uint256(startTime) + uint256(i) * p.interval;
        validBefore = validAfter + p.cashWindow;
    }

    struct Cheque {
        uint256 planId;
        address from;
        uint16 i;
        uint256 amount;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 nonce;
    }

    /// @notice Cash cheque `i` of a book. Records a bounce (no revert) if tUSD8 rejects a valid, unused cheque
    ///         (in practice: insufficient balance). Reverts on timing / plan / signature / used-nonce errors,
    ///         so those never look like bounces.
    /// @return cashed true if cashed, false if bounced.
    function tryCash(uint256 planId, address from, uint64 startTime, uint16 i, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
        returns (bool cashed)
    {
        Plan storage p = plans[planId];
        if (!p.active) revert PlanInactive();
        if (i >= p.count) revert BadIndex();

        Cheque memory c;
        c.planId = planId;
        c.from = from;
        c.i = i;
        c.amount = p.amount;
        (c.validAfter, c.validBefore) = chequeWindow(planId, startTime, i);
        // FiatToken requires `now > validAfter` (strict); match it so the boundary second is NotDue, not a bounce.
        if (block.timestamp <= c.validAfter) revert NotDue();
        if (block.timestamp >= c.validBefore) revert Expired();

        c.nonce = chequeNonce(planId, from, startTime, i);
        if (token.authorizationState(from, c.nonce)) revert ChequeUsed();
        _checkChequeSignature(c, v, r, s);

        return _cash(c, merchants[p.merchantId].payout, v, r, s);
    }

    function _cash(Cheque memory c, address payout, uint8 v, bytes32 r, bytes32 s) private returns (bool) {
        (bool ok, bytes memory reason) = address(token)
            .call(
                abi.encodeCall(
                    IERC3009.receiveWithAuthorization,
                    (c.from, address(this), c.amount, c.validAfter, c.validBefore, c.nonce, v, r, s)
                )
            );
        if (ok) {
            // Pass-through: the registry never ends a tx holding tUSD8.
            if (!IERC20Minimal(address(token)).transfer(payout, c.amount)) revert ForwardFailed();
            emit ChequeCashed(c.planId, c.from, c.i, c.amount, payout, c.nonce);
            return true;
        }
        uint8 n = bounceCount[c.nonce];
        if (n < type(uint8).max) n++;
        bounceCount[c.nonce] = n;
        emit ChequeBounced(c.planId, c.from, c.i, c.nonce, n, keccak256(reason));
        return false;
    }

    /// @notice Relay a payer's gasless `CancelAuthorization`. Token reverts propagate.
    function cancel(address from, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external nonReentrant {
        token.cancelAuthorization(from, nonce, v, r, s);
        emit ChequeCancelled(from, nonce);
    }

    /// @dev Mirrors FiatToken v2.2's check: ERC-1271 for contract payers, else ecrecover with low-s and v ∈ {27, 28}.
    function _checkChequeSignature(Cheque memory c, uint8 v, bytes32 r, bytes32 s) private view {
        bytes32 structHash = keccak256(
            abi.encode(
                RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
                c.from,
                address(this),
                c.amount,
                c.validAfter,
                c.validBefore,
                c.nonce
            )
        );
        bytes32 digest =
            keccak256(abi.encodePacked("\x19\x01", IEIP712Domain(address(token)).DOMAIN_SEPARATOR(), structHash));

        address from = c.from;
        if (from.code.length > 0) {
            (bool ok, bytes memory ret) =
                from.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, abi.encodePacked(r, s, v))));
            if (!ok || ret.length < 32 || abi.decode(ret, (bytes4)) != IERC1271.isValidSignature.selector) {
                revert BadChequeSignature();
            }
            return;
        }
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) revert BadChequeSignature();
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0) || signer != from) revert BadChequeSignature();
    }

    // ───────────────────────────── admin ─────────────────────────────

    function setDomain(uint256 id, bytes32 domainHash) external {
        if (msg.sender != attestor) revert NotAttestor();
        merchants[id].domainHash = domainHash;
        emit DomainSet(id, domainHash);
    }

    function setAttestor(address attestor_) external onlyOwner {
        attestor = attestor_;
        emit AttestorSet(attestor_);
    }

    function setPQVerifier(address pqVerifier_) external onlyOwner {
        if (verifierLocked) revert VerifierLocked();
        if (pqVerifier_ == address(0)) revert ZeroAddress();
        pqVerifier = IPQVerifier(pqVerifier_);
        emit PQVerifierSet(pqVerifier_);
    }

    /// @notice One-way: after this, the owner can never swap the verifier.
    function lockVerifier() external onlyOwner {
        if (verifierLocked) revert VerifierLocked();
        verifierLocked = true;
        emit PQVerifierLocked(address(pqVerifier));
    }
}
