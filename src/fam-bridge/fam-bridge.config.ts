/**
 * FAM multichain (Wormhole NTT) configuration.
 *
 * FAM is the FARM Coin ASA (mainnet 3808875871, 6 decimals, 21M fixed supply).
 * Algorand is the hub in LOCKING mode: FAM leaving Algorand is locked in the
 * NttToken app and the same amount is minted on the peer chain (BURNING mode
 * there). Total supply across all chains stays at 21M.
 *
 * Default OFF. Only variable NAMES are ever reported, never values of secrets
 * (this module reads no secrets: users sign in their own wallet).
 */
type Env = Record<string, string | undefined>;

export const FAM_MAINNET_ASA_ID = 3808875871n;
export const FAM_DECIMALS = 6;
/** Wormhole chain id of Algorand (same on mainnet and testnet). */
export const ALGORAND_WORMHOLE_CHAIN_ID = 8;

export type FamNetwork = 'mainnet' | 'testnet';

export type FamPeerKey =
  | 'BASE'
  | 'ARBITRUM'
  | 'OPTIMISM'
  | 'BSC'
  | 'POLYGON'
  | 'AVALANCHE';

export interface FamPeerChain {
  key: FamPeerKey;
  label: string;
  wormholeChainId: number;
  evmChainId: number;
  /** Native gas token the user needs a little of on this chain. */
  gasToken: string;
  tokenAddress: string;
  nttManagerAddress: string;
  transceiverAddress: string;
  explorerTx: string;
  explorerAddress: string;
}

/**
 * Live mainnet deployment (burning mode, 50,000 FAM/day each way). Deployed and
 * verified 2026-12-11 by deployer 0x0D544AEdA24E8095769F02a8D4336Ef59C723cAC.
 * Env vars FAM_NTT_<KEY>_{TOKEN,MANAGER,TRANSCEIVER}_ADDRESS override these.
 * NEVER add the accidental duplicate Polygon token 0xD52119bF…b270 here.
 */
export const FAM_MAINNET_ALGORAND = {
  nttTokenAppId: 3808912355n,
  nttManagerAppId: 3808912488n,
  transceiverAppId: 3808912571n,
};
const FAM_TOKEN = '0xe32c2ed54E398E77Daf673A120C55c8b95b1fbde';
const SHARED_MANAGER = '0x1b9513c06Bb5fd01Bed12152Ba86E0111FD13563';
const SHARED_TRANSCEIVER = '0x16Cf12765800225De7314b09A4F3Ea97E9585FFd';

interface PeerDefault {
  key: FamPeerKey;
  label: string;
  wormholeChainId: number;
  evmChainId: number;
  gasToken: string;
  explorer: string;
  token: string;
  manager: string;
  transceiver: string;
}

export const FAM_MAINNET_PEERS: PeerDefault[] = [
  ['BASE', 'Base', 30, 8453, 'ETH', 'https://basescan.org'],
  ['ARBITRUM', 'Arbitrum', 23, 42161, 'ETH', 'https://arbiscan.io'],
  ['OPTIMISM', 'Optimism', 24, 10, 'ETH', 'https://optimistic.etherscan.io'],
  ['BSC', 'BNB Chain', 4, 56, 'BNB', 'https://bscscan.com'],
  ['POLYGON', 'Polygon', 5, 137, 'POL', 'https://polygonscan.com'],
  ['AVALANCHE', 'Avalanche', 6, 43114, 'AVAX', 'https://snowtrace.io'],
].map(([key, label, wh, evm, gas, explorer]) => ({
  key: key as FamPeerKey,
  label: label as string,
  wormholeChainId: wh as number,
  evmChainId: evm as number,
  gasToken: gas as string,
  explorer: explorer as string,
  token: FAM_TOKEN,
  // Polygon's NTT contracts landed on different addresses (see note above).
  manager:
    key === 'POLYGON'
      ? '0x993416dd909a27c7eC93BB9a331ad853863A27F1'
      : SHARED_MANAGER,
  transceiver:
    key === 'POLYGON'
      ? '0xc483eBc5E885A17a01DbFC3357425f0358f8A937'
      : SHARED_TRANSCEIVER,
}));

export const FAM_PEER_KEYS: FamPeerKey[] = FAM_MAINNET_PEERS.map((p) => p.key);

export interface FamBridgeConfig {
  /** FAM_MULTICHAIN_ENABLED=true AND every required value present AND no problems. */
  enabled: boolean;
  flag: boolean;
  network: FamNetwork;
  asaId: bigint;
  algorand: {
    nttTokenAppId: bigint | null;
    nttManagerAppId: bigint | null;
    transceiverAppId: bigint | null;
  };
  peers: FamPeerChain[];
  limits: { minFam: number; maxFamPerTransfer: number };
  problems: string[];
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function appId(
  env: Env,
  name: string,
  fallback: bigint | null,
  problems: string[],
): bigint | null {
  const raw = env[name]?.trim();
  if (!raw) {
    if (fallback === null) problems.push(`${name} is not set`);
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    problems.push(`${name} must be a number`);
    return null;
  }
  return BigInt(raw);
}

function evmAddress(
  env: Env,
  name: string,
  fallback: string,
  problems: string[],
): string {
  const raw = env[name]?.trim() || fallback;
  if (!raw) problems.push(`${name} is not set`);
  else if (!EVM_ADDRESS.test(raw)) problems.push(`${name} is not a 0x address`);
  return raw;
}

function num(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

export function famBridgeConfig(env: Env = process.env): FamBridgeConfig {
  const problems: string[] = [];
  const flag = env.FAM_MULTICHAIN_ENABLED === 'true';
  const network: FamNetwork =
    env.FAM_NTT_NETWORK === 'testnet' ? 'testnet' : 'mainnet';
  const mainnet = network === 'mainnet';

  let asaId = FAM_MAINNET_ASA_ID;
  const rawAsa = env.FAM_ASA_ID?.trim();
  if (rawAsa) {
    if (/^\d+$/.test(rawAsa)) asaId = BigInt(rawAsa);
    else problems.push('FAM_ASA_ID must be a number');
  }
  // Guard against pointing mainnet at the wrong coin (e.g. the FARM stablecoin).
  if (mainnet && asaId !== FAM_MAINNET_ASA_ID) {
    problems.push('FAM_ASA_ID must be 3808875871 on mainnet');
  }

  const dflt = mainnet ? FAM_MAINNET_ALGORAND : null;
  const algorand = {
    nttTokenAppId: appId(
      env,
      'FAM_NTT_ALGORAND_TOKEN_APP_ID',
      dflt?.nttTokenAppId ?? null,
      problems,
    ),
    nttManagerAppId: appId(
      env,
      'FAM_NTT_ALGORAND_MANAGER_APP_ID',
      dflt?.nttManagerAppId ?? null,
      problems,
    ),
    transceiverAppId: appId(
      env,
      'FAM_NTT_ALGORAND_TRANSCEIVER_APP_ID',
      dflt?.transceiverAppId ?? null,
      problems,
    ),
  };

  const defaults: PeerDefault[] = mainnet
    ? FAM_MAINNET_PEERS
    : [
        {
          key: 'BASE',
          label: 'Base Sepolia',
          wormholeChainId: 10004,
          evmChainId: 84532,
          gasToken: 'ETH',
          explorer: 'https://sepolia.basescan.org',
          token: '',
          manager: '',
          transceiver: '',
        },
      ];
  const peers: FamPeerChain[] = defaults.map((d) => ({
    key: d.key,
    label: d.label,
    wormholeChainId: d.wormholeChainId,
    evmChainId: d.evmChainId,
    gasToken: d.gasToken,
    tokenAddress: evmAddress(
      env,
      `FAM_NTT_${d.key}_TOKEN_ADDRESS`,
      d.token,
      problems,
    ),
    nttManagerAddress: evmAddress(
      env,
      `FAM_NTT_${d.key}_MANAGER_ADDRESS`,
      d.manager,
      problems,
    ),
    transceiverAddress: evmAddress(
      env,
      `FAM_NTT_${d.key}_TRANSCEIVER_ADDRESS`,
      d.transceiver,
      problems,
    ),
    explorerTx: `${d.explorer}/tx/`,
    explorerAddress: `${d.explorer}/address/`,
  }));

  const minFam = num(env, 'FAM_BRIDGE_MIN', 1);
  const maxFamPerTransfer = num(env, 'FAM_BRIDGE_MAX_PER_TRANSFER', 50_000);
  if (minFam > maxFamPerTransfer)
    problems.push('FAM_BRIDGE_MIN is above FAM_BRIDGE_MAX_PER_TRANSFER');

  return {
    enabled: flag && problems.length === 0,
    flag,
    network,
    asaId,
    algorand,
    peers,
    limits: { minFam, maxFamPerTransfer },
    problems,
  };
}

/** Whole FAM (max 6 decimals) to base units. Throws on bad input. */
export function famToBaseUnits(amount: number): bigint {
  if (!Number.isFinite(amount) || amount <= 0)
    throw new Error('amount must be positive');
  const fixed = amount.toFixed(FAM_DECIMALS);
  if (Number(fixed) !== amount)
    throw new Error(`amount has more than ${FAM_DECIMALS} decimals`);
  const [whole, frac] = fixed.split('.');
  return BigInt(whole) * 10n ** BigInt(FAM_DECIMALS) + BigInt(frac);
}

/** EVM 20-byte address left-padded to the 32-byte Wormhole universal address. */
export function evmToUniversal(address: string): string {
  if (!EVM_ADDRESS.test(address)) throw new Error('not a 0x address');
  return '0x' + address.slice(2).toLowerCase().padStart(64, '0');
}

export function wormholeScanUrl(txId: string, network: FamNetwork): string {
  const n = network === 'mainnet' ? 'Mainnet' : 'Testnet';
  return `https://wormholescan.io/#/tx/${encodeURIComponent(txId)}?network=${n}`;
}

/** Per-user daily cap (FAM) for in-app custodial bridging (FAM_BRIDGE_USER_DAILY_MAX). */
export function famBridgeDailyMax(env: Env = process.env): number {
  return num(env, 'FAM_BRIDGE_USER_DAILY_MAX', 10_000);
}
