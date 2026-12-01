// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ChequeRegistry} from "../src/ChequeRegistry.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {IPQVerifier} from "../src/interfaces/IPQVerifier.sol";

/// @notice Exports Solidity-computed vectors to test/fixtures/parity.json for the @chequebook/shared vitest
///         parity suite (Solidity → TS direction; pq-vectors.json covers TS → Solidity).
///         Uses the DEPLOYED registry address and chain id, and the real tUSD8 EIP-712 domain.
contract ParityExport is Test {
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    address constant REGISTRY = 0x2eaa68A154b7C8535012B678fd863921b0C84aff; // Aevum deployment (BE-2)
    bytes32 constant TUSD8_DOMAIN_SEPARATOR = 0x7838e6c46f8f9874236c9747d9896552a03d22c7c3e701b198879de2cb658022;
    bytes32 constant CANCEL_TYPEHASH = keccak256("CancelAuthorization(address authorizer,bytes32 nonce)");

    ChequeRegistry reg;
    string out = "parity";

    function setUp() public {
        vm.chainId(44005);
        deployCodeTo(
            "ChequeRegistry.sol:ChequeRegistry", abi.encode(TUSD8, address(0xC16A), uint64(120), address(0)), REGISTRY
        );
        reg = ChequeRegistry(REGISTRY);
    }

    function _domainSeparator() internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("tUSD8"),
                keccak256("2"),
                uint256(44005),
                TUSD8
            )
        );
    }

    function _setPlan(uint256 planId, uint256 amount, uint64 interval, uint64 window) internal {
        bytes32 slot = keccak256(abi.encode(planId, uint256(4))); // `plans` mapping (storage slot 4)
        vm.store(REGISTRY, slot, bytes32(planId));
        vm.store(REGISTRY, bytes32(uint256(slot) + 1), bytes32(amount));
        vm.store(
            REGISTRY,
            bytes32(uint256(slot) + 2),
            bytes32(uint256(interval) | (uint256(12) << 64) | (uint256(window) << 80) | (uint256(1) << 144))
        );
        (, uint256 amt, uint64 iv, uint16 cnt, uint64 win, bool active) = reg.plans(planId);
        assertEq(amt, amount);
        assertEq(iv, interval);
        assertEq(cnt, 12);
        assertEq(win, window);
        assertTrue(active);
    }

    function _digests(address payer, uint256 amount, uint256 va, uint256 vb, bytes32 nonce)
        internal
        view
        returns (bytes32 rDigest, bytes32 cDigest)
    {
        bytes32 structHash = keccak256(
            abi.encode(reg.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), payer, REGISTRY, amount, va, vb, nonce)
        );
        rDigest = keccak256(abi.encodePacked("\x19\x01", TUSD8_DOMAIN_SEPARATOR, structHash));
        cDigest = keccak256(
            abi.encodePacked("\x19\x01", TUSD8_DOMAIN_SEPARATOR, keccak256(abi.encode(CANCEL_TYPEHASH, payer, nonce)))
        );
    }

    struct C {
        uint256 planId;
        address payer;
        uint64 start;
        uint16 i;
        uint256 amount;
        uint64 interval;
        uint64 window;
        uint256 va;
        uint256 vb;
        bytes32 nonce;
        bytes32 rDigest;
        bytes32 cDigest;
    }

    function _vals(uint256 planId, address payer, uint64 start, uint16 i) internal view returns (C memory c) {
        c.planId = planId;
        c.payer = payer;
        c.start = start;
        c.i = i;
        (, c.amount, c.interval,, c.window,) = reg.plans(planId);
        (c.va, c.vb) = reg.chequeWindow(planId, start, i);
        c.nonce = reg.chequeNonce(planId, payer, start, i);
        (c.rDigest, c.cDigest) = _digests(payer, c.amount, c.va, c.vb, c.nonce);
    }

    function _cheque(uint256 n, uint256 planId, address payer, uint64 start, uint16 i)
        internal
        returns (string memory)
    {
        C memory c = _vals(planId, payer, start, i);
        string memory o = string.concat("c", vm.toString(n));
        vm.serializeUint(o, "planId", c.planId);
        vm.serializeAddress(o, "payer", c.payer);
        vm.serializeString(o, "startTime", vm.toString(uint256(c.start)));
        vm.serializeUint(o, "i", c.i);
        vm.serializeString(o, "amount", vm.toString(c.amount));
        vm.serializeString(o, "interval", vm.toString(uint256(c.interval)));
        vm.serializeString(o, "cashWindow", vm.toString(uint256(c.window)));
        vm.serializeString(o, "validAfter", vm.toString(c.va));
        vm.serializeString(o, "validBefore", vm.toString(c.vb));
        vm.serializeBytes32(o, "nonce", c.nonce);
        vm.serializeBytes32(o, "receiveDigest", c.rDigest);
        return vm.serializeBytes32(o, "cancelDigest", c.cDigest);
    }

    function _pq(uint256 a, string memory name, bytes32 action, bytes32 paramsHash) internal returns (string memory) {
        uint256 mid = a == 0 ? 0 : 7;
        uint64 dl = uint64(1_900_000_000 + a);
        string memory o = string.concat("p", vm.toString(a));
        vm.serializeString(o, "action", name);
        vm.serializeBytes32(o, "actionId", action);
        vm.serializeUint(o, "merchantId", mid);
        vm.serializeBytes32(o, "paramsHash", paramsHash);
        vm.serializeUint(o, "pqNonce", a);
        vm.serializeUint(o, "deadline", dl);
        return vm.serializeBytes32(o, "digest", reg.pqDigest(action, mid, paramsHash, uint64(a), dl));
    }

    function test_export_parity_vectors() public {
        assertEq(_domainSeparator(), TUSD8_DOMAIN_SEPARATOR, "domain formula != on-chain tUSD8 DOMAIN_SEPARATOR");

        _setPlan(1, 500_000, 120, 300);
        _setPlan(2, 1, 60, 60);
        _setPlan(3, 123_456_789, 30 days, 3 days);
        address[3] memory payers =
            [address(0x1111), 0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7, address(type(uint160).max)];
        uint64[3] memory starts = [uint64(1_800_000_000), 1, type(uint64).max / 4];

        string memory cheques;
        uint256 n;
        for (uint256 k; k < 3; k++) {
            for (uint16 i; i < 12; i += 5) {
                cheques = vm.serializeString("cheques", vm.toString(n), _cheque(n, k + 1, payers[k], starts[k], i));
                n++;
            }
        }

        string memory pq;
        pq = vm.serializeString(
            "pq",
            "REGISTER",
            _pq(0, "REGISTER", reg.REGISTER(), keccak256(abi.encode(address(0xA1), address(0xB2), keccak256("pk"))))
        );
        pq = vm.serializeString(
            "pq",
            "SCHEDULE_PAYOUT",
            _pq(1, "SCHEDULE_PAYOUT", reg.SCHEDULE_PAYOUT(), keccak256(abi.encode(address(0xB3))))
        );
        pq = vm.serializeString(
            "pq", "CANCEL_PAYOUT_CHANGE", _pq(2, "CANCEL_PAYOUT_CHANGE", reg.CANCEL_PAYOUT_CHANGE(), keccak256(""))
        );
        pq = vm.serializeString(
            "pq", "ROTATE_KEY", _pq(3, "ROTATE_KEY", reg.ROTATE_KEY(), keccak256(abi.encode(keccak256("pk2"))))
        );

        vm.serializeAddress(out, "registry", REGISTRY);
        vm.serializeUint(out, "chainId", 44005);
        vm.serializeBytes32(out, "tusd8DomainSeparator", TUSD8_DOMAIN_SEPARATOR);
        vm.serializeString(out, "cheques", cheques);
        string memory json = vm.serializeString(out, "pq", pq);
        vm.writeJson(json, "./test/fixtures/parity.json");
    }
}
