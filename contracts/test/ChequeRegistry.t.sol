// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {stdStorage, StdStorage} from "forge-std/Test.sol";
import {ChequeRegistry} from "../src/ChequeRegistry.sol";
import {MLDSA65VerifierAdapter} from "../src/pq/MLDSA65VerifierAdapter.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {IPQVerifier} from "../src/interfaces/IPQVerifier.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";
import {MockWallet1271} from "./mocks/MockWallet1271.sol";

contract ChequeRegistryTest is Base {
    using stdStorage for StdStorage;

    MockFiatToken internal token;
    uint256 internal constant T0 = 1_800_000_000;
    uint256 internal constant PAYER_PK = 0xC0FFEE;
    address internal payer = vm.addr(PAYER_PK);
    uint256 internal constant AMOUNT = 500_000; // 0.5 tUSD8

    function setUp() public {
        vm.chainId(CHAIN_ID);
        vm.warp(T0);
        _loadVectors();
        _etchVerifier();
        token = new MockFiatToken();
        adapter = new MLDSA65VerifierAdapter(VERIFIER);
        _deployRegistry(address(token), address(adapter));
        token.mint(payer, 10_000_000);
    }

    // ───────────────────────── helpers ─────────────────────────

    function _plan() internal returns (uint256 planId) {
        registerM1();
        vm.prank(ADMIN1);
        planId = reg.createPlan(1, AMOUNT, 120, 3, 60, "Starter");
    }

    function _cash(uint256 planId, uint64 start, uint16 i) internal returns (bool) {
        Sig memory s = signCheque(address(token), PAYER_PK, planId, start, i);
        return reg.tryCash(planId, payer, start, i, s.v, s.r, s.s);
    }

    // ───────────────────────── constructor / digest ─────────────────────────

    function test_constructor() public view {
        assertEq(address(reg.token()), address(token));
        assertEq(address(reg.pqVerifier()), address(adapter));
        assertEq(reg.routeDelay(), ROUTE_DELAY);
        assertEq(reg.attestor(), attestor);
        assertEq(reg.owner(), address(this));
    }

    function test_constructor_zero() public {
        vm.expectRevert(ChequeRegistry.ZeroAddress.selector);
        new ChequeRegistry(IERC3009(address(0)), IPQVerifier(address(adapter)), 1, attestor);
        vm.expectRevert(ChequeRegistry.ZeroAddress.selector);
        new ChequeRegistry(IERC3009(address(token)), IPQVerifier(address(0)), 1, attestor);
    }

    // Parity: the TS digest builder (shared pqDigest) == the contract digest.
    function test_pqDigest_parity_with_ts_vectors() public view {
        bytes32 kA = keyHash("A");
        assertEq(
            reg.pqDigest(reg.REGISTER(), 0, keccak256(abi.encode(ADMIN1, P1, kA)), 0, DEADLINE), digest("reg_m1_A")
        );
        for (uint64 n = 1; n <= 3; n++) {
            string memory sfx = string.concat("_n", vm.toString(n), "_A");
            assertEq(
                reg.pqDigest(reg.SCHEDULE_PAYOUT(), 1, keccak256(abi.encode(P2)), n, DEADLINE),
                digest(string.concat("sched_P2", sfx))
            );
            assertEq(
                reg.pqDigest(reg.CANCEL_PAYOUT_CHANGE(), 1, keccak256(""), n, DEADLINE), digest(string.concat("cancel", sfx))
            );
            assertEq(
                reg.pqDigest(reg.ROTATE_KEY(), 1, keccak256(abi.encode(keyHash("B"))), n, DEADLINE),
                digest(string.concat("rotB", sfx))
            );
        }
        assertEq(reg.REGISTER(), keccak256("REGISTER"));
        assertEq(reg.PQ_DOMAIN(), keccak256("Chequebook/v1"));
    }

    // ───────────────────────── register ─────────────────────────

    function test_register() public {
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.MerchantRegistered(1, ADMIN1, P1, keyHash("A"));
        uint256 id = registerM1();
        assertEq(id, 1);
        (address admin, bytes32 h, address payout, address pend, uint64 pendAt, uint64 nonce, bytes32 dom) =
            reg.merchants(1);
        assertEq(admin, ADMIN1);
        assertEq(h, keyHash("A"));
        assertEq(payout, P1);
        assertEq(pend, address(0));
        assertEq(pendAt, 0);
        assertEq(nonce, 1);
        assertEq(dom, bytes32(0));
        assertEq(reg.merchantIdOf(ADMIN1), 1);
        assertEq(registerM2(), 2);
        assertEq(reg.merchantCount(), 2);
    }

    function test_register_reverts() public {
        bytes memory p = pk("A");
        bytes memory s = sig("reg_m1_A");
        vm.startPrank(ADMIN1);
        vm.expectRevert(ChequeRegistry.ZeroAddress.selector);
        reg.registerMerchant(p, address(0), DEADLINE, s);
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector); // signed for P1, not P2
        reg.registerMerchant(p, P2, DEADLINE, s);
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector); // deadline is signed
        reg.registerMerchant(p, P1, DEADLINE - 1, s);
        vm.stopPrank();
        vm.prank(ADMIN2); // admin is bound into the signature
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.registerMerchant(p, P1, DEADLINE, s);
        registerM1();
        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.AlreadyRegistered.selector);
        reg.registerMerchant(p, P1, DEADLINE, s);
        vm.warp(uint256(DEADLINE) + 1);
        vm.prank(ADMIN2);
        vm.expectRevert(ChequeRegistry.PQDeadlinePassed.selector);
        reg.registerMerchant(pk("C"), P1, DEADLINE, sig("reg_m2_C"));
    }

    // ───────────────────────── payout route ─────────────────────────

    function test_schedule_activate() public {
        registerM1();
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.RouteChangeScheduled(1, P2, uint64(T0 + ROUTE_DELAY));
        reg.schedulePayoutChange(1, P2, pk("A"), DEADLINE, sig("sched_P2_n1_A"));
        (,, address payout, address pend, uint64 at, uint64 nonce,) = reg.merchants(1);
        assertEq(payout, P1);
        assertEq(pend, P2);
        assertEq(at, T0 + ROUTE_DELAY);
        assertEq(nonce, 2);

        vm.expectRevert(ChequeRegistry.RouteDelayActive.selector);
        reg.activatePayout(1);
        vm.warp(T0 + ROUTE_DELAY);
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.RouteChanged(1, P1, P2);
        reg.activatePayout(1);
        (,, payout, pend, at,,) = reg.merchants(1);
        assertEq(payout, P2);
        assertEq(pend, address(0));
        assertEq(at, 0);
        vm.expectRevert(ChequeRegistry.NoPendingChange.selector);
        reg.activatePayout(1);
    }

    function test_schedule_reverts() public {
        registerM1();
        bytes memory a = pk("A");
        vm.expectRevert(ChequeRegistry.ZeroAddress.selector);
        reg.schedulePayoutChange(1, address(0), a, DEADLINE, sig("sched_P2_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQKey.selector);
        reg.schedulePayoutChange(1, P2, pk("B"), DEADLINE, sig("sched_P2_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQKey.selector); // unknown merchant
        reg.schedulePayoutChange(9, P2, a, DEADLINE, sig("sched_P2_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector); // signed for P2, sent for P3
        reg.schedulePayoutChange(1, P3, a, DEADLINE, sig("sched_P2_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector); // wrong nonce
        reg.schedulePayoutChange(1, P2, a, DEADLINE, sig("sched_P2_n2_A"));
        vm.warp(uint256(DEADLINE) + 1);
        vm.expectRevert(ChequeRegistry.PQDeadlinePassed.selector);
        reg.schedulePayoutChange(1, P2, a, DEADLINE, sig("sched_P2_n1_A"));
    }

    /// Q-Day drill A: stolen admin ECDSA key + forged ML-DSA signature.
    function test_drill_forged_pq_sig() public {
        registerM1();
        bytes memory forged = sig("sched_P3_n1_A");
        forged[1000] = bytes1(uint8(forged[1000]) ^ 0x55);
        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.schedulePayoutChange(1, P3, pk("A"), DEADLINE, forged);
        vm.prank(ADMIN1); // and the admin can't schedule without any PQ sig
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.schedulePayoutChange(1, P3, pk("A"), DEADLINE, "");
    }

    /// Q-Day drill B: replay an old valid PQ signature after the nonce moved.
    function test_drill_replayed_pq_sig() public {
        registerM1();
        reg.schedulePayoutChange(1, P2, pk("A"), DEADLINE, sig("sched_P2_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.schedulePayoutChange(1, P2, pk("A"), DEADLINE, sig("sched_P2_n1_A"));
    }

    function test_cross_merchant_pq_replay_fails() public {
        registerM1();
        registerM2();
        // merchant 2's valid signature (merchantId 2) is useless against merchant 1
        vm.expectRevert(ChequeRegistry.BadPQKey.selector);
        reg.schedulePayoutChange(1, P2, pk("C"), DEADLINE, sig("sched_P2_n1_m2_C"));
        reg.schedulePayoutChange(2, P2, pk("C"), DEADLINE, sig("sched_P2_n1_m2_C"));
    }

    function test_cancel_payout_change() public {
        registerM1();
        vm.expectRevert(ChequeRegistry.NoPendingChange.selector);
        reg.cancelPayoutChange(1, pk("A"), DEADLINE, sig("cancel_n1_A"));
        reg.schedulePayoutChange(1, P2, pk("A"), DEADLINE, sig("sched_P2_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.cancelPayoutChange(1, pk("A"), DEADLINE, sig("cancel_n1_A"));
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.RouteChangeCancelled(1);
        reg.cancelPayoutChange(1, pk("A"), DEADLINE, sig("cancel_n2_A"));
        (,, address payout, address pend, uint64 at, uint64 nonce,) = reg.merchants(1);
        assertEq(payout, P1);
        assertEq(pend, address(0));
        assertEq(at, 0);
        assertEq(nonce, 3);
        vm.warp(T0 + 1 days);
        vm.expectRevert(ChequeRegistry.NoPendingChange.selector);
        reg.activatePayout(1);
    }

    function test_rotate_key() public {
        registerM1();
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.PQKeyRotated(1, keyHash("A"), keyHash("B"));
        reg.rotatePQKey(1, pk("A"), pk("B"), DEADLINE, sig("rotB_n1_A"), sig("rotB_n1_B"));
        (, bytes32 h,,,, uint64 nonce,) = reg.merchants(1);
        assertEq(h, keyHash("B"));
        assertEq(nonce, 2);
        // old key is dead
        vm.expectRevert(ChequeRegistry.BadPQKey.selector);
        reg.schedulePayoutChange(1, P2, pk("A"), DEADLINE, sig("sched_P2_n2_A"));
        // new key works
        reg.schedulePayoutChange(1, P2, pk("B"), DEADLINE, sig("sched_P2_n2_B"));
    }

    function test_rotate_reverts() public {
        registerM1();
        bytes memory a = pk("A");
        bytes memory b = pk("B");
        vm.expectRevert(ChequeRegistry.BadPQKey.selector);
        reg.rotatePQKey(1, b, b, DEADLINE, sig("rotB_n1_B"), sig("rotB_n1_B"));
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector); // new key didn't sign
        reg.rotatePQKey(1, a, b, DEADLINE, sig("rotB_n1_A"), sig("rotB_n1_A"));
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector); // old key didn't sign
        reg.rotatePQKey(1, a, b, DEADLINE, sig("rotB_n1_B"), sig("rotB_n1_B"));
        vm.warp(uint256(DEADLINE) + 1);
        vm.expectRevert(ChequeRegistry.PQDeadlinePassed.selector);
        reg.rotatePQKey(1, a, b, DEADLINE, sig("rotB_n1_A"), sig("rotB_n1_B"));
    }

    // ───────────────────────── plans ─────────────────────────

    function test_createPlan() public {
        registerM1();
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.PlanCreated(1, 1, AMOUNT, 120, 3, 60, "Starter");
        vm.prank(ADMIN1);
        uint256 planId = reg.createPlan(1, AMOUNT, 120, 3, 60, "Starter");
        (uint256 mid, uint256 amt, uint64 iv, uint16 cnt, uint64 win, bool active) = reg.plans(planId);
        assertEq(mid, 1);
        assertEq(amt, AMOUNT);
        assertEq(iv, 120);
        assertEq(cnt, 3);
        assertEq(win, 60);
        assertTrue(active);
        assertEq(reg.planCount(), 1);
    }

    function test_createPlan_reverts() public {
        registerM1();
        vm.expectRevert(ChequeRegistry.NotAdmin.selector);
        reg.createPlan(1, AMOUNT, 120, 3, 60, "x");
        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.NotAdmin.selector); // unknown merchant
        reg.createPlan(7, AMOUNT, 120, 3, 60, "x");
        vm.startPrank(ADMIN1);
        vm.expectRevert(ChequeRegistry.InvalidPlan.selector);
        reg.createPlan(1, 0, 120, 3, 60, "x");
        vm.expectRevert(ChequeRegistry.InvalidPlan.selector);
        reg.createPlan(1, AMOUNT, 120, 0, 60, "x");
        vm.expectRevert(ChequeRegistry.InvalidPlan.selector);
        reg.createPlan(1, AMOUNT, 120, 13, 60, "x");
        vm.expectRevert(ChequeRegistry.InvalidPlan.selector);
        reg.createPlan(1, AMOUNT, 59, 3, 60, "x");
        vm.expectRevert(ChequeRegistry.InvalidPlan.selector);
        reg.createPlan(1, AMOUNT, 120, 3, 59, "x");
        reg.createPlan(1, AMOUNT, 60, 12, 60, "edge ok");
        vm.stopPrank();
    }

    function test_deactivatePlan() public {
        uint256 planId = _plan();
        vm.expectRevert(ChequeRegistry.NotAdmin.selector);
        reg.deactivatePlan(planId);
        vm.prank(ADMIN1);
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.PlanDeactivated(planId);
        reg.deactivatePlan(planId);
        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.PlanInactive.selector);
        reg.deactivatePlan(planId);
        vm.warp(T0 + 1);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, uint64(T0), 0);
        vm.expectRevert(ChequeRegistry.PlanInactive.selector);
        reg.tryCash(planId, payer, uint64(T0), 0, s.v, s.r, s.s);
    }

    // ───────────────────────── cheques ─────────────────────────

    function test_cheque_helpers() public {
        uint256 planId = _plan();
        (uint256 va, uint256 vb) = reg.chequeWindow(planId, uint64(T0), 2);
        assertEq(va, T0 + 240);
        assertEq(vb, T0 + 300);
        assertEq(reg.chequeNonce(planId, payer, uint64(T0), 2), keccak256(abi.encode(planId, payer, uint64(T0), uint16(2))));
    }

    function test_tryCash_success() public {
        uint256 planId = _plan();
        uint64 start = uint64(T0);
        vm.warp(T0 + 1);
        bytes32 nonce = reg.chequeNonce(planId, payer, start, 0);
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.ChequeCashed(planId, payer, 0, AMOUNT, P1, nonce);
        assertTrue(_cash(planId, start, 0));
        assertEq(token.balanceOf(P1), AMOUNT);
        assertEq(token.balanceOf(payer), 10_000_000 - AMOUNT);
        assertEq(token.balanceOf(address(reg)), 0);
        assertTrue(token.authorizationState(payer, nonce));
        assertEq(reg.bounceCount(nonce), 0);
    }

    function test_tryCash_timing() public {
        uint256 planId = _plan();
        uint64 start = uint64(T0);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, start, 1);
        vm.warp(T0 + 120); // == validAfter: token would reject, so NotDue (not a bounce)
        vm.expectRevert(ChequeRegistry.NotDue.selector);
        reg.tryCash(planId, payer, start, 1, s.v, s.r, s.s);
        vm.warp(T0 + 180); // == validBefore
        vm.expectRevert(ChequeRegistry.Expired.selector);
        reg.tryCash(planId, payer, start, 1, s.v, s.r, s.s);
        vm.warp(T0 + 179);
        assertTrue(reg.tryCash(planId, payer, start, 1, s.v, s.r, s.s));
    }

    function test_tryCash_bad_index_and_unknown_plan() public {
        uint256 planId = _plan();
        Sig memory s = signCheque(address(token), PAYER_PK, planId, uint64(T0), 0);
        vm.expectRevert(ChequeRegistry.BadIndex.selector);
        reg.tryCash(planId, payer, uint64(T0), 3, s.v, s.r, s.s);
        vm.expectRevert(ChequeRegistry.PlanInactive.selector);
        reg.tryCash(99, payer, uint64(T0), 0, s.v, s.r, s.s);
    }

    function test_tryCash_used_nonce_reverts() public {
        uint256 planId = _plan();
        vm.warp(T0 + 1);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, uint64(T0), 0);
        reg.tryCash(planId, payer, uint64(T0), 0, s.v, s.r, s.s);
        vm.expectRevert(ChequeRegistry.ChequeUsed.selector);
        reg.tryCash(planId, payer, uint64(T0), 0, s.v, s.r, s.s);
    }

    function test_tryCash_bad_signatures_revert_not_bounce() public {
        uint256 planId = _plan();
        vm.warp(T0 + 1);
        uint64 st = uint64(T0);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, st, 0);
        Sig memory other = signCheque(address(token), 0xBAD, planId, st, 0); // signed by someone else
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector);
        reg.tryCash(planId, payer, st, 0, other.v, other.r, other.s);
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector); // garbage
        reg.tryCash(planId, payer, st, 0, 27, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector); // bad v
        reg.tryCash(planId, payer, st, 0, 29, s.r, s.s);
        // malleated high-s twin of a valid sig
        bytes32 highS = bytes32(0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141 - uint256(s.s));
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector);
        reg.tryCash(planId, payer, st, 0, s.v == 27 ? 28 : 27, s.r, highS);
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector); // ecrecover -> 0
        reg.tryCash(planId, payer, st, 0, 27, bytes32(0), bytes32(0));
        assertEq(reg.bounceCount(reg.chequeNonce(planId, payer, st, 0)), 0);
    }

    function test_bounce_then_retry() public {
        uint256 planId = _plan();
        uint64 st = uint64(T0);
        vm.warp(T0 + 1);
        token.burnAll(payer);
        bytes32 nonce = reg.chequeNonce(planId, payer, st, 0);
        bytes32 reason = keccak256(abi.encodeWithSignature("Error(string)", "ERC20: transfer amount exceeds balance"));
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.ChequeBounced(planId, payer, 0, nonce, 1, reason);
        assertFalse(_cash(planId, st, 0));
        assertEq(reg.bounceCount(nonce), 1);
        assertFalse(token.authorizationState(payer, nonce)); // bounce never consumes the cheque
        assertFalse(_cash(planId, st, 0));
        assertEq(reg.bounceCount(nonce), 2);
        token.mint(payer, AMOUNT); // topped up
        assertTrue(_cash(planId, st, 0));
        assertEq(token.balanceOf(P1), AMOUNT); // charged once
        assertEq(token.balanceOf(address(reg)), 0);
    }

    function test_bounceCount_saturates() public {
        uint256 planId = _plan();
        uint64 st = uint64(T0);
        vm.warp(T0 + 1);
        token.burnAll(payer);
        bytes32 nonce = reg.chequeNonce(planId, payer, st, 0);
        stdstore.target(REGISTRY).sig("bounceCount(bytes32)").with_key(nonce).checked_write(uint256(255));
        assertEq(reg.bounceCount(nonce), 255);
        _cash(planId, st, 0);
        assertEq(reg.bounceCount(nonce), 255);
    }

    function test_forward_failure_reverts_whole_tx() public {
        uint256 planId = _plan();
        vm.warp(T0 + 1);
        token.setFailTransfer(true);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, uint64(T0), 0);
        vm.expectRevert(ChequeRegistry.ForwardFailed.selector);
        reg.tryCash(planId, payer, uint64(T0), 0, s.v, s.r, s.s);
        assertFalse(token.authorizationState(payer, reg.chequeNonce(planId, payer, uint64(T0), 0)));
    }

    function test_cheque_cannot_be_cashed_directly_on_token() public {
        uint256 planId = _plan();
        vm.warp(T0 + 1);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, uint64(T0), 0);
        (uint256 va, uint256 vb) = reg.chequeWindow(planId, uint64(T0), 0);
        bytes32 nonce = reg.chequeNonce(planId, payer, uint64(T0), 0);
        vm.prank(ADMIN1); // even the merchant admin
        vm.expectRevert("FiatTokenV2: caller must be the payee");
        token.receiveWithAuthorization(payer, address(reg), AMOUNT, va, vb, nonce, s.v, s.r, s.s);
    }

    function test_payout_change_before_delay_does_not_route_money() public {
        uint256 planId = _plan();
        reg.schedulePayoutChange(1, P3, pk("A"), DEADLINE, sig("sched_P3_n1_A"));
        vm.warp(T0 + 1);
        _cash(planId, uint64(T0), 0);
        assertEq(token.balanceOf(P1), AMOUNT);
        assertEq(token.balanceOf(P3), 0);
        vm.warp(T0 + ROUTE_DELAY + 1);
        reg.activatePayout(1);
        _cash(planId, uint64(T0), 1);
        assertEq(token.balanceOf(P3), AMOUNT);
    }

    function test_erc1271_payer() public {
        uint256 planId = _plan();
        MockWallet1271 w = new MockWallet1271();
        token.mint(address(w), AMOUNT);
        uint64 st = uint64(T0);
        vm.warp(T0 + 1);
        (uint256 va, uint256 vb) = reg.chequeWindow(planId, st, 0);
        bytes32 nonce = reg.chequeNonce(planId, address(w), st, 0);
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector); // not approved yet
        reg.tryCash(planId, address(w), st, 0, 0, bytes32(0), bytes32(0));
        w.approve(chequeDigest(address(token), address(w), AMOUNT, va, vb, nonce));
        assertTrue(reg.tryCash(planId, address(w), st, 0, 0, bytes32(0), bytes32(0)));
        assertEq(token.balanceOf(P1), AMOUNT);
    }

    function test_cancel() public {
        uint256 planId = _plan();
        bytes32 nonce = reg.chequeNonce(planId, payer, uint64(T0), 2);
        Sig memory c = signCancel(address(token), PAYER_PK, nonce);
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.ChequeCancelled(payer, nonce);
        reg.cancel(payer, nonce, c.v, c.r, c.s);
        assertTrue(token.authorizationState(payer, nonce));
        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        reg.cancel(payer, nonce, c.v, c.r, c.s);
        vm.warp(T0 + 241);
        Sig memory s = signCheque(address(token), PAYER_PK, planId, uint64(T0), 2);
        vm.expectRevert(ChequeRegistry.ChequeUsed.selector);
        reg.tryCash(planId, payer, uint64(T0), 2, s.v, s.r, s.s);
    }

    function test_cancel_bad_sig_propagates() public {
        Sig memory c = signCancel(address(token), 0xBAD, bytes32(uint256(1)));
        vm.expectRevert("FiatTokenV2: invalid signature");
        reg.cancel(payer, bytes32(uint256(1)), c.v, c.r, c.s);
    }

    // ───────────────────────── admin ─────────────────────────

    function test_setDomain() public {
        registerM1();
        vm.expectRevert(ChequeRegistry.NotAttestor.selector);
        reg.setDomain(1, keccak256("northwind.dev"));
        vm.prank(attestor);
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.DomainSet(1, keccak256("northwind.dev"));
        reg.setDomain(1, keccak256("northwind.dev"));
        (,,,,,, bytes32 dom) = reg.merchants(1);
        assertEq(dom, keccak256("northwind.dev"));
    }

    function test_owner_functions() public {
        address newAtt = makeAddr("att2");
        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.NotOwner.selector);
        reg.setAttestor(newAtt);
        reg.setAttestor(newAtt);
        assertEq(reg.attestor(), newAtt);

        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.NotOwner.selector);
        reg.setPQVerifier(address(1));
        vm.expectRevert(ChequeRegistry.ZeroAddress.selector);
        reg.setPQVerifier(address(0));
        MLDSA65VerifierAdapter a2 = new MLDSA65VerifierAdapter(VERIFIER);
        reg.setPQVerifier(address(a2));
        assertEq(address(reg.pqVerifier()), address(a2));

        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.NotOwner.selector);
        reg.lockVerifier();
        vm.expectEmit(REGISTRY);
        emit ChequeRegistry.PQVerifierLocked(address(a2));
        reg.lockVerifier();
        assertTrue(reg.verifierLocked());
        vm.expectRevert(ChequeRegistry.VerifierLocked.selector);
        reg.setPQVerifier(address(adapter));
        vm.expectRevert(ChequeRegistry.VerifierLocked.selector);
        reg.lockVerifier();
    }
}
