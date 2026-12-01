// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC3009Spike {
    function receiveWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore,
        bytes32 nonce, uint8 v, bytes32 r, bytes32 s
    ) external;
    function cancelAuthorization(address authorizer, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external;
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
    function transfer(address to, uint256 value) external returns (bool);
}

/// @notice BE-0 spike only. Proves the pass-through pattern ChequeRegistry will use:
///         pull with receiveWithAuthorization (msg.sender == to), forward in the same tx,
///         end the tx holding 0 tokens. Also relays cancelAuthorization.
contract SpikeReceiver {
    IERC3009Spike public immutable token;
    address public immutable payout;

    event Cashed(address indexed from, bytes32 indexed nonce, uint256 value, address payout);
    event Cancelled(address indexed from, bytes32 indexed nonce);

    constructor(IERC3009Spike token_, address payout_) {
        token = token_;
        payout = payout_;
    }

    function cash(
        address from, uint256 value, uint256 validAfter, uint256 validBefore,
        bytes32 nonce, uint8 v, bytes32 r, bytes32 s
    ) external {
        token.receiveWithAuthorization(from, address(this), value, validAfter, validBefore, nonce, v, r, s);
        require(token.transfer(payout, value), "forward failed");
        emit Cashed(from, nonce, value, payout);
    }

    function cancel(address from, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external {
        token.cancelAuthorization(from, nonce, v, r, s);
        emit Cancelled(from, nonce);
    }
}
