// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ChequeRegistry} from "../src/ChequeRegistry.sol";
import {MLDSA65VerifierAdapter} from "../src/pq/MLDSA65VerifierAdapter.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {IPQVerifier} from "../src/interfaces/IPQVerifier.sol";

interface ITokenLike {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function balanceOf(address) external view returns (uint256);
    function authorizationState(address, bytes32) external view returns (bool);
}

/// @dev Scenario constants MUST match scripts/pq-vectors.ts.
abstract contract Base is Test {
    uint256 internal constant CHAIN_ID = 44005;
    address internal constant REGISTRY = 0x00000000000000000000000000000000C4E9B001;
    address internal constant VERIFIER = 0x3066c6fff86d50FcEC743A6CD9f363e710919919;
    uint64 internal constant DEADLINE = 4_000_000_000;
    uint64 internal constant ROUTE_DELAY = 120;
    uint256 internal constant ADMIN1_PK = 0xA11CE;
    uint256 internal constant ADMIN2_PK = 0xB0B;
    address internal constant P1 = address(0x1001);
    address internal constant P2 = address(0x1002);
    address internal constant P3 = address(0x1003);

    bytes32 internal constant CANCEL_TYPEHASH = keccak256("CancelAuthorization(address authorizer,bytes32 nonce)");

    address internal ADMIN1 = vm.addr(ADMIN1_PK);
    address internal ADMIN2 = vm.addr(ADMIN2_PK);
    address internal attestor = makeAddr("attestor");

    string internal vectors;
    ChequeRegistry internal reg;
    MLDSA65VerifierAdapter internal adapter;

    function _loadVectors() internal {
        vectors = vm.readFile("test/fixtures/pq-vectors.json");
        assertEq(vm.parseJsonUint(vectors, ".meta.chainId"), CHAIN_ID);
        assertEq(vm.parseJsonAddress(vectors, ".meta.registry"), REGISTRY);
        assertEq(vm.parseJsonAddress(vectors, ".meta.admin1"), ADMIN1);
        assertEq(vm.parseJsonAddress(vectors, ".meta.admin2"), ADMIN2);
    }

    function _etchVerifier() internal {
        vm.etch(VERIFIER, vm.parseBytes(string.concat("0x", vm.readFile("test/fixtures/mldsa65_v3.hex"))));
    }

    function _deployRegistry(address token, address pq) internal {
        deployCodeTo("ChequeRegistry.sol:ChequeRegistry", abi.encode(token, pq, ROUTE_DELAY, attestor), REGISTRY);
        reg = ChequeRegistry(REGISTRY);
    }

    function pk(string memory k) internal view returns (bytes memory) {
        return vm.parseJsonBytes(vectors, string.concat(".keys.", k, ".pk"));
    }

    function keyHash(string memory k) internal view returns (bytes32) {
        return vm.parseJsonBytes32(vectors, string.concat(".keys.", k, ".hash"));
    }

    function sig(string memory name) internal view returns (bytes memory) {
        return vm.parseJsonBytes(vectors, string.concat(".sigs.", name, ".sig"));
    }

    function digest(string memory name) internal view returns (bytes32) {
        return vm.parseJsonBytes32(vectors, string.concat(".sigs.", name, ".digest"));
    }

    function registerM1() internal returns (uint256 id) {
        vm.prank(ADMIN1);
        id = reg.registerMerchant(pk("A"), P1, DEADLINE, sig("reg_m1_A"));
    }

    function registerM2() internal returns (uint256 id) {
        vm.prank(ADMIN2);
        id = reg.registerMerchant(pk("C"), P1, DEADLINE, sig("reg_m2_C"));
    }

    // ─── cheques ───

    function chequeDigest(address token, address from, uint256 value, uint256 va, uint256 vb, bytes32 nonce)
        internal
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(reg.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, address(reg), value, va, vb, nonce)
        );
        return keccak256(abi.encodePacked("\x19\x01", ITokenLike(token).DOMAIN_SEPARATOR(), structHash));
    }

    struct Sig {
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @dev Signs cheque `i` of (planId, payer, startTime) exactly as the frontend will.
    function signCheque(address token, uint256 payerPk, uint256 planId, uint64 startTime, uint16 i)
        internal
        view
        returns (Sig memory out)
    {
        (out.v, out.r, out.s) = vm.sign(payerPk, _chequeDigestFor(token, vm.addr(payerPk), planId, startTime, i));
    }

    function _chequeDigestFor(address token, address payer, uint256 planId, uint64 startTime, uint16 i)
        internal
        view
        returns (bytes32)
    {
        (uint256 va, uint256 vb) = reg.chequeWindow(planId, startTime, i);
        (, uint256 amount,,,,) = reg.plans(planId);
        bytes32 nonce = reg.chequeNonce(planId, payer, startTime, i);
        return chequeDigest(token, payer, amount, va, vb, nonce);
    }

    function signCancel(address token, uint256 payerPk, bytes32 nonce) internal view returns (Sig memory out) {
        bytes32 structHash = keccak256(abi.encode(CANCEL_TYPEHASH, vm.addr(payerPk), nonce));
        bytes32 d = keccak256(abi.encodePacked("\x19\x01", ITokenLike(token).DOMAIN_SEPARATOR(), structHash));
        (out.v, out.r, out.s) = vm.sign(payerPk, d);
    }
}
