// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {ChequeRegistry} from "../src/ChequeRegistry.sol";
import {MockFiatToken} from "./mocks/MockFiatToken.sol";
import {MockPQVerifier} from "./mocks/MockPQVerifier.sol";

/// @dev Cheque-side fuzzing. PQ is irrelevant here, so the cheap mock verifier is used for registration.
contract FuzzTest is Base {
    MockFiatToken internal token;
    MockPQVerifier internal mockPq;
    uint256 internal constant T0 = 1_800_000_000;
    uint256 internal constant PAYER_PK = 0xC0FFEE;
    address internal payer = vm.addr(PAYER_PK);
    uint256 internal plan1;
    uint256 internal plan2;

    function setUp() public {
        vm.chainId(CHAIN_ID);
        vm.warp(T0);
        token = new MockFiatToken();
        mockPq = new MockPQVerifier();
        _deployRegistry(address(token), address(mockPq));
        bytes memory k = hex"01";
        bytes32 d = reg.pqDigest(reg.REGISTER(), 0, keccak256(abi.encode(ADMIN1, P1, keccak256(k))), 0, DEADLINE);
        vm.startPrank(ADMIN1);
        reg.registerMerchant(k, P1, DEADLINE, abi.encodePacked(keccak256(abi.encode(k, d))));
        plan1 = reg.createPlan(1, 500_000, 120, 12, 60, "a");
        plan2 = reg.createPlan(1, 500_000, 120, 12, 60, "b"); // identical terms, different id
        vm.stopPrank();
        token.mint(payer, 100e6);
    }

    /// A cheque signed for (plan1, start, i) can never be cashed with any other (start', i').
    function testFuzz_tampered_cheque_never_cashes(uint64 start, uint16 i, uint64 start2, uint16 i2, uint32 dt) public {
        start = uint64(bound(start, T0 - 30 days, T0 + 30 days));
        i = uint16(bound(i, 0, 11));
        i2 = uint16(bound(i2, 0, 11));
        start2 = uint64(bound(start2, T0 - 30 days, T0 + 30 days));
        vm.assume(start2 != start || i2 != i);
        Sig memory s = signCheque(address(token), PAYER_PK, plan1, start, i);
        (uint256 va2,) = reg.chequeWindow(plan1, start2, i2);
        vm.warp(va2 + bound(dt, 1, 59)); // inside the tampered cheque's window
        uint256 before = token.balanceOf(P1);
        try reg.tryCash(plan1, payer, start2, i2, s.v, s.r, s.s) {
            revert("tampered cheque cashed or bounced");
        } catch (bytes memory err) {
            assertEq(bytes4(err), ChequeRegistry.BadChequeSignature.selector);
        }
        assertEq(token.balanceOf(P1), before);
    }

    /// A cheque for plan1 can't be replayed against plan2 (same terms).
    function testFuzz_cross_plan_replay_fails(uint64 start, uint16 i, uint32 dt) public {
        start = uint64(bound(start, T0, T0 + 30 days));
        i = uint16(bound(i, 0, 11));
        Sig memory s = signCheque(address(token), PAYER_PK, plan1, start, i);
        (uint256 va,) = reg.chequeWindow(plan1, start, i);
        vm.warp(va + bound(dt, 1, 59));
        vm.expectRevert(ChequeRegistry.BadChequeSignature.selector);
        reg.tryCash(plan2, payer, start, i, s.v, s.r, s.s);
        assertTrue(reg.tryCash(plan1, payer, start, i, s.v, s.r, s.s));
    }

    /// Cashing at or before the cheque date is always NotDue; at/after validBefore always Expired.
    function testFuzz_timing(uint64 start, uint16 i, uint256 t) public {
        start = uint64(bound(start, T0, T0 + 365 days));
        i = uint16(bound(i, 0, 11));
        Sig memory s = signCheque(address(token), PAYER_PK, plan1, start, i);
        (uint256 va, uint256 vb) = reg.chequeWindow(plan1, start, i);
        t = bound(t, 0, vb + 365 days);
        vm.warp(t);
        if (t <= va) vm.expectRevert(ChequeRegistry.NotDue.selector);
        else if (t >= vb) vm.expectRevert(ChequeRegistry.Expired.selector);
        reg.tryCash(plan1, payer, start, i, s.v, s.r, s.s);
        assertEq(token.balanceOf(address(reg)), 0);
    }

    /// Whatever the payer's balance, a cash attempt either pays exactly `amount` to the payout or bounces; never partial.
    function testFuzz_exact_amount_or_bounce(uint256 bal) public {
        bal = bound(bal, 0, 2_000_000);
        token.burnAll(payer);
        token.mint(payer, bal);
        Sig memory s = signCheque(address(token), PAYER_PK, plan1, uint64(T0), 0);
        vm.warp(T0 + 1);
        bool cashed = reg.tryCash(plan1, payer, uint64(T0), 0, s.v, s.r, s.s);
        assertEq(cashed, bal >= 500_000);
        assertEq(token.balanceOf(P1), cashed ? 500_000 : 0);
        assertEq(token.balanceOf(payer), cashed ? bal - 500_000 : bal);
        assertEq(token.balanceOf(address(reg)), 0);
    }
}
