import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import solc from 'solc';
import { createBlock } from '@ethereumjs/block';
import { Common, Hardfork, Mainnet } from '@ethereumjs/common';
import { createAddressFromString, hexToBytes, bytesToHex } from '@ethereumjs/util';
import { createVM, VM } from '@ethereumjs/vm';
import {
  Abi,
  Hex,
  decodeErrorResult,
  decodeFunctionResult,
  encodeDeployData,
  encodeFunctionData,
  parseAbi,
} from 'viem';
import { VALIDATOR_MANAGER_HARNESS_ABI } from '../src/live/abi';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const WARP_PRECOMPILE_ADDRESS = '0x0200000000000000000000000000000000000005';
const VALIDATOR_MESSAGES_LIB_ADDRESS = '0x0000000000000000000000000000000000001001';
const ADMIN_ADDRESS = '0x1000000000000000000000000000000000000001';
const P_CHAIN_ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000';
const MANAGER_BLOCKCHAIN_ID = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SUBNET_ID_HEX = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DUMMY_BLS_PUBKEY = ('0x' + 'aa'.repeat(48)) as Hex;

const MOCK_WARP_ABI = parseAbi([
  'function setBlockchainID(bytes32 blockchainID)',
  'function setVerifiedWarpMessage(uint32 index, bytes32 sourceChainID, address originSenderAddress, bytes payload, bool valid)',
  'function helperPackConversionMessage((bytes32 subnetID, bytes32 validatorManagerBlockchainID, address validatorManagerAddress, (bytes nodeID, bytes blsPublicKey, uint64 weight)[] initialValidators) conversionData) pure returns (bytes)',
  'function helperPackRegistrationMessage(bytes32 validationID, bool registered) pure returns (bytes)',
]);

interface CompiledArtifacts {
  validatorManagerAbi: Abi;
  validatorManagerBytecode: Hex;
  validatorMessagesDeployedBytecode: Hex;
  mockWarpDeployedBytecode: Hex;
}

let cachedArtifacts: CompiledArtifacts | null = null;

function resolveSolidityImport(importPath: string): { contents?: string; error?: string } {
  let candidate: string;
  if (importPath.startsWith('@openzeppelin/contracts-upgradeable@5.0.2/')) {
    const rel = importPath.replace('@openzeppelin/contracts-upgradeable@5.0.2/', '');
    candidate = path.join(PROJECT_ROOT, 'node_modules', '@openzeppelin', 'contracts-upgradeable', rel);
  } else if (importPath.startsWith('@openzeppelin/contracts@5.0.2/')) {
    const rel = importPath.replace('@openzeppelin/contracts@5.0.2/', '');
    candidate = path.join(PROJECT_ROOT, 'node_modules', '@openzeppelin', 'contracts', rel);
  } else if (importPath.startsWith('@openzeppelin/')) {
    candidate = path.join(PROJECT_ROOT, 'node_modules', importPath);
  } else if (importPath === '@subnet-evm/IWarpMessenger.sol') {
    candidate = path.join(PROJECT_ROOT, 'contracts', 'interfaces', 'IWarpMessenger.sol');
  } else if (importPath.startsWith('@utilities/')) {
    const rel = importPath.replace('@utilities/', '');
    candidate = path.join(PROJECT_ROOT, 'contracts', 'utilities', rel);
  } else {
    candidate = path.resolve(PROJECT_ROOT, importPath);
  }

  if (fs.existsSync(candidate)) {
    return { contents: fs.readFileSync(candidate, 'utf8') };
  }
  return { error: `File not found: ${importPath} (looked at ${candidate})` };
}

export function compileUpstreamValidatorManager(): CompiledArtifacts {
  if (cachedArtifacts) return cachedArtifacts;

  const sources: Record<string, { content: string }> = {
    'contracts/validator-manager/ValidatorManager.sol': {
      content: fs.readFileSync(
        path.join(PROJECT_ROOT, 'contracts/validator-manager/ValidatorManager.sol'),
        'utf8'
      ),
    },
    'contracts/validator-manager/ACP99Manager.sol': {
      content: fs.readFileSync(
        path.join(PROJECT_ROOT, 'contracts/validator-manager/ACP99Manager.sol'),
        'utf8'
      ),
    },
    'contracts/validator-manager/ValidatorMessages.sol': {
      content: fs.readFileSync(
        path.join(PROJECT_ROOT, 'contracts/validator-manager/ValidatorMessages.sol'),
        'utf8'
      ),
    },
    'contracts/validator-manager/interfaces/IValidatorManager.sol': {
      content: fs.readFileSync(
        path.join(PROJECT_ROOT, 'contracts/validator-manager/interfaces/IValidatorManager.sol'),
        'utf8'
      ),
    },
    'contracts/validator-manager/interfaces/IACP99Manager.sol': {
      content: fs.readFileSync(
        path.join(PROJECT_ROOT, 'contracts/validator-manager/interfaces/IACP99Manager.sol'),
        'utf8'
      ),
    },
    'contracts/test/MockWarpMessenger.sol': {
      content: fs.readFileSync(path.join(PROJECT_ROOT, 'contracts/test/MockWarpMessenger.sol'), 'utf8'),
    },
  };

  const input = {
    language: 'Solidity',
    sources,
    settings: {
      evmVersion: 'cancun',
      optimizer: { enabled: true, runs: 200 },
      libraries: {
        'contracts/validator-manager/ValidatorMessages.sol': {
          ValidatorMessages: VALIDATOR_MESSAGES_LIB_ADDRESS,
        },
      },
      outputSelection: {
        '*': {
          '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'],
        },
      },
    },
  };

  const output = JSON.parse(solc.compile(JSON.stringify(input), { import: resolveSolidityImport }));
  const errors = (output.errors ?? []).filter((e: { severity: string }) => e.severity === 'error');
  if (errors.length > 0) {
    throw new Error(
      `Solidity compilation failed:\n${errors.map((e: { formattedMessage: string }) => e.formattedMessage).join('\n')}`
    );
  }

  const vmContract = output.contracts['contracts/validator-manager/ValidatorManager.sol']['ValidatorManager'];
  const msgLib = output.contracts['contracts/validator-manager/ValidatorMessages.sol']['ValidatorMessages'];
  const warpMock = output.contracts['contracts/test/MockWarpMessenger.sol']['MockWarpMessenger'];

  cachedArtifacts = {
    validatorManagerAbi: vmContract.abi as Abi,
    validatorManagerBytecode: `0x${vmContract.evm.bytecode.object}` as Hex,
    validatorMessagesDeployedBytecode: `0x${msgLib.evm.deployedBytecode.object}` as Hex,
    mockWarpDeployedBytecode: `0x${warpMock.evm.deployedBytecode.object}` as Hex,
  };
  return cachedArtifacts;
}

export interface RealContractCallOutcome<T = unknown> {
  ok: boolean;
  value?: T;
  errorName?: string;
  errorArgs?: readonly unknown[];
  rawRevertHex?: Hex;
}

export class ValidatorManagerEvmHarness {
  private vm!: VM;
  private common!: Common;
  private managerAddress!: Hex;
  private nextWarpIndex = 0;
  private artifacts!: CompiledArtifacts;

  static async create(params: {
    initialValidators: Array<{ nodeIdHex: Hex; weight: bigint }>;
    churnPeriodSeconds: bigint;
    maximumChurnPercentage: number;
    initialTimestamp: number;
  }): Promise<ValidatorManagerEvmHarness> {
    const instance = new ValidatorManagerEvmHarness();
    await instance.init(params);
    return instance;
  }

  private async init(params: {
    initialValidators: Array<{ nodeIdHex: Hex; weight: bigint }>;
    churnPeriodSeconds: bigint;
    maximumChurnPercentage: number;
    initialTimestamp: number;
  }): Promise<void> {
    this.artifacts = compileUpstreamValidatorManager();
    this.common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun });
    this.vm = await createVM({ common: this.common });

    // 1. Install ValidatorMessages linked library & MockWarpMessenger precompile at 0x0200...0005
    await this.vm.stateManager.putCode(
      createAddressFromString(VALIDATOR_MESSAGES_LIB_ADDRESS),
      hexToBytes(this.artifacts.validatorMessagesDeployedBytecode)
    );
    await this.vm.stateManager.putCode(
      createAddressFromString(WARP_PRECOMPILE_ADDRESS),
      hexToBytes(this.artifacts.mockWarpDeployedBytecode)
    );

    // Configure MockWarpMessenger blockchainID
    await this.execRaw(
      WARP_PRECOMPILE_ADDRESS,
      encodeFunctionData({
        abi: MOCK_WARP_ABI,
        functionName: 'setBlockchainID',
        args: [MANAGER_BLOCKCHAIN_ID],
      }),
      params.initialTimestamp
    );

    // 2. Deploy unmodified upstream ValidatorManager(ICMInitializable.Allowed = 0)
    const deployData = encodeDeployData({
      abi: this.artifacts.validatorManagerAbi,
      bytecode: this.artifacts.validatorManagerBytecode,
      args: [0],
    });
    const block = createBlock({ header: { timestamp: BigInt(params.initialTimestamp) } }, { common: this.common });
    const deployRes = await this.vm.evm.runCall({
      caller: createAddressFromString(ADMIN_ADDRESS),
      data: hexToBytes(deployData),
      gasLimit: 15_000_000n,
      block,
    });
    if (deployRes.execResult.exceptionError || !deployRes.createdAddress) {
      throw new Error(`Failed to deploy ValidatorManager: ${deployRes.execResult.exceptionError?.error}`);
    }
    this.managerAddress = deployRes.createdAddress.toString() as Hex;

    // 3. Call ValidatorManager.initialize(settings)
    const initCall = await this.callManager(
      'initialize',
      [
        {
          admin: ADMIN_ADDRESS,
          subnetID: SUBNET_ID_HEX,
          churnPeriodSeconds: params.churnPeriodSeconds,
          maximumChurnPercentage: params.maximumChurnPercentage,
        },
      ],
      params.initialTimestamp
    );
    if (!initCall.ok) {
      throw new Error(`ValidatorManager.initialize reverted: ${initCall.errorName}`);
    }

    // 4. Construct real SubnetToL1ConversionMessage via ValidatorMessages library & call initializeValidatorSet
    const conversionData = {
      subnetID: SUBNET_ID_HEX as Hex,
      validatorManagerBlockchainID: MANAGER_BLOCKCHAIN_ID as Hex,
      validatorManagerAddress: this.managerAddress,
      initialValidators: params.initialValidators.map((v) => ({
        nodeID: v.nodeIdHex,
        blsPublicKey: DUMMY_BLS_PUBKEY,
        weight: v.weight,
      })),
    };

    const conversionWarpPayload = await this.callWarpHelper<Hex>(
      'helperPackConversionMessage',
      [conversionData],
      params.initialTimestamp
    );

    const msgIdx = this.nextWarpIndex++;
    await this.seedPChainWarpMessage(msgIdx, conversionWarpPayload, params.initialTimestamp);

    const initSetCall = await this.callManager(
      'initializeValidatorSet',
      [conversionData, msgIdx],
      params.initialTimestamp
    );
    if (!initSetCall.ok) {
      throw new Error(`ValidatorManager.initializeValidatorSet reverted: ${initSetCall.errorName}`);
    }
  }

  private async execRaw(to: Hex, data: Hex, timestamp: number) {
    const block = createBlock({ header: { timestamp: BigInt(timestamp) } }, { common: this.common });
    return this.vm.evm.runCall({
      caller: createAddressFromString(ADMIN_ADDRESS),
      to: createAddressFromString(to),
      data: hexToBytes(data),
      gasLimit: 10_000_000n,
      block,
    });
  }

  private async callWarpHelper<T>(
    functionName: 'helperPackConversionMessage' | 'helperPackRegistrationMessage',
    args: readonly unknown[],
    timestamp: number
  ): Promise<T> {
    const data = encodeFunctionData({
      abi: MOCK_WARP_ABI,
      functionName,
      args: args as never,
    });
    const res = await this.execRaw(WARP_PRECOMPILE_ADDRESS, data, timestamp);
    if (res.execResult.exceptionError) {
      throw new Error(`MockWarpMessenger.${functionName} reverted: ${res.execResult.exceptionError.error}`);
    }
    return decodeFunctionResult({
      abi: MOCK_WARP_ABI,
      functionName,
      data: bytesToHex(res.execResult.returnValue) as Hex,
    }) as T;
  }

  private async seedPChainWarpMessage(index: number, payload: Hex, timestamp: number) {
    const data = encodeFunctionData({
      abi: MOCK_WARP_ABI,
      functionName: 'setVerifiedWarpMessage',
      args: [
        index,
        P_CHAIN_ZERO_BYTES32,
        '0x0000000000000000000000000000000000000000',
        payload,
        true,
      ],
    });
    await this.execRaw(WARP_PRECOMPILE_ADDRESS, data, timestamp);
  }

  async callManager<T = unknown>(
    functionName: string,
    args: readonly unknown[],
    timestamp: number
  ): Promise<RealContractCallOutcome<T>> {
    const data = encodeFunctionData({
      abi: VALIDATOR_MANAGER_HARNESS_ABI,
      functionName: functionName as never,
      args: args as never,
    });

    // Snapshot EVM state checkpoint so reverts roll back cleanly (runCall rolls back internal frame automatically on revert)
    const res = await this.execRaw(this.managerAddress, data, timestamp);
    const returnHex = bytesToHex(res.execResult.returnValue) as Hex;

    if (res.execResult.exceptionError) {
      if (returnHex && returnHex !== '0x') {
        try {
          const decodedErr = decodeErrorResult({
            abi: VALIDATOR_MANAGER_HARNESS_ABI,
            data: returnHex,
          });
          return {
            ok: false,
            errorName: decodedErr.errorName,
            errorArgs: decodedErr.args,
            rawRevertHex: returnHex,
          };
        } catch {
          // Panic(uint256) selector 0x4e487b71
          if (returnHex.startsWith('0x4e487b71')) {
            return { ok: false, errorName: 'Panic', rawRevertHex: returnHex };
          }
          return { ok: false, errorName: 'UnknownRevert', rawRevertHex: returnHex };
        }
      }
      return { ok: false, errorName: res.execResult.exceptionError.error };
    }

    const decoded = decodeFunctionResult({
      abi: VALIDATOR_MANAGER_HARNESS_ABI,
      functionName: functionName as never,
      data: returnHex,
    }) as T;

    return { ok: true, value: decoded };
  }

  async initiateAdd(nodeIdHex: Hex, weight: bigint, timestamp: number): Promise<RealContractCallOutcome<Hex>> {
    const owner = { threshold: 1, addresses: [ADMIN_ADDRESS as Hex] };
    return this.callManager<Hex>(
      'initiateValidatorRegistration',
      [nodeIdHex, DUMMY_BLS_PUBKEY, owner, owner, weight],
      timestamp
    );
  }

  async completeAdd(
    validationId: Hex,
    timestamp: number,
    registered = true
  ): Promise<RealContractCallOutcome<Hex>> {
    const payload = await this.callWarpHelper<Hex>(
      'helperPackRegistrationMessage',
      [validationId, registered],
      timestamp
    );
    const idx = this.nextWarpIndex++;
    await this.seedPChainWarpMessage(idx, payload, timestamp);
    return this.callManager<Hex>('completeValidatorRegistration', [idx], timestamp);
  }

  async initiateRemove(validationId: Hex, timestamp: number): Promise<RealContractCallOutcome<void>> {
    return this.callManager<void>('initiateValidatorRemoval', [validationId], timestamp);
  }

  async completeRemove(
    validationId: Hex,
    timestamp: number,
    registered = false
  ): Promise<RealContractCallOutcome<Hex>> {
    const payload = await this.callWarpHelper<Hex>(
      'helperPackRegistrationMessage',
      [validationId, registered],
      timestamp
    );
    const idx = this.nextWarpIndex++;
    await this.seedPChainWarpMessage(idx, payload, timestamp);
    return this.callManager<Hex>('completeValidatorRemoval', [idx], timestamp);
  }

  async initiateWeightUpdate(
    validationId: Hex,
    newWeight: bigint,
    timestamp: number
  ): Promise<RealContractCallOutcome<[bigint, Hex]>> {
    return this.callManager<[bigint, Hex]>(
      'initiateValidatorWeightUpdate',
      [validationId, newWeight],
      timestamp
    );
  }

  async getNodeValidationId(nodeIdHex: Hex, timestamp: number): Promise<Hex> {
    const res = await this.callManager<Hex>('getNodeValidationID', [nodeIdHex], timestamp);
    if (!res.ok || !res.value) throw new Error('getNodeValidationID failed');
    return res.value;
  }

  async getChurnTracker(timestamp: number) {
    const res = await this.callManager<
      [
        bigint,
        number,
        { startTime: bigint; initialWeight: bigint; totalWeight: bigint; churnAmount: bigint },
      ]
    >('getChurnTracker', [], timestamp);
    if (!res.ok || !res.value) throw new Error('getChurnTracker failed');
    return {
      churnPeriodSeconds: res.value[0],
      maximumChurnPercentage: Number(res.value[1]),
      startTime: res.value[2].startTime,
      initialWeight: res.value[2].initialWeight,
      totalWeight: res.value[2].totalWeight,
      churnAmount: res.value[2].churnAmount,
    };
  }

  async getValidator(validationId: Hex, timestamp: number) {
    const res = await this.callManager<{
      status: number;
      nodeID: Hex;
      startingWeight: bigint;
      sentNonce: bigint;
      receivedNonce: bigint;
      weight: bigint;
      startTime: bigint;
      endTime: bigint;
    }>('getValidator', [validationId], timestamp);
    if (!res.ok || !res.value) throw new Error('getValidator failed');
    return res.value;
  }
}
