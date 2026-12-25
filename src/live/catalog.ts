export interface LiveL1CatalogEntry {
  id: string;
  network: 'fuji' | 'mainnet';
  name: string;
  subnetId: string;
  description: string;
  /** Optional pre-known EVM RPC when ValidatorManager lives on Fuji/Mainnet C-Chain */
  defaultManagerRpcUrl?: string;
  expectedManagerState: 'verified-cchain' | 'private-l1-rpc';
}

export const FUJI_C_CHAIN_BLOCKCHAIN_ID = 'yH8D7ThNJkxmtkuv2jgBa4P1Rn3Qpr4pPr7QYNfcdoS6k6HWp';
export const MAINNET_C_CHAIN_BLOCKCHAIN_ID = '2q9e4r6Mu3U68nU1fYjgbR6JvwrRx36CohpAX5UQxse55x1Q5';

export const OFFICIAL_ENDPOINTS = {
  fuji: {
    pChainRpc: 'https://api.avax-test.network/ext/bc/P',
    cChainRpc: 'https://api.avax-test.network/ext/bc/C/rpc',
    dataApiBase: 'https://glacier-api.avax.network',
  },
  mainnet: {
    pChainRpc: 'https://api.avax.network/ext/bc/P',
    cChainRpc: 'https://api.avax.network/ext/bc/C/rpc',
    dataApiBase: 'https://glacier-api.avax.network',
  },
} as const;

/**
 * Verified public Fuji Testnet L1s discovered via Avalanche Data API & P-Chain.
 * Includes both C-Chain-hosted ValidatorManager L1s (full eth_call verification)
 * and sovereign L1-hosted ValidatorManager L1s (demonstrates honest UNKNOWN fallback when L1 RPC is private).
 */
export const LIVE_FUJI_CATALOG: LiveL1CatalogEntry[] = [
  {
    id: 'fuji-lifeaitestnetv',
    network: 'fuji',
    name: 'LifeAItestnetv (Fuji L1 — 2 Validators, Proxy Manager on Fuji C-Chain)',
    subnetId: '25YEBH59JH1B1BXaQp7KRE6B5gx7NcvywDUvCne9Q3yizZHbtR',
    description:
      'Multi-validator Fuji L1 (2 × 100 weight) with TransparentUpgradeableProxy ValidatorManager deployed on Fuji C-Chain (0x9d35...bb6b). Full read-only P-Chain + Data API + eth_call verification.',
    defaultManagerRpcUrl: OFFICIAL_ENDPOINTS.fuji.cChainRpc,
    expectedManagerState: 'verified-cchain',
  },
  {
    id: 'fuji-zchain',
    network: 'fuji',
    name: 'zChain (Fuji L1 — Direct ValidatorManager on Fuji C-Chain with Active Churn History)',
    subnetId: 'ZgGUEzEFrLSvUuMa4nXUz1qxtxzdsNp6BMaPqyhZYcuCeAS8g',
    description:
      'Fuji L1 with direct ValidatorManager deployment on Fuji C-Chain (0x2bec...82be) and recorded historical churn state (initialWeight 414 → totalWeight 404, churnAmount 10).',
    defaultManagerRpcUrl: OFFICIAL_ENDPOINTS.fuji.cChainRpc,
    expectedManagerState: 'verified-cchain',
  },
  {
    id: 'fuji-lifeaitest',
    network: 'fuji',
    name: 'lifeaitest (Fuji L1 — 2 Validators, Manager on Fuji C-Chain)',
    subnetId: 'AsMJbMEuan6M93Z8d71YU6wET4xTAVCpAGE9RVdFyYYGaGq8G',
    description:
      'Fuji L1 (2 × 100 weight) with ValidatorManager proxy on Fuji C-Chain (0xfd96...2b06).',
    defaultManagerRpcUrl: OFFICIAL_ENDPOINTS.fuji.cChainRpc,
    expectedManagerState: 'verified-cchain',
  },
  {
    id: 'fuji-beq-private-rpc',
    network: 'fuji',
    name: 'beQ Testnet (Fuji L1 — 5 × 100 Validators, Sovereign L1 Manager Without Public RPC)',
    subnetId: 'JYgGCBey1VhVPJJjAhpnt9g7r6yUc9AKxFUZUJMRA6LgcW6Gp',
    description:
      'Real 5 × 100 weight Fuji L1 whose ValidatorManager sits at 0xfacade... on its sovereign L1 chain without a public EVM RPC. Demonstrates honest UNKNOWN churn fallback with real P-Chain validator data.',
    expectedManagerState: 'private-l1-rpc',
  },
];
