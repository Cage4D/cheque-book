// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base, ITokenLike} from "../Base.t.sol";
import {console} from "forge-std/Test.sol";
import {ChequeRegistry} from "../../src/ChequeRegistry.sol";
import {MLDSA65VerifierAdapter} from "../../src/pq/MLDSA65VerifierAdapter.sol";
import {IERC3009} from "../../src/interfaces/IERC3009.sol";

/// @notice Runs against Aevum state: the real tUSD8 (FiatToken v2.2) and the real deployed ML-DSA-65 verifier.
///         Run: FORK=true forge test --match-path 'test/fork/*' -vv   (skipped otherwise)
contract AevumForkTest is Base {
    address internal constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    uint256 internal constant PAYER_PK = 0xC0FFEE;
    address internal payer = vm.addr(PAYER_PK);
    uint256 internal constant AMOUNT = 500_000;
    ITokenLike internal t = ITokenLike(TUSD8);

    function setUp() public {
        if (!vm.envOr("FORK", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("RPC_URL", string("https://rpc-test.qday.info")));
        assertEq(block.chainid, CHAIN_ID);
        assertGt(VERIFIER.code.length, 0);
        _loadVectors();
        adapter = new MLDSA65VerifierAdapter(VERIFIER);
        _deployRegistry(TUSD8, address(adapter));
        deal(TUSD8, payer, 10 * AMOUNT);
        assertEq(t.balanceOf(payer), 10 * AMOUNT);
    }

    /// Gas of the last external call frame only (excludes test-side JSON/fixture overhead and intrinsic tx cost).
    function _gas(string memory label) internal view {
        console.log(string.concat("gas ", label), vm.lastCallGas().gasTotalUsed);
    }

    function test_fork_full_flow() public {
        // register (real ML-DSA-65 verify)
        bytes memory pkA = pk("A");
        bytes memory regSig = sig("reg_m1_A");
        vm.prank(ADMIN1);
        reg.registerMerchant(pkA, P1, DEADLINE, regSig);
        _gas("registerMerchant");

        vm.prank(ADMIN1);
        uint256 planId = reg.createPlan(1, AMOUNT, 120, 3, 60, "Starter");
        _gas("createPlan");

        uint64 st = uint64(block.timestamp);
        // boundary: at exactly validAfter the real token rejects, so the registry says NotDue (not a bounce)
        Sig memory s0 = signCheque(TUSD8, PAYER_PK, planId, st, 0);
        vm.expectRevert(ChequeRegistry.NotDue.selector);
        reg.tryCash(planId, payer, st, 0, s0.v, s0.r, s0.s);
        {
            (uint256 va, uint256 vb) = reg.chequeWindow(planId, st, 0);
            bytes32 n0 = reg.chequeNonce(planId, payer, st, 0);
            vm.prank(REGISTRY);
            vm.expectRevert("FiatTokenV2: authorization is not yet valid");
            IERC3009(TUSD8).receiveWithAuthorization(payer, REGISTRY, AMOUNT, va, vb, n0, s0.v, s0.r, s0.s);
            // no bypass: anyone else submitting the cheque is rejected by the real token
            vm.warp(va + 1);
            vm.prank(ADMIN1);
            vm.expectRevert("FiatTokenV2: caller must be the payee");
            IERC3009(TUSD8).receiveWithAuthorization(payer, REGISTRY, AMOUNT, va, vb, n0, s0.v, s0.r, s0.s);
        }

        // cash #0
        assertTrue(reg.tryCash(planId, payer, st, 0, s0.v, s0.r, s0.s));
        _gas("tryCash (cashed)");
        assertEq(t.balanceOf(P1), AMOUNT);
        assertEq(t.balanceOf(REGISTRY), 0);

        // bounce #1, then retry after top-up
        vm.warp(st + 121);
        deal(TUSD8, payer, 0);
        Sig memory s1 = signCheque(TUSD8, PAYER_PK, planId, st, 1);
        assertFalse(reg.tryCash(planId, payer, st, 1, s1.v, s1.r, s1.s));
        _gas("tryCash (bounced)");
        bytes32 n1 = reg.chequeNonce(planId, payer, st, 1);
        assertEq(reg.bounceCount(n1), 1);
        deal(TUSD8, payer, AMOUNT);
        assertTrue(reg.tryCash(planId, payer, st, 1, s1.v, s1.r, s1.s));
        assertEq(t.balanceOf(P1), 2 * AMOUNT);
        assertEq(t.balanceOf(REGISTRY), 0);

        // cancel #2 (gasless for payer; relayer submits)
        bytes32 n2 = reg.chequeNonce(planId, payer, st, 2);
        Sig memory c = signCancel(TUSD8, PAYER_PK, n2);
        reg.cancel(payer, n2, c.v, c.r, c.s);
        _gas("cancel");
        assertTrue(t.authorizationState(payer, n2));
        vm.warp(st + 241);
        Sig memory s2 = signCheque(TUSD8, PAYER_PK, planId, st, 2);
        vm.expectRevert(ChequeRegistry.ChequeUsed.selector);
        reg.tryCash(planId, payer, st, 2, s2.v, s2.r, s2.s);
    }

    function test_fork_pq_route_and_drill() public {
        registerM1();
        // drill A: stolen admin key + forged ML-DSA sig
        bytes memory forged = sig("sched_P3_n1_A");
        forged[1000] = bytes1(uint8(forged[1000]) ^ 0x55);
        vm.prank(ADMIN1);
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.schedulePayoutChange(1, P3, pk("A"), DEADLINE, forged);
        bytes memory a = pk("A");
        bytes memory sch = sig("sched_P2_n1_A");
        reg.schedulePayoutChange(1, P2, a, DEADLINE, sch);
        _gas("schedulePayoutChange");

        // drill B: replay the old valid sig
        vm.expectRevert(ChequeRegistry.BadPQSignature.selector);
        reg.schedulePayoutChange(1, P2, pk("A"), DEADLINE, sig("sched_P2_n1_A"));
        bytes memory cs = sig("cancel_n2_A");
        reg.cancelPayoutChange(1, a, DEADLINE, cs);
        _gas("cancelPayoutChange");
        reg.schedulePayoutChange(1, P3, pk("A"), DEADLINE, sig("sched_P3_n3_A"));
        vm.warp(block.timestamp + ROUTE_DELAY);
        reg.activatePayout(1);
        _gas("activatePayout");
        (,, address payout,,,,) = reg.merchants(1);
        assertEq(payout, P3);
    }

    function test_fork_rotate() public {
        registerM1();
        bytes memory a = pk("A");
        bytes memory b = pk("B");
        bytes memory sa = sig("rotB_n1_A");
        bytes memory sb = sig("rotB_n1_B");
        reg.rotatePQKey(1, a, b, DEADLINE, sa, sb);
        _gas("rotatePQKey (2 verifies)");
        reg.schedulePayoutChange(1, P2, pk("B"), DEADLINE, sig("sched_P2_n2_B"));
    }
}
