// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Thin adapter so ChequeRegistry never depends on the raw verifier ABI.
interface IPQVerifier {
    function verify(bytes calldata publicKey, bytes32 digest, bytes calldata signature) external view returns (bool);

    function scheme() external pure returns (bytes32); // keccak256("ML-DSA-65")
}
