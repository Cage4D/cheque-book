// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./Base.t.sol";
import {MLDSA65VerifierAdapter} from "../src/pq/MLDSA65VerifierAdapter.sol";

contract RevertingVerifier {
    fallback() external {
        revert("nope");
    }
}

contract ShortReturnVerifier {
    fallback() external {
        assembly {
            mstore(0, 1)
            return(0, 31)
        }
    }
}

contract AdapterTest is Base {
    function setUp() public {
        vm.chainId(CHAIN_ID);
        _loadVectors();
        _etchVerifier();
        adapter = new MLDSA65VerifierAdapter(VERIFIER);
    }

    function test_scheme() public view {
        assertEq(adapter.scheme(), keccak256("ML-DSA-65"));
        assertEq(adapter.verifier(), VERIFIER);
    }

    function test_constructor_zero() public {
        vm.expectRevert(MLDSA65VerifierAdapter.ZeroVerifier.selector);
        new MLDSA65VerifierAdapter(address(0));
    }

    function test_verify_valid() public view {
        assertTrue(adapter.verify(pk("A"), digest("reg_m1_A"), sig("reg_m1_A")));
        assertTrue(adapter.verify(pk("B"), digest("rotB_n1_B"), sig("rotB_n1_B")));
    }

    function test_verify_rejects_tampered_sig() public view {
        bytes memory s = sig("reg_m1_A");
        s[200] = bytes1(uint8(s[200]) ^ 1);
        assertFalse(adapter.verify(pk("A"), digest("reg_m1_A"), s));
    }

    function test_verify_rejects_wrong_digest_and_key() public view {
        assertFalse(adapter.verify(pk("A"), digest("cancel_n1_A"), sig("reg_m1_A")));
        assertFalse(adapter.verify(pk("B"), digest("reg_m1_A"), sig("reg_m1_A")));
    }

    function test_verify_rejects_bad_lengths() public view {
        bytes memory p = pk("A");
        bytes memory s = sig("reg_m1_A");
        assertFalse(adapter.verify(new bytes(1951), digest("reg_m1_A"), s));
        assertFalse(adapter.verify(p, digest("reg_m1_A"), new bytes(3308)));
        assertFalse(adapter.verify("", digest("reg_m1_A"), ""));
    }

    function test_verify_false_when_verifier_reverts_or_misbehaves() public {
        MLDSA65VerifierAdapter a1 = new MLDSA65VerifierAdapter(address(new RevertingVerifier()));
        assertFalse(a1.verify(pk("A"), digest("reg_m1_A"), sig("reg_m1_A")));
        MLDSA65VerifierAdapter a2 = new MLDSA65VerifierAdapter(address(new ShortReturnVerifier()));
        assertFalse(a2.verify(pk("A"), digest("reg_m1_A"), sig("reg_m1_A")));
    }

    function test_gas_verify() public {
        uint256 g = gasleft();
        adapter.verify(pk("A"), digest("reg_m1_A"), sig("reg_m1_A"));
        emit log_named_uint("adapter.verify gas (incl. calldata copy)", g - gasleft());
    }
}
