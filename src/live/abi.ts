import { parseAbi } from 'viem';

/**
 * Verified read-only ABI subset + custom errors for ava-labs/icm-contracts ValidatorManager.sol (v2 / ACP-99, Solidity 0.8.25).
 * Strictly view functions and error definitions — zero state-mutating functions are invoked in live mode.
 */
export const VALIDATOR_MANAGER_READ_ABI = parseAbi([
  'function getChurnTracker() view returns (uint64 churnPeriodSeconds, uint8 maximumChurnPercentage, (uint256 startTime, uint64 initialWeight, uint64 totalWeight, uint64 churnAmount) churnTracker)',
  'function getChurnPeriodSeconds() view returns (uint64)',
  'function l1TotalWeight() view returns (uint64)',
  'function subnetID() view returns (bytes32)',
  'function isValidatorSetInitialized() view returns (bool)',
  'function getNodeValidationID(bytes nodeID) view returns (bytes32)',
  'function getValidator(bytes32 validationID) view returns ((uint8 status, bytes nodeID, uint64 startingWeight, uint64 sentNonce, uint64 receivedNonce, uint64 weight, uint64 startTime, uint64 endTime))',
  'function MAXIMUM_CHURN_PERCENTAGE_LIMIT() view returns (uint8)',
  'function MAXIMUM_CHURN_PERIOD_LENGTH() view returns (uint64)',
]);

/**
 * Full ABI used ONLY inside local in-memory Vitest Solidity cross-check harness.
 */
export const VALIDATOR_MANAGER_HARNESS_ABI = parseAbi([
  'function initialize((address admin, bytes32 subnetID, uint64 churnPeriodSeconds, uint8 maximumChurnPercentage) settings)',
  'function initializeValidatorSet((bytes32 subnetID, bytes32 validatorManagerBlockchainID, address validatorManagerAddress, (bytes nodeID, bytes blsPublicKey, uint64 weight)[] initialValidators) conversionData, uint32 messageIndex)',
  'function initiateValidatorRegistration(bytes nodeID, bytes blsPublicKey, (uint32 threshold, address[] addresses) remainingBalanceOwner, (uint32 threshold, address[] addresses) disableOwner, uint64 weight) returns (bytes32)',
  'function completeValidatorRegistration(uint32 messageIndex) returns (bytes32)',
  'function initiateValidatorRemoval(bytes32 validationID)',
  'function completeValidatorRemoval(uint32 messageIndex) returns (bytes32)',
  'function initiateValidatorWeightUpdate(bytes32 validationID, uint64 newWeight) returns (uint64, bytes32)',
  'function completeValidatorWeightUpdate(uint32 messageIndex) returns (bytes32, uint64)',
  'function getChurnTracker() view returns (uint64 churnPeriodSeconds, uint8 maximumChurnPercentage, (uint256 startTime, uint64 initialWeight, uint64 totalWeight, uint64 churnAmount) churnTracker)',
  'function l1TotalWeight() view returns (uint64)',
  'function subnetID() view returns (bytes32)',
  'function isValidatorSetInitialized() view returns (bool)',
  'function getNodeValidationID(bytes nodeID) view returns (bytes32)',
  'function getValidator(bytes32 validationID) view returns ((uint8 status, bytes nodeID, uint64 startingWeight, uint64 sentNonce, uint64 receivedNonce, uint64 weight, uint64 startTime, uint64 endTime))',
  'error InvalidInitializationStatus()',
  'error InvalidMaximumChurnPercentage(uint8 maximumChurnPercentage)',
  'error InvalidChurnPeriodLength(uint64 churnPeriodLength)',
  'error InvalidBLSKeyLength(uint256 length)',
  'error InvalidNodeID(bytes nodeID)',
  'error InvalidTotalWeight(uint64 weight)',
  'error InvalidValidationID(bytes32 validationID)',
  'error InvalidValidatorStatus(uint8 status)',
  'error MaxChurnRateExceeded(uint64 churnAmount)',
  'error NodeAlreadyRegistered(bytes nodeID)',
  'error UnexpectedRegistrationStatus(bool validRegistration)',
]);

export function mapSolidityValidatorStatus(
  code: number
): 'Unknown' | 'PendingAdded' | 'Active' | 'PendingRemoved' | 'Completed' | 'Invalidated' {
  switch (code) {
    case 1:
      return 'PendingAdded';
    case 2:
      return 'Active';
    case 3:
      return 'PendingRemoved';
    case 4:
      return 'Completed';
    case 5:
      return 'Invalidated';
    default:
      return 'Unknown';
  }
}
