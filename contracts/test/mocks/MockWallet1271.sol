// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice ERC-1271 payer (stand-in for a Signatory-style ML-DSA account): approves one digest at a time.
contract MockWallet1271 {
    bytes32 public approved;

    function approve(bytes32 digest) external {
        approved = digest;
    }

    function isValidSignature(bytes32 hash, bytes memory) external view returns (bytes4) {
        return hash == approved ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
