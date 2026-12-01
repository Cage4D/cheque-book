// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ChequeRegistry} from "../src/ChequeRegistry.sol";
import {MLDSA65VerifierAdapter} from "../src/pq/MLDSA65VerifierAdapter.sol";
import {IERC3009} from "../src/interfaces/IERC3009.sol";
import {IPQVerifier} from "../src/interfaces/IPQVerifier.sol";

/// @notice Deploys MLDSA65VerifierAdapter → ChequeRegistry, then (by default) locks the verifier.
///   forge script script/Deploy.s.sol --rpc-url aevum --legacy --slow --broadcast
/// Env: DEPLOYER_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY (address only), ROUTE_DELAY (default 120), LOCK_VERIFIER (default true)
contract Deploy is Script {
    address constant TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;
    address constant VERIFIER = 0x3066c6fff86d50FcEC743A6CD9f363e710919919;

    function run() external returns (MLDSA65VerifierAdapter adapter, ChequeRegistry registry) {
        require(block.chainid == 44005, "not Aevum");
        require(VERIFIER.code.length == 23422, "unexpected verifier code");
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address attestor = vm.addr(vm.envUint("ATTESTOR_PRIVATE_KEY"));
        uint64 routeDelay = uint64(vm.envOr("ROUTE_DELAY", uint256(120)));

        vm.startBroadcast(pk);
        adapter = new MLDSA65VerifierAdapter(VERIFIER);
        registry = new ChequeRegistry(IERC3009(TUSD8), IPQVerifier(address(adapter)), routeDelay, attestor);
        if (vm.envOr("LOCK_VERIFIER", true)) registry.lockVerifier();
        vm.stopBroadcast();

        console.log("adapter   ", address(adapter));
        console.log("registry  ", address(registry));
        console.log("owner     ", registry.owner());
        console.log("attestor  ", attestor);
        console.log("routeDelay", routeDelay);
        console.log("locked    ", registry.verifierLocked());
    }
}
