import { sha256 } from 'viem';

export const UINT64_MAX = 18_446_744_073_709_551_615n;
export const REGISTRATION_EXPIRY_SECONDS = 86_400n;
export const MAXIMUM_CHURN_PERIOD_SECONDS = 86_400n;
export const MAXIMUM_CHURN_PERCENTAGE_LIMIT = 20;
export const OPERATIONAL_ONLINE_GUIDELINE_BPS = 8_000; // 80.00% operational guideline (not a consensus guarantee)

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map<string, bigint>(
  Array.from(BASE58_ALPHABET).map((ch, idx) => [ch, BigInt(idx)])
);

export type WeightParseResult =
  | { ok: true; value: bigint; canonical: string }
  | { ok: false; code: 'EMPTY_WEIGHT' | 'NON_INTEGER_WEIGHT' | 'ZERO_WEIGHT' | 'UINT64_OVERFLOW'; message: string };

/**
 * Parses a decimal string into a uint64 bigint without floating-point rounding.
 * By default requires positive weight (>= 1) for validator weights; set allowZero=true for tracker counters.
 */
export function parseUint64Decimal(raw: string, options?: { allowZero?: boolean }): WeightParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: 'EMPTY_WEIGHT', message: 'Weight value is empty.' };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      code: 'NON_INTEGER_WEIGHT',
      message: `Invalid weight "${raw}": must be a non-negative base-10 integer string.`,
    };
  }
  const value = BigInt(trimmed);
  if (!options?.allowZero && value === 0n) {
    return {
      ok: false,
      code: 'ZERO_WEIGHT',
      message: 'Validator weight must be at least 1 (weight 0 is invalid for active/registered L1 validators).',
    };
  }
  if (value > UINT64_MAX) {
    return {
      ok: false,
      code: 'UINT64_OVERFLOW',
      message: `Weight ${trimmed} exceeds Solidity uint64 maximum (${UINT64_MAX.toString()}).`,
    };
  }
  return { ok: true, value, canonical: value.toString(10) };
}

export function formatWeight(value: bigint): string {
  return value.toString(10);
}

/**
 * Computes basis points (0..10000) using exact integer floor division: floor((part * 10000) / total).
 */
export function computeBasisPoints(part: bigint, total: bigint): number {
  if (total <= 0n) return 0;
  return Number((part * 10_000n) / total);
}

export function formatBasisPoints(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = Math.abs(bps % 100);
  return frac === 0 ? `${whole}%` : `${whole}.${frac.toString().padStart(2, '0')}%`;
}

/**
 * Decodes an Avalanche CB58 string (Base58 with trailing 4-byte single-SHA256 checksum) into raw payload bytes.
 */
export function decodeCb58(encoded: string): Uint8Array | null {
  if (!encoded || encoded.length < 5) return null;
  let num = 0n;
  for (const ch of encoded) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) return null;
    num = num * 58n + digit;
  }

  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();

  let leadingZeros = 0;
  for (const ch of encoded) {
    if (ch === '1') leadingZeros += 1;
    else break;
  }

  const full = new Uint8Array(leadingZeros + bytes.length);
  full.set(bytes, leadingZeros);
  if (full.length < 5) return null;

  const payload = full.slice(0, full.length - 4);
  const checksum = full.slice(full.length - 4);
  const digestHex = sha256(payload); // '0x...' (66 chars = 32 bytes)
  const expectedChecksumHex = digestHex.slice(-8).toLowerCase();
  const actualChecksumHex = Array.from(checksum)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  if (expectedChecksumHex !== actualChecksumHex) {
    return null;
  }
  return payload;
}

export function bytesToHexLower(bytes: Uint8Array): `0x${string}` {
  return `0x${Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * Normalizes an Avalanche NodeID ("NodeID-<cb58>" or 20-byte "0x..." hex) to canonical 20-byte lowercase hex.
 * ValidatorManager.sol enforces NODE_ID_LENGTH == 20 bytes.
 */
export function normalizeNodeIdToHex(nodeId: string): { ok: true; hex: `0x${string}` } | { ok: false; message: string } {
  const trimmed = nodeId.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    return { ok: true, hex: trimmed.toLowerCase() as `0x${string}` };
  }
  if (trimmed.startsWith('NodeID-')) {
    const cb58Part = trimmed.slice('NodeID-'.length);
    const decoded = decodeCb58(cb58Part);
    if (!decoded || decoded.length !== 20) {
      return {
        ok: false,
        message: `Invalid Avalanche NodeID "${trimmed}": CB58 checksum failed or decoded length is not 20 bytes.`,
      };
    }
    return { ok: true, hex: bytesToHexLower(decoded) };
  }
  return {
    ok: false,
    message: `Invalid NodeID "${trimmed}": expected "NodeID-<cb58>" or 20-byte hex ("0x" + 40 hex chars).`,
  };
}

/**
 * Decodes a 32-byte Avalanche SubnetID / BlockchainID from CB58 or 0x-prefixed bytes32 hex.
 */
export function normalizeId32ToHex(id: string): `0x${string}` | null {
  const trimmed = id.trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    return trimmed.toLowerCase() as `0x${string}`;
  }
  const decoded = decodeCb58(trimmed);
  if (!decoded || decoded.length !== 32) return null;
  return bytesToHexLower(decoded);
}
