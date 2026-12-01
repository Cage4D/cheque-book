// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "../../src/interfaces/IPQVerifier.sol";

/// @notice Cheap stand-in for invariant runs only (a real ML-DSA verify is ~3.7M gas).
///         A "signature" is keccak256(pk, digest); unit + fork tests use the real ML-DSA-65 verifier.
contract MockPQVerifier is IPQVerifier {
    function verify(bytes calldata pk, bytes32 digest, bytes calldata sig) external pure returns (bool) {
        return sig.length == 32 && bytes32(sig) == keccak256(abi.encode(pk, digest));
    }

    function scheme() external pure returns (bytes32) {
        return keccak256("MOCK");
    }
}
