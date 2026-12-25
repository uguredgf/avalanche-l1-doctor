import { Address, createPublicClient, custom, http, isAddress } from 'viem';
import {
  ChurnTrackerConfig,
  ContractSupportKind,
  L1Snapshot,
  LIVE_IMPLEMENTATION_UNATTESTED,
  ValidatorEntry,
} from '../core/types';
import {
  MAXIMUM_CHURN_PERCENTAGE_LIMIT,
  MAXIMUM_CHURN_PERIOD_SECONDS,
  normalizeId32ToHex,
  normalizeNodeIdToHex,
  parseUint64Decimal,
} from '../core/weights';
import { VALIDATOR_MANAGER_READ_ABI, mapSolidityValidatorStatus } from './abi';
import {
  FUJI_C_CHAIN_BLOCKCHAIN_ID,
  MAINNET_C_CHAIN_BLOCKCHAIN_ID,
  OFFICIAL_ENDPOINTS,
} from './catalog';

export interface LiveLoadOptions {
  network: 'fuji' | 'mainnet';
  subnetId: string;
  /** Optional custom EVM RPC URL for reading ValidatorManager when deployed on sovereign L1 */
  managerRpcUrl?: string;
  /** Optional override for ValidatorManager contract address */
  managerAddressOverride?: string;
  /** Optional cross-check via platform.getAllValidatorsAt (disabled by default only if caller skips for speed, enabled by default) */
  verifyAllValidatorsAt?: boolean;
  /** Max allowed snapshot age in seconds before marking isStale=true (default 900s = 15m) */
  stalenessThresholdSeconds?: number;
  /** Injectable wall clock (unix seconds) for deterministic staleness tests */
  nowUnixSeconds?: number;
  /** Injectable fetch implementation for unit tests */
  fetchImpl?: typeof fetch;
  /** Use @avalanche-sdk/chainkit for Data API queries when default fetch is used */
  useAvalancheSdk?: boolean;
}

interface PChainCurrentValidatorRaw {
  validationID?: string;
  nodeID?: string;
  weight?: string | number;
  startTime?: string | number;
  publicKey?: string;
}

interface DataApiL1ValidatorRaw {
  validationId?: string;
  validationIdHex?: string;
  nodeId?: string;
  subnetId?: string;
  weight?: number | string;
  creationTimestamp?: number;
}

interface DataApiSubnetDetailsRaw {
  subnetId?: string;
  isL1?: boolean;
  l1ValidatorManagerDetails?: {
    blockchainId?: string;
    contractAddress?: string;
  };
  blockchains?: Array<{
    blockchainId?: string;
    blockchainName?: string;
    evmChainId?: number;
  }>;
}

async function postJsonRpc<T>(
  fetchFn: typeof fetch,
  url: string,
  method: string,
  params: unknown,
  timeoutMs = 12_000
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url} (${method})`);
    }
    const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
    if (body.error) {
      throw new Error(`RPC error (${method}): ${body.error.message ?? JSON.stringify(body.error)}`);
    }
    if (body.result === undefined) {
      throw new Error(`Empty RPC result for ${method}`);
    }
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDataApiViaRest(
  fetchFn: typeof fetch,
  baseUrl: string,
  network: 'fuji' | 'mainnet',
  subnetId: string
): Promise<{
  subnet: DataApiSubnetDetailsRaw | null;
  validators: DataApiL1ValidatorRaw[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  let subnet: DataApiSubnetDetailsRaw | null = null;
  const validators: DataApiL1ValidatorRaw[] = [];

  try {
    const subnetRes = await fetchFn(
      `${baseUrl}/v1/networks/${network}/subnets/${encodeURIComponent(subnetId)}`,
      { headers: { accept: 'application/json' } }
    );
    if (subnetRes.ok) {
      subnet = (await subnetRes.json()) as DataApiSubnetDetailsRaw;
    } else {
      warnings.push(`Data API getSubnetById returned HTTP ${subnetRes.status}.`);
    }
  } catch (err) {
    warnings.push(`Data API getSubnetById unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({
        subnetId,
        pageSize: '100',
      });
      if (pageToken) qs.set('pageToken', pageToken);
      const listRes = await fetchFn(
        `${baseUrl}/v1/networks/${network}/l1Validators?${qs.toString()}`,
        { headers: { accept: 'application/json' } }
      );
      if (!listRes.ok) {
        warnings.push(`Data API listL1Validators returned HTTP ${listRes.status}.`);
        break;
      }
      const data = (await listRes.json()) as {
        validators?: DataApiL1ValidatorRaw[];
        nextPageToken?: string;
      };
      for (const item of data.validators ?? []) {
        if (!item.subnetId || item.subnetId === subnetId) {
          validators.push(item);
        }
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }
  } catch (err) {
    warnings.push(`Data API listL1Validators unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { subnet, validators, warnings };
}

async function fetchDataApiViaChainKit(
  network: 'fuji' | 'mainnet',
  subnetId: string
): Promise<{
  subnet: DataApiSubnetDetailsRaw | null;
  validators: DataApiL1ValidatorRaw[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const chainkitModId = '@avalanche-sdk/chainkit';
  const { Avalanche } = (await import(/* @vite-ignore */ chainkitModId)) as typeof import('@avalanche-sdk/chainkit');
  const sdk = new Avalanche({
    network,
    enableTelemetry: false,
    serverURL: OFFICIAL_ENDPOINTS[network].dataApiBase,
    timeoutMs: 10_000,
    retryConfig: { strategy: 'none' },
  });
  let subnet: DataApiSubnetDetailsRaw | null = null;
  const validators: DataApiL1ValidatorRaw[] = [];

  try {
    const subnetResp = await sdk.data.primaryNetwork.getSubnetById({ subnetId });
    subnet = subnetResp as unknown as DataApiSubnetDetailsRaw;
  } catch (err) {
    warnings.push(`Avalanche SDK getSubnetById error: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const iterator = await sdk.data.primaryNetwork.listL1Validators({
      subnetId,
      pageSize: 100,
    });
    let pages = 0;
    for await (const page of iterator) {
      const items = (page as unknown as { result?: { validators?: DataApiL1ValidatorRaw[] }; validators?: DataApiL1ValidatorRaw[] });
      const list = items.result?.validators ?? items.validators ?? [];
      for (const v of list) {
        if (!v.subnetId || v.subnetId === subnetId) {
          validators.push(v);
        }
      }
      pages += 1;
      if (pages >= 5) break;
    }
  } catch (err) {
    warnings.push(`Avalanche SDK listL1Validators error: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { subnet, validators, warnings };
}

function createViemClientWithFetch(rpcUrl: string, fetchFn?: typeof fetch) {
  if (!fetchFn) {
    return createPublicClient({
      transport: http(rpcUrl, { timeout: 12_000, retryCount: 1 }),
    });
  }
  return createPublicClient({
    transport: custom({
      async request({ method, params }) {
        return postJsonRpc(fetchFn, rpcUrl, method, params ?? []);
      },
    }),
  });
}

/**
 * Read-only live Avalanche L1 snapshot loader.
 * Queries P-Chain JSON-RPC + Avalanche Data API / ChainKit SDK + verified ValidatorManager eth_call.
 * Never guesses missing parameters: any missing RPC, unsupported contract, weight divergence, or stale block yields indeterminateReasons -> UNKNOWN.
 */
export async function loadLiveL1Snapshot(options: LiveLoadOptions): Promise<L1Snapshot> {
  const subnetId = options.subnetId.trim();
  if (!subnetId) {
    throw new Error('Subnet ID is required to fetch a live Avalanche L1 snapshot.');
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const endpoints = OFFICIAL_ENDPOINTS[options.network];
  const stalenessThresholdSeconds = options.stalenessThresholdSeconds ?? 900;
  const nowUnixSeconds = options.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const fetchedAtIso = new Date(nowUnixSeconds * 1000).toISOString();

  const missingFields: string[] = [
    'Live node sync & peer-visibility telemetry (ext/health and info.peers require private operator node access)',
  ];
  const warnings: string[] = [];
  const indeterminateReasons: string[] = [];

  const subnetIdHex = normalizeId32ToHex(subnetId) ?? undefined;
  if (!subnetIdHex) {
    indeterminateReasons.push(`Subnet ID "${subnetId}" is not a valid 32-byte CB58 or bytes32 hex identifier.`);
  }

  // 1. Fetch Data API (via @avalanche-sdk/chainkit when default fetch is used, with REST fallback)
  let dataApiResult: {
    subnet: DataApiSubnetDetailsRaw | null;
    validators: DataApiL1ValidatorRaw[];
    warnings: string[];
  };

  const isBrowser = typeof window !== 'undefined';
  if (!isBrowser && options.useAvalancheSdk !== false && !options.fetchImpl) {
    dataApiResult = await fetchDataApiViaChainKit(options.network, subnetId);
    if (!dataApiResult.subnet && dataApiResult.validators.length === 0) {
      const restFallback = await fetchDataApiViaRest(fetchFn, endpoints.dataApiBase, options.network, subnetId);
      dataApiResult = {
        subnet: restFallback.subnet,
        validators: restFallback.validators,
        warnings: [...dataApiResult.warnings, ...restFallback.warnings],
      };
    }
  } else {
    dataApiResult = await fetchDataApiViaRest(fetchFn, endpoints.dataApiBase, options.network, subnetId);
  }
  warnings.push(...dataApiResult.warnings);

  // 2. Fetch P-Chain height & current validators (canonical consensus truth)
  let pChainHeight: string | null = null;
  let pChainValidators: PChainCurrentValidatorRaw[] | null = null;

  try {
    const heightRes = await postJsonRpc<{ height: string | number }>(
      fetchFn,
      endpoints.pChainRpc,
      'platform.getHeight',
      {}
    );
    pChainHeight = String(heightRes.height);
    if (!/^\d+$/.test(pChainHeight)) throw new Error('Invalid P-Chain height');
  } catch (err) {
    warnings.push(`P-Chain platform.getHeight failed: ${err instanceof Error ? err.message : String(err)}`);
    missingFields.push('P-Chain block height');
    pChainHeight = null;
    indeterminateReasons.push('P-Chain height unavailable.');
  }

  try {
    const currentRes = await postJsonRpc<{ validators?: PChainCurrentValidatorRaw[] }>(
      fetchFn,
      endpoints.pChainRpc,
      'platform.getCurrentValidators',
      { subnetID: subnetId }
    );
    if (!Array.isArray(currentRes.validators) || currentRes.validators.length === 0) throw new Error('Missing or empty validator set');
    pChainValidators = currentRes.validators;
  } catch (err) {
    warnings.push(
      `P-Chain platform.getCurrentValidators failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Optional cross-check with platform.getAllValidatorsAt({ height: "proposed" })
  if (options.verifyAllValidatorsAt !== false) {
    try {
      const allAtRes = await postJsonRpc<{
        validatorSets?: Record<
          string,
          { totalWeight?: string; validators?: Array<{ weight?: string; nodeIDs?: string[] }> }
        >;
      }>(fetchFn, endpoints.pChainRpc, 'platform.getAllValidatorsAt', { height: 'proposed' });
      const atSet = allAtRes.validatorSets?.[subnetId];
      if (!atSet || !Array.isArray(atSet.validators) || !pChainValidators) {
        indeterminateReasons.push('Requested P-Chain proposed-height cross-check returned no complete validator set.');
      } else {
        const atNodes = new Set(atSet.validators.flatMap(v => v.nodeIDs ?? []));
        if (atNodes.size !== pChainValidators.length || pChainValidators.some(v => !v.nodeID || !atNodes.has(v.nodeID))) {
          indeterminateReasons.push('P-Chain proposed-height and current validator node sets differ.');
        }
        const currentSum = pChainValidators.reduce((acc, v) => acc + BigInt(String(v.weight ?? '0')), 0n);
        const proposedSum = BigInt(String(atSet.totalWeight ?? '0'));
        if (currentSum !== proposedSum) {
          warnings.push(
            `P-Chain platform.getCurrentValidators totalWeight (${currentSum.toString()}) differs from platform.getAllValidatorsAt("proposed") (${proposedSum.toString()}).`
          );
          indeterminateReasons.push(
            'P-Chain getCurrentValidators and getAllValidatorsAt("proposed") report different weights (in-flight P-Chain block transition).'
          );
        }
      }
    } catch (err) {
      warnings.push(
        `P-Chain platform.getAllValidatorsAt cross-check skipped/failed: ${err instanceof Error ? err.message : String(err)}`
      );
      indeterminateReasons.push('Requested P-Chain proposed-height cross-check failed.');
    }
  }

  // 3. Reconcile validator list (P-Chain is authoritative; Data API enriches hex IDs / checks consistency)
  const validators: ValidatorEntry[] = [];
  const observedNodeIds = new Set<string>();
  const observedValidationIds = new Set<string>();
  if (pChainValidators !== null) {
    const dataApiByNode = new Map<string, DataApiL1ValidatorRaw>();
    for (const dv of dataApiResult.validators) {
      if (dv.nodeId) dataApiByNode.set(dv.nodeId, dv);
    }

    for (let i = 0; i < pChainValidators.length; i++) {
      const pv = pChainValidators[i];
      const nodeId = String(pv.nodeID ?? '').trim();
      const rawWeight = String(pv.weight ?? '');
      const parsedW = parseUint64Decimal(rawWeight, { allowZero: false });
      if (!nodeId || !parsedW.ok || (typeof pv.weight === 'number' && !Number.isSafeInteger(pv.weight))) {
        indeterminateReasons.push(
          `P-Chain validator entry #${i + 1} has missing nodeID or invalid weight ("${rawWeight}").`
        );
        continue;
      }

      const dv = dataApiByNode.get(nodeId);
      if (dv && dv.weight !== undefined && String(dv.weight) !== parsedW.canonical) {
        warnings.push(
          `Data API weight (${String(dv.weight)}) lags P-Chain weight (${parsedW.canonical}) for ${nodeId}; using authoritative P-Chain weight.`
        );
      }

      const normNode = normalizeNodeIdToHex(nodeId);
      const validationId = normalizeId32ToHex(String(pv.validationID ?? ''));
      if (!normNode.ok || !validationId || /^0x0+$/.test(validationId)) {
        indeterminateReasons.push(`Unverified P-Chain node or validation ID: ${nodeId}`);
      } else {
        if (observedNodeIds.has(normNode.hex) || observedValidationIds.has(validationId)) indeterminateReasons.push(`Duplicate P-Chain validator identity: ${nodeId}`);
        observedNodeIds.add(normNode.hex); observedValidationIds.add(validationId);
      }
      validators.push({
        validationId: validationId ?? String(pv.validationID ?? `pchain-${i + 1}`),
        nodeId,
        nodeIdHex: normNode.ok ? normNode.hex : undefined,
        weight: parsedW.canonical,
        status: 'Active',
        startedAt: pv.startTime !== undefined ? Number(pv.startTime) : dv?.creationTimestamp ?? null,
        onPChain: true,
      });
    }

    if (
      dataApiResult.validators.length > 0 &&
      dataApiResult.validators.length !== pChainValidators.length
    ) {
      warnings.push(
        `Data API returned ${dataApiResult.validators.length} validator(s) vs ${pChainValidators.length} on P-Chain; authoritative P-Chain set used.`
      );
    }
  } else if (dataApiResult.validators.length > 0) {
    // P-Chain RPC failed, only Data API indexer available -> mark partial/unverified consensus source!
    indeterminateReasons.push(
      'P-Chain RPC platform.getCurrentValidators was unreachable; Data API indexer alone cannot guarantee real-time consensus state.'
    );
    for (let i = 0; i < dataApiResult.validators.length; i++) {
      const dv = dataApiResult.validators[i];
      const nodeId = String(dv.nodeId ?? '').trim();
      const rawWeight = String(dv.weight ?? '');
      const parsedW = parseUint64Decimal(rawWeight, { allowZero: false });
      if (!nodeId || !parsedW.ok || (typeof dv.weight === 'number' && !Number.isSafeInteger(dv.weight))) continue;
      const normNode = normalizeNodeIdToHex(nodeId);
      validators.push({
        validationId: dv.validationIdHex
          ? `0x${dv.validationIdHex.replace(/^0x/, '')}`
          : String(dv.validationId ?? `dataapi-${i + 1}`),
        nodeId,
        nodeIdHex: normNode.ok ? normNode.hex : undefined,
        weight: parsedW.canonical,
        status: 'Active',
        startedAt: dv.creationTimestamp ?? null,
        onPChain: true,
      });
    }
  } else {
    indeterminateReasons.push(
      'No active L1 validators could be retrieved from P-Chain RPC or Avalanche Data API (subnet may not be converted to an L1, or endpoints failed).'
    );
  }

  if (dataApiResult.subnet?.isL1 !== true || normalizeId32ToHex(dataApiResult.subnet?.subnetId ?? '') !== subnetIdHex) {
    indeterminateReasons.push(`Data API has not confirmed the queried ACP-77 L1 identity: ${subnetId}.`);
  }

  // 4. Resolve ValidatorManager deployment details & EVM RPC
  const managerDetails = dataApiResult.subnet?.l1ValidatorManagerDetails;
  const primaryChain = dataApiResult.subnet?.blockchains?.[0];
  const validatorManagerBlockchainId = managerDetails?.blockchainId;
  const rawManagerAddress = (options.managerAddressOverride?.trim() || managerDetails?.contractAddress || '').trim();
  if (!managerDetails?.blockchainId || !managerDetails.contractAddress || managerDetails.contractAddress.toLowerCase() !== rawManagerAddress.toLowerCase()) {
    indeterminateReasons.push('ValidatorManager deployment address or blockchain is missing or differs from Data API metadata.');
  }

  let resolvedRpcUrl = options.managerRpcUrl?.trim() || '';
  if (!resolvedRpcUrl && validatorManagerBlockchainId) {
    if (options.network === 'fuji' && validatorManagerBlockchainId === FUJI_C_CHAIN_BLOCKCHAIN_ID) {
      resolvedRpcUrl = OFFICIAL_ENDPOINTS.fuji.cChainRpc;
    } else if (
      options.network === 'mainnet' &&
      validatorManagerBlockchainId === MAINNET_C_CHAIN_BLOCKCHAIN_ID
    ) {
      resolvedRpcUrl = OFFICIAL_ENDPOINTS.mainnet.cChainRpc;
    }
  }

  let contractSupport: ContractSupportKind = 'unverified';
  let isValidatorSetInitialized: boolean | null = null;
  let evmBlockNumber: string | null = null;
  let evmBlockTimestamp: number | null = null;
  let churn: ChurnTrackerConfig | null = null;

  if (!rawManagerAddress || !isAddress(rawManagerAddress)) {
    contractSupport = 'unsupported';
    missingFields.push('ValidatorManager contract address');
    indeterminateReasons.push('ValidatorManager contract address is missing or invalid in L1 metadata.');
  } else if (!resolvedRpcUrl) {
    contractSupport = 'missing-rpc';
    missingFields.push(
      `EVM JSON-RPC URL for ValidatorManager host blockchain (${validatorManagerBlockchainId ?? 'unknown blockchainId'})`,
      'ValidatorManager.getChurnTracker() on-chain state'
    );
    indeterminateReasons.push(
      `ValidatorManager (${rawManagerAddress}) lives on sovereign L1 blockchain ${validatorManagerBlockchainId ?? 'unknown'}, and no EVM RPC URL was provided.`
    );
  } else {
    const managerAddress = rawManagerAddress as Address;
    const client = createViemClientWithFetch(resolvedRpcUrl, options.fetchImpl);

    try {
      const [block, chainId] = await Promise.all([client.getBlock(), client.getChainId()]);
      const expectedChainId = validatorManagerBlockchainId === FUJI_C_CHAIN_BLOCKCHAIN_ID ? 43113 : validatorManagerBlockchainId === MAINNET_C_CHAIN_BLOCKCHAIN_ID ? 43114 : dataApiResult.subnet?.blockchains?.find(b => b.blockchainId === validatorManagerBlockchainId)?.evmChainId;
      if (expectedChainId === undefined || chainId !== expectedChainId) indeterminateReasons.push(`ValidatorManager RPC chain identity not verified (expected ${expectedChainId ?? 'unknown'}, got ${chainId}).`);
      if (block.number === null) throw new Error('Missing EVM block number');
      const pinnedBlock = block.number;
      const bytecode = await client.getCode({ address: managerAddress, blockNumber: pinnedBlock });
      evmBlockNumber = block.number.toString(10);
      evmBlockTimestamp = Number(block.timestamp);

      if (!bytecode || bytecode === '0x') {
        contractSupport = 'unsupported';
        indeterminateReasons.push(
          `No contract bytecode deployed at ${managerAddress} on RPC ${resolvedRpcUrl}.`
        );
      } else {
        const [initialized, contractSubnetHex, contractTotalWeight, churnTuple] = await Promise.all([
          client.readContract({
            address: managerAddress,
            blockNumber: pinnedBlock,
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'isValidatorSetInitialized',
          }),
          client.readContract({
            address: managerAddress,
            blockNumber: pinnedBlock,
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'subnetID',
          }),
          client.readContract({
            address: managerAddress,
            blockNumber: pinnedBlock,
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'l1TotalWeight',
          }),
          client.readContract({
            address: managerAddress,
            blockNumber: pinnedBlock,
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'getChurnTracker',
          }),
        ]);

        isValidatorSetInitialized = initialized;
        const [churnPeriodSeconds, maximumChurnPercentage, tracker] = churnTuple;

        // Structural contract cross-validation
        if (contractTotalWeight !== tracker.totalWeight) {
          contractSupport = 'unsupported';
          indeterminateReasons.push(
            `Contract ABI mismatch: l1TotalWeight() (${contractTotalWeight.toString()}) != getChurnTracker().totalWeight (${tracker.totalWeight.toString()}).`
          );
        } else if (
          !subnetIdHex || contractSubnetHex.toLowerCase() !== subnetIdHex.toLowerCase() || /^0x0+$/.test(contractSubnetHex)
        ) {
          contractSupport = 'unsupported';
          indeterminateReasons.push(
            `ValidatorManager.subnetID() (${contractSubnetHex}) does not match queried SubnetID hex (${subnetIdHex}).`
          );
        } else if (
          maximumChurnPercentage === 0 ||
          maximumChurnPercentage > MAXIMUM_CHURN_PERCENTAGE_LIMIT ||
          churnPeriodSeconds > MAXIMUM_CHURN_PERIOD_SECONDS
        ) {
          contractSupport = 'unsupported';
          indeterminateReasons.push(
            `Out-of-range ValidatorManager settings (maximumChurnPercentage=${maximumChurnPercentage}, churnPeriodSeconds=${churnPeriodSeconds.toString()}) — unsupported or custom manager implementation.`
          );
        } else if (!initialized) {
          contractSupport = 'uninitialized';
          churn = {
            churnPeriodSeconds: churnPeriodSeconds.toString(10),
            maximumChurnPercentage: Number(maximumChurnPercentage),
            startTime: tracker.startTime.toString(10),
            initialWeight: tracker.initialWeight.toString(10),
            totalWeight: tracker.totalWeight.toString(10),
            churnAmount: tracker.churnAmount.toString(10),
          };
        } else {
          contractSupport = 'abi-compatible-unverified';
          indeterminateReasons.push(LIVE_IMPLEMENTATION_UNATTESTED);
          churn = {
            churnPeriodSeconds: churnPeriodSeconds.toString(10),
            maximumChurnPercentage: Number(maximumChurnPercentage),
            startTime: tracker.startTime.toString(10),
            initialWeight: tracker.initialWeight.toString(10),
            totalWeight: tracker.totalWeight.toString(10),
            churnAmount: tracker.churnAmount.toString(10),
          };

          // Enrich per-validator contract status via getNodeValidationID + getValidator
          await Promise.all(
            validators.map(async (v) => {
              if (!v.nodeIdHex) { indeterminateReasons.push(`Missing valid validator node ID: ${v.nodeId}`); return; }
              try {
                const onChainValId = await client.readContract({
                  address: managerAddress,
                  blockNumber: pinnedBlock,
                  abi: VALIDATOR_MANAGER_READ_ABI,
                  functionName: 'getNodeValidationID',
                  args: [v.nodeIdHex as `0x${string}`],
                });
                if (
                  onChainValId &&
                  onChainValId !== '0x0000000000000000000000000000000000000000000000000000000000000000'
                ) {
                  const originalId = normalizeId32ToHex(v.validationId);
                  if (!originalId || originalId.toLowerCase() !== onChainValId.toLowerCase()) indeterminateReasons.push(`P-Chain/EVM validation ID mismatch for ${v.nodeId}`);
                  const onChainVal = await client.readContract({
                    address: managerAddress,
                    blockNumber: pinnedBlock,
                    abi: VALIDATOR_MANAGER_READ_ABI,
                    functionName: 'getValidator',
                    args: [onChainValId],
                  });
                  v.status = mapSolidityValidatorStatus(Number(onChainVal.status));
                  if (onChainVal.nodeID.toLowerCase() !== v.nodeIdHex.toLowerCase()) indeterminateReasons.push(`P-Chain/EVM node ID mismatch for ${v.nodeId}`);
                  if (onChainVal.weight.toString(10) !== v.weight) indeterminateReasons.push(`P-Chain/EVM per-validator weight mismatch for ${v.nodeId}: ${v.weight} vs ${onChainVal.weight}`);
                  if (v.status !== 'Active' || onChainVal.sentNonce !== onChainVal.receivedNonce) indeterminateReasons.push(`Non-active or unsettled manager validator state for ${v.nodeId}: ${v.status}`);
                  // Preserve the independently observed P-Chain weight.
                  if (onChainVal.startTime > 0n) v.startedAt = Number(onChainVal.startTime);
                  if (onChainVal.endTime > 0n) v.endedAt = Number(onChainVal.endTime);
                } else { indeterminateReasons.push(`Missing manager validation ID for ${v.nodeId}`); }
              } catch (err) {
                indeterminateReasons.push(`Unverified manager validator ${v.nodeId}: ${err instanceof Error ? err.message : String(err)}`);
              }
            })
          );

          // Reconcile contract totalWeight vs P-Chain active validator weight
          const contractTrackedSum = validators.reduce((acc, v) => acc + BigInt(v.weight), 0n);

          if (contractTrackedSum !== tracker.totalWeight) {
            warnings.push(
              `Contract l1TotalWeight (${tracker.totalWeight.toString()}) differs from visible P-Chain validator weight sum (${contractTrackedSum.toString()}) — possible unindexed PendingAdded validator or in-flight Warp weight update.`
            );
            indeterminateReasons.push(
              `Unreconciled weight difference between ValidatorManager.l1TotalWeight() (${tracker.totalWeight.toString()}) and P-Chain validator list (${contractTrackedSum.toString()}).`
            );
          }
        }
      }
    } catch (err) {
      contractSupport = 'unsupported';
      missingFields.push('Verified ValidatorManager eth_call response');
      indeterminateReasons.push(
        `Failed to verify ValidatorManager via eth_call at ${rawManagerAddress} (${resolvedRpcUrl}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const evaluatedTimestamp = evmBlockTimestamp ?? nowUnixSeconds;
  const isStale =
    evmBlockTimestamp !== null
      ? Math.abs(nowUnixSeconds - evmBlockTimestamp) > stalenessThresholdSeconds
      : false;

  if (isStale && evmBlockTimestamp !== null) {
    indeterminateReasons.push(
      `EVM block timestamp (${evmBlockTimestamp}) is stale by ${Math.abs(nowUnixSeconds - evmBlockTimestamp)}s (threshold: ${stalenessThresholdSeconds}s).`
    );
  }

  return {
    provenance: {
      mode: 'LIVE',
      network: options.network,
      subnetId,
      subnetIdHex,
      blockchainId: primaryChain?.blockchainId,
      blockchainName: primaryChain?.blockchainName,
      evmChainId: primaryChain?.evmChainId ?? null,
      validatorManagerBlockchainId,
      validatorManagerAddress: rawManagerAddress || undefined,
      validatorManagerRpcUrl: resolvedRpcUrl || undefined,
      contractSupport,
      isValidatorSetInitialized,
      pChainEndpoint: endpoints.pChainRpc,
      pChainHeight,
      dataApiEndpoint: endpoints.dataApiBase,
      evmBlockNumber,
      evmBlockTimestamp,
      fetchedAtIso,
      evaluatedTimestamp,
      stalenessThresholdSeconds,
      isStale,
      missingFields,
      warnings,
      indeterminateReasons,
    },
    validators,
    churn,
  };
}
