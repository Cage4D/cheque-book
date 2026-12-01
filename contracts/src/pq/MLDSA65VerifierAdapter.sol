// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPQVerifier} from "../interfaces/IPQVerifier.sol";

/// @title MLDSA65VerifierAdapter
/// @notice Wraps the eth-act/ml-dsa-fv ML-DSA-65 verifier (MlDsaOpt/65/v3, EIP-8355 interface),
///         deployed on Aevum at 0x3066c6fff86d50FcEC743A6CD9f363e710919919.
/// @dev Encoding confirmed in BE-0 (docs/phase-reports/BE-0.md):
///      calldata = pk (1952 B) ‖ σ (3309 B) ‖ M, FIPS 204 pure ML-DSA.Verify with ctx = "",
///      no selector; returns one word, 1 = valid, 0 = invalid. Here M = the 32-byte digest.
contract MLDSA65VerifierAdapter is IPQVerifier {
    uint256 public constant PK_LENGTH = 1952;
    uint256 public constant SIG_LENGTH = 3309;
    bytes32 private constant SCHEME = keccak256("ML-DSA-65");

    address public immutable verifier;

    error ZeroVerifier();

    constructor(address verifier_) {
        if (verifier_ == address(0)) revert ZeroVerifier();
        verifier = verifier_;
    }

    /// @inheritdoc IPQVerifier
    /// @dev Never reverts: malformed input, a verifier failure or a 0 word all return false.
    function verify(bytes calldata publicKey, bytes32 digest, bytes calldata signature)
        external
        view
        returns (bool)
    {
        if (publicKey.length != PK_LENGTH || signature.length != SIG_LENGTH) return false;
        (bool ok, bytes memory ret) = verifier.staticcall(abi.encodePacked(publicKey, signature, digest));
        return ok && ret.length == 32 && abi.decode(ret, (uint256)) == 1;
    }

    /// @inheritdoc IPQVerifier
    function scheme() external pure returns (bytes32) {
        return SCHEME;
    }
}
