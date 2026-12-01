// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {ChequeRegistry} from "../../src/ChequeRegistry.sol";
import {IERC3009} from "../../src/interfaces/IERC3009.sol";
import {IPQVerifier} from "../../src/interfaces/IPQVerifier.sol";
import {MockFiatToken} from "../mocks/MockFiatToken.sol";
import {MockPQVerifier} from "../mocks/MockPQVerifier.sol";

contract Handler is Test {
    ChequeRegistry public reg;
    MockFiatToken public token;
    bytes public constant PQ_KEY = hex"0102";
    uint64 public constant DEADLINE = 4_000_000_000;
    uint256 public constant AMOUNT = 500_000;
    uint256 public planId;
    address public admin = makeAddr("admin");
    address[3] public payouts = [address(0xAA01), address(0xAA02), address(0xAA03)];
    uint256[3] public payerPks = [uint256(0x1111), 0x2222, 0x3333];

    // ghosts
    address public ghostPayout;
    address public ghostPending;
    uint256 public ghostScheduledAt;
    uint256 public ghostCashed;
    uint256 public ghostMinted;
    uint256 public ghostBurned;
    mapping(string => uint256) public calls;

    constructor(ChequeRegistry reg_, MockFiatToken token_) {
        reg = reg_;
        token = token_;
        bytes32 d = reg.pqDigest(reg.REGISTER(), 0, keccak256(abi.encode(admin, payouts[0], keccak256(PQ_KEY))), 0, DEADLINE);
        vm.startPrank(admin);
        reg.registerMerchant(PQ_KEY, payouts[0], DEADLINE, _pqSig(d));
        planId = reg.createPlan(1, AMOUNT, 60, 12, 60, "inv");
        vm.stopPrank();
        ghostPayout = payouts[0];
        for (uint256 k; k < 3; k++) _mint(vm.addr(payerPks[k]), 5e6);
    }

    function _pqSig(bytes32 d) internal pure returns (bytes memory) {
        return abi.encodePacked(keccak256(abi.encode(PQ_KEY, d)));
    }

    function _mint(address to, uint256 v) internal {
        token.mint(to, v);
        ghostMinted += v;
    }

    function _nonce() internal view returns (uint64 n) {
        (,,,,, n,) = reg.merchants(1);
    }

    // ─── actions ───

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 1, 150));
        calls["warp"]++;
    }

    /// Write cheque `i` of a fresh book that is due right now, and cash it (cash or bounce).
    function cash(uint256 who, uint256 i) external {
        uint256 pkey = payerPks[bound(who, 0, 2)];
        address payer = vm.addr(pkey);
        uint16 idx = uint16(bound(i, 0, 11));
        uint64 start = uint64(block.timestamp - 1 - uint256(idx) * 60);
        (uint256 va, uint256 vb) = reg.chequeWindow(planId, start, idx);
        bytes32 nonce = reg.chequeNonce(planId, payer, start, idx);
        if (token.authorizationState(payer, nonce)) return;
        bytes32 sh = keccak256(abi.encode(reg.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), payer, address(reg), AMOUNT, va, vb, nonce));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(pkey, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), sh)));
        bool ok = reg.tryCash(planId, payer, start, idx, v, r, s);
        if (ok) ghostCashed += AMOUNT;
        calls[ok ? "cashed" : "bounced"]++;
    }

    function drain(uint256 who) external {
        address payer = vm.addr(payerPks[bound(who, 0, 2)]);
        ghostBurned += token.balanceOf(payer);
        token.burnAll(payer);
        calls["drain"]++;
    }

    function topUp(uint256 who, uint256 amt) external {
        _mint(vm.addr(payerPks[bound(who, 0, 2)]), bound(amt, 1, 3e6));
        calls["topUp"]++;
    }

    function cancelCheque(uint256 who, bytes32 nonce) external {
        uint256 pkey = payerPks[bound(who, 0, 2)];
        address payer = vm.addr(pkey);
        if (token.authorizationState(payer, nonce)) return;
        bytes32 sh = keccak256(abi.encode(keccak256("CancelAuthorization(address authorizer,bytes32 nonce)"), payer, nonce));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(pkey, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), sh)));
        reg.cancel(payer, nonce, v, r, s);
        calls["cancel"]++;
    }

    function schedule(uint256 p) external {
        address np = payouts[bound(p, 0, 2)];
        bytes32 d = reg.pqDigest(reg.SCHEDULE_PAYOUT(), 1, keccak256(abi.encode(np)), _nonce(), DEADLINE);
        reg.schedulePayoutChange(1, np, PQ_KEY, DEADLINE, _pqSig(d));
        ghostPending = np;
        ghostScheduledAt = block.timestamp;
        calls["schedule"]++;
    }

    function cancelChange() external {
        if (ghostPending == address(0)) return;
        bytes32 d = reg.pqDigest(reg.CANCEL_PAYOUT_CHANGE(), 1, keccak256(""), _nonce(), DEADLINE);
        reg.cancelPayoutChange(1, PQ_KEY, DEADLINE, _pqSig(d));
        ghostPending = address(0);
        calls["cancelChange"]++;
    }

    function activate(bool waitOutDelay) external {
        if (waitOutDelay && ghostPending != address(0)) vm.warp(ghostScheduledAt + reg.routeDelay());
        try reg.activatePayout(1) {
            assertTrue(ghostPending != address(0), "activated without a pending change");
            assertGe(block.timestamp, ghostScheduledAt + reg.routeDelay(), "activated before routeDelay");
            ghostPayout = ghostPending;
            ghostPending = address(0);
            calls["activate"]++;
        } catch {
            calls["activate_reverted"]++;
        }
    }

    /// Attacker with the admin ECDSA key tries to redirect without the PQ key.
    function attackRedirect(uint256 p, bytes32 junk) external {
        address np = address(uint160(uint256(keccak256(abi.encode(p)))));
        vm.prank(admin);
        try reg.schedulePayoutChange(1, np, PQ_KEY, DEADLINE, abi.encodePacked(junk)) {
            revert("redirect without PQ sig succeeded");
        } catch {}
        calls["attack"]++;
    }
}

contract InvariantTest is Test {
    Handler internal h;
    ChequeRegistry internal reg;
    MockFiatToken internal token;

    function setUp() public {
        vm.warp(1_800_000_000);
        token = new MockFiatToken();
        reg = new ChequeRegistry(IERC3009(address(token)), IPQVerifier(address(new MockPQVerifier())), 120, address(0));
        h = new Handler(reg, token);
        targetContract(address(h));
    }

    function invariant_registry_holds_no_tusd8() public view {
        assertEq(token.balanceOf(address(reg)), 0);
    }

    function invariant_payout_only_changes_via_delayed_activate() public view {
        (,, address payout, address pending,,,) = reg.merchants(1);
        assertEq(payout, h.ghostPayout());
        assertEq(pending, h.ghostPending());
    }

    function invariant_conservation() public view {
        uint256 payers;
        for (uint256 k; k < 3; k++) payers += token.balanceOf(vm.addr(h.payerPks(k)));
        uint256 paid;
        for (uint256 k; k < 3; k++) paid += token.balanceOf(h.payouts(k));
        assertEq(paid, h.ghostCashed(), "payouts received != cashed");
        assertEq(payers + paid + h.ghostBurned(), h.ghostMinted(), "value created or lost");
    }

    function afterInvariant() external view {
        string[9] memory k = ["cashed", "bounced", "cancel", "schedule", "cancelChange", "activate", "activate_reverted", "drain", "attack"];
        for (uint256 j; j < k.length; j++) console.log(k[j], h.calls(k[j]));
    }
}
