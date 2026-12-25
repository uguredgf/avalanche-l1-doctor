// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {IWarpMessenger, WarpMessage, WarpBlockHash} from "../interfaces/IWarpMessenger.sol";
import {ConversionData} from "../validator-manager/interfaces/IACP99Manager.sol";
import {ValidatorMessages} from "../validator-manager/ValidatorMessages.sol";

/**
 * @dev Deterministic Warp precompile harness deployed at 0x0200000000000000000000000000000000000005
 * in local Vitest EVM tests so unmodified upstream ValidatorManager.sol executes verbatim.
 */
contract MockWarpMessenger is IWarpMessenger {
    bytes32 private _blockchainID;
    uint256 private _outboundNonce;
    mapping(uint32 => WarpMessage) private _verifiedMessages;
    mapping(uint32 => bool) private _validMessages;

    function setBlockchainID(bytes32 blockchainID) external {
        _blockchainID = blockchainID;
    }

    function setVerifiedWarpMessage(
        uint32 index,
        bytes32 sourceChainID,
        address originSenderAddress,
        bytes calldata payload,
        bool valid
    ) external {
        _verifiedMessages[index] = WarpMessage({
            sourceChainID: sourceChainID,
            originSenderAddress: originSenderAddress,
            payload: payload
        });
        _validMessages[index] = valid;
    }

    function helperPackConversionMessage(
        ConversionData calldata conversionData
    ) external pure returns (bytes memory) {
        bytes memory encodedConversion = ValidatorMessages.packConversionData(conversionData);
        bytes32 conversionID = sha256(encodedConversion);
        return ValidatorMessages.packSubnetToL1ConversionMessage(conversionID);
    }

    function helperPackRegistrationMessage(
        bytes32 validationID,
        bool registered
    ) external pure returns (bytes memory) {
        return ValidatorMessages.packL1ValidatorRegistrationMessage(validationID, registered);
    }

    function sendWarpMessage(bytes calldata payload) external returns (bytes32 messageID) {
        messageID = keccak256(abi.encodePacked(++_outboundNonce, msg.sender, payload));
        emit SendWarpMessage(msg.sender, messageID, payload);
    }

    function getVerifiedWarpMessage(
        uint32 index
    ) external view returns (WarpMessage memory message, bool valid) {
        return (_verifiedMessages[index], _validMessages[index]);
    }

    function getVerifiedWarpBlockHash(
        uint32
    ) external pure returns (WarpBlockHash memory warpBlockHash, bool valid) {
        return (WarpBlockHash(bytes32(0), bytes32(0)), false);
    }

    function getBlockchainID() external view returns (bytes32 blockchainID) {
        return _blockchainID;
    }
}
