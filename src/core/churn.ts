import { ChurnTrackerConfig } from './types';
import { MAXIMUM_CHURN_PERCENTAGE_LIMIT, MAXIMUM_CHURN_PERIOD_SECONDS, UINT64_MAX, parseUint64Decimal } from './weights';

export interface ChurnStateBigInt {
  churnPeriodSeconds: bigint;
  maximumChurnPercentage: bigint;
  startTime: bigint;
  initialWeight: bigint;
  totalWeight: bigint;
  churnAmount: bigint;
}

export interface ChurnWindowView {
  willResetAtTimestamp: boolean;
  effectiveStartTime: bigint;
  windowEndsAt: bigint;
  secondsUntilReset: bigint;
  effectiveBaseWeight: bigint;
  maxAllowedChurn: bigint;
  churnUsedBefore: bigint;
  remainingChurnBudget: bigint;
}

export type ChurnTransitionResult =
  | {
      ok: true;
      nextState: ChurnStateBigInt;
      windowResetOccurred: boolean;
      effectiveBaseWeight: bigint;
      maxAllowedChurn: bigint;
      churnUsedBefore: bigint;
      weightDelta: bigint;
      churnUsedAfter: bigint;
      remainingChurnBudget: bigint;
      windowEndsAt: bigint;
      secondsUntilReset: bigint;
    }
  | {
      ok: false;
      errorCode: 'MaxChurnRateExceeded' | 'InvalidTotalWeight' | 'ArithmeticOverflow';
      message: string;
      windowResetOccurred: boolean;
      effectiveBaseWeight: bigint;
      maxAllowedChurn: bigint;
      churnUsedBefore: bigint;
      weightDelta: bigint;
      attemptedChurnAmount: bigint;
      attemptedTotalWeight: bigint;
    };

export function parseChurnConfig(
  config: ChurnTrackerConfig
): { ok: true; state: ChurnStateBigInt; configWarnings: string[] } | { ok: false; message: string } {
  const periodRes = parseUint64Decimal(config.churnPeriodSeconds, { allowZero: true });
  if (!periodRes.ok) return { ok: false, message: `Invalid churnPeriodSeconds: ${periodRes.message}` };

  if (
    !Number.isInteger(config.maximumChurnPercentage) ||
    config.maximumChurnPercentage <= 0 ||
    config.maximumChurnPercentage > MAXIMUM_CHURN_PERCENTAGE_LIMIT
  ) {
    return {
      ok: false,
      message: `Invalid maximumChurnPercentage (${config.maximumChurnPercentage}): expected integer 1..20.`,
    };
  }

  const startTrimmed = config.startTime.trim();
  if (!/^\d+$/.test(startTrimmed)) {
    return { ok: false, message: `Invalid churn startTime "${config.startTime}".` };
  }
  const startTime = BigInt(startTrimmed);

  const initRes = parseUint64Decimal(config.initialWeight, { allowZero: true });
  if (!initRes.ok) return { ok: false, message: `Invalid initialWeight: ${initRes.message}` };

  const totalRes = parseUint64Decimal(config.totalWeight, { allowZero: true });
  if (!totalRes.ok) return { ok: false, message: `Invalid totalWeight: ${totalRes.message}` };

  const churnRes = parseUint64Decimal(config.churnAmount, { allowZero: true });
  if (!churnRes.ok) return { ok: false, message: `Invalid churnAmount: ${churnRes.message}` };

  const configWarnings: string[] = [];
  if (periodRes.value > MAXIMUM_CHURN_PERIOD_SECONDS) {
    return { ok: false, message: (
      `churnPeriodSeconds (${periodRes.canonical}s) exceeds standard ValidatorManager MAXIMUM_CHURN_PERIOD_LENGTH (${MAXIMUM_CHURN_PERIOD_SECONDS.toString()}s).`
    ) };
  }
  if (config.maximumChurnPercentage > MAXIMUM_CHURN_PERCENTAGE_LIMIT) {
    configWarnings.push(
      `maximumChurnPercentage (${config.maximumChurnPercentage}%) exceeds standard ValidatorManager MAXIMUM_CHURN_PERCENTAGE_LIMIT (${MAXIMUM_CHURN_PERCENTAGE_LIMIT}%).`
    );
  }

  return {
    ok: true,
    state: {
      churnPeriodSeconds: periodRes.value,
      maximumChurnPercentage: BigInt(config.maximumChurnPercentage),
      startTime,
      initialWeight: initRes.value,
      totalWeight: totalRes.value,
      churnAmount: churnRes.value,
    },
    configWarnings,
  };
}

export function serializeChurnState(state: ChurnStateBigInt): ChurnTrackerConfig {
  return {
    churnPeriodSeconds: state.churnPeriodSeconds.toString(10),
    maximumChurnPercentage: Number(state.maximumChurnPercentage),
    startTime: state.startTime.toString(10),
    initialWeight: state.initialWeight.toString(10),
    totalWeight: state.totalWeight.toString(10),
    churnAmount: state.churnAmount.toString(10),
  };
}

/**
 * Inspects the effective churn window parameters at `currentTime` without mutating state.
 * Mirrors ValidatorManager.sol lines 734-744:
 *   if (churnTracker.startTime == 0 || currentTime >= churnTracker.startTime + _churnPeriodSeconds)
 */
export function inspectChurnWindowAt(state: ChurnStateBigInt, currentTime: bigint): ChurnWindowView {
  const willResetAtTimestamp =
    state.startTime === 0n || currentTime >= state.startTime + state.churnPeriodSeconds;

  const effectiveStartTime = willResetAtTimestamp ? currentTime : state.startTime;
  const effectiveBaseWeight = willResetAtTimestamp ? state.totalWeight : state.initialWeight;
  const churnUsedBefore = willResetAtTimestamp ? 0n : state.churnAmount;
  const windowEndsAt = effectiveStartTime + state.churnPeriodSeconds;
  const secondsUntilReset = willResetAtTimestamp
    ? 0n
    : windowEndsAt > currentTime
      ? windowEndsAt - currentTime
      : 0n;

  // Floor integer division matching: _maximumChurnPercentage * initialWeight >= churnAmount * 100
  const maxAllowedChurn = (effectiveBaseWeight * state.maximumChurnPercentage) / 100n;
  const remainingChurnBudget = maxAllowedChurn > churnUsedBefore ? maxAllowedChurn - churnUsedBefore : 0n;

  return {
    willResetAtTimestamp,
    effectiveStartTime,
    windowEndsAt,
    secondsUntilReset,
    effectiveBaseWeight,
    maxAllowedChurn,
    churnUsedBefore,
    remainingChurnBudget,
  };
}

/**
 * Exact pure TypeScript mirror of ValidatorManager.sol (v2, Solidity 0.8.25) `_checkAndUpdateChurnTracker`.
 */
export function applyCheckAndUpdateChurnTracker(
  state: ChurnStateBigInt,
  newValidatorWeight: bigint,
  oldValidatorWeight: bigint,
  currentTime: bigint
): ChurnTransitionResult {
  const weightDelta =
    newValidatorWeight > oldValidatorWeight
      ? newValidatorWeight - oldValidatorWeight
      : oldValidatorWeight - newValidatorWeight;

  const windowResetOccurred =
    state.startTime === 0n || currentTime >= state.startTime + state.churnPeriodSeconds;

  const nextStartTime = windowResetOccurred ? currentTime : state.startTime;
  const nextInitialWeight = windowResetOccurred ? state.totalWeight : state.initialWeight;
  const churnUsedBefore = windowResetOccurred ? 0n : state.churnAmount;
  const maxAllowedChurn = (nextInitialWeight * state.maximumChurnPercentage) / 100n;

  const rawNextChurnAmount = churnUsedBefore + weightDelta;
  const attemptedTotalWeight = state.totalWeight + newValidatorWeight - oldValidatorWeight;

  // Solidity 0.8.25 checked uint64 arithmetic in `_checkAndUpdateChurnTracker`:
  //   churnTracker.churnAmount += weightChange; (uint64)
  //   $._maximumChurnPercentage * churnTracker.initialWeight < churnTracker.churnAmount * 100 (all uint64)
  if (
    newValidatorWeight < 0n ||
    oldValidatorWeight < 0n ||
    newValidatorWeight > UINT64_MAX ||
    oldValidatorWeight > UINT64_MAX ||
    rawNextChurnAmount > UINT64_MAX ||
    state.maximumChurnPercentage * nextInitialWeight > UINT64_MAX ||
    rawNextChurnAmount * 100n > UINT64_MAX
  ) {
    return {
      ok: false,
      errorCode: 'ArithmeticOverflow',
      message:
        'Solidity 0.8.25 uint64 checked multiplication/addition overflow in _checkAndUpdateChurnTracker (churnAmount * 100 or initialWeight * maximumChurnPercentage exceeds uint64.max).',
      windowResetOccurred,
      effectiveBaseWeight: nextInitialWeight,
      maxAllowedChurn,
      churnUsedBefore,
      weightDelta,
      attemptedChurnAmount: rawNextChurnAmount,
      attemptedTotalWeight,
    };
  }

  // Exact Solidity check:
  // if ($._maximumChurnPercentage * churnTracker.initialWeight < churnTracker.churnAmount * 100)
  //     revert MaxChurnRateExceeded(churnTracker.churnAmount);
  if (state.maximumChurnPercentage * nextInitialWeight < rawNextChurnAmount * 100n) {
    return {
      ok: false,
      errorCode: 'MaxChurnRateExceeded',
      message: `Cumulative churn ${rawNextChurnAmount.toString()} exceeds period budget ${maxAllowedChurn.toString()} (${state.maximumChurnPercentage.toString()}% of base weight ${nextInitialWeight.toString()}).`,
      windowResetOccurred,
      effectiveBaseWeight: nextInitialWeight,
      maxAllowedChurn,
      churnUsedBefore,
      weightDelta,
      attemptedChurnAmount: rawNextChurnAmount,
      attemptedTotalWeight,
    };
  }

  // Solidity lines 753-754:
  // churnTracker.totalWeight += newValidatorWeight;
  // churnTracker.totalWeight -= oldValidatorWeight;
  const intermediateTotal = state.totalWeight + newValidatorWeight;
  if (intermediateTotal > UINT64_MAX || intermediateTotal < oldValidatorWeight) {
    return {
      ok: false,
      errorCode: 'ArithmeticOverflow',
      message: 'Solidity uint64 overflow/underflow while updating churnTracker.totalWeight.',
      windowResetOccurred,
      effectiveBaseWeight: nextInitialWeight,
      maxAllowedChurn,
      churnUsedBefore,
      weightDelta,
      attemptedChurnAmount: rawNextChurnAmount,
      attemptedTotalWeight,
    };
  }

  const nextTotalWeight = intermediateTotal - oldValidatorWeight;

  if (nextTotalWeight * state.maximumChurnPercentage > UINT64_MAX) {
    return {
      ok: false,
      errorCode: 'ArithmeticOverflow',
      message: 'Solidity uint64 overflow in minimum totalWeight check (totalWeight * maximumChurnPercentage).',
      windowResetOccurred,
      effectiveBaseWeight: nextInitialWeight,
      maxAllowedChurn,
      churnUsedBefore,
      weightDelta,
      attemptedChurnAmount: rawNextChurnAmount,
      attemptedTotalWeight: nextTotalWeight,
    };
  }

  // Solidity lines 758-760:
  // if (churnTracker.totalWeight * $._maximumChurnPercentage < 100)
  //     revert InvalidTotalWeight(churnTracker.totalWeight);
  if (nextTotalWeight * state.maximumChurnPercentage < 100n) {
    return {
      ok: false,
      errorCode: 'InvalidTotalWeight',
      message: `Resulting total weight ${nextTotalWeight.toString()} falls below ValidatorManager minimum (${nextTotalWeight.toString()} * ${state.maximumChurnPercentage.toString()} < 100), which would lock out future weight changes of 1.`,
      windowResetOccurred,
      effectiveBaseWeight: nextInitialWeight,
      maxAllowedChurn,
      churnUsedBefore,
      weightDelta,
      attemptedChurnAmount: rawNextChurnAmount,
      attemptedTotalWeight: nextTotalWeight,
    };
  }

  const nextState: ChurnStateBigInt = {
    churnPeriodSeconds: state.churnPeriodSeconds,
    maximumChurnPercentage: state.maximumChurnPercentage,
    startTime: nextStartTime,
    initialWeight: nextInitialWeight,
    totalWeight: nextTotalWeight,
    churnAmount: rawNextChurnAmount,
  };

  const windowEndsAt = nextStartTime + state.churnPeriodSeconds;
  const secondsUntilReset = windowEndsAt > currentTime ? windowEndsAt - currentTime : 0n;
  const remainingChurnBudget =
    maxAllowedChurn > rawNextChurnAmount ? maxAllowedChurn - rawNextChurnAmount : 0n;

  return {
    ok: true,
    nextState,
    windowResetOccurred,
    effectiveBaseWeight: nextInitialWeight,
    maxAllowedChurn,
    churnUsedBefore,
    weightDelta,
    churnUsedAfter: rawNextChurnAmount,
    remainingChurnBudget,
    windowEndsAt,
    secondsUntilReset,
  };
}
