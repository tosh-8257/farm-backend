import {
  chainConfig,
  ALGO_DECIMALS,
  FARM_DECIMALS,
  USDC_DECIMALS,
} from '../../chain-wallet/chain-config';
import { createHash } from 'crypto';
import { roleScheme, signerFromMnemonic } from '../../chain-wallet/signer';

type Env = Record<string, string | undefined>;

export const ONCHAIN_ASSETS = ['ALGO', 'FARM', 'USDC'] as const;
export type OnchainAsset = (typeof ONCHAIN_ASSETS)[number];

/** Circle USDC on Algorand MainNet. A different id on mainnet is refused. */
export const MAINNET_USDC_ASA_ID = 31566704n;

/** New Algorand accounts must hold at least 0.1 ALGO. */
export const ALGO_ACCOUNT_MIN_MICRO = 100_000n;

function envNumber(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

export interface OnchainAssetInfo {
  asset: OnchainAsset;
  assetId: bigint;
  decimals: number;
}

export interface OnchainWithdrawConfig {
  /** ONCHAIN_WITHDRAWALS_ENABLED=true AND chain wallets configured AND no problems. */
  enabled: boolean;
  flag: boolean;
  network: string;
  assets: OnchainAssetInfo[];
  problems: string[];
  limits: {
    minFarm: number;
    maxFarm: number;
    userDailyMaxFarm: number;
    platformDailyMaxFarm: number;
  };
  /** Kept on the funder when it is used as the ALGO/USDC hot wallet. */
  funderFloorMicro: bigint;
  /** How long a withdrawal may wait for hot-wallet liquidity before it is refunded. */
  liquidityWaitMs: number;
}

/**
 * Feature flag and limits for on-chain withdrawals. Only variable NAMES are
 * reported. Default OFF (ONCHAIN_WITHDRAWALS_ENABLED unset).
 */
export function onchainWithdrawConfig(
  env: Env = process.env,
): OnchainWithdrawConfig {
  const c = chainConfig(env);
  const flag = env.ONCHAIN_WITHDRAWALS_ENABLED === 'true';
  const problems: string[] = [...c.wallets.problems];
  if (!c.wallets.enabled)
    problems.push(
      `on-chain wallets are not configured (${c.wallets.missing.join(', ') || 'see chain status'})`,
    );
  const wanted = (env.ONCHAIN_WITHDRAW_ASSETS ?? 'ALGO,FARM,USDC')
    .split(',')
    .map((a) => a.trim().toUpperCase())
    .filter((a): a is OnchainAsset =>
      (ONCHAIN_ASSETS as readonly string[]).includes(a),
    );
  const assets: OnchainAssetInfo[] = [];
  for (const a of wanted) {
    if (a === 'ALGO') {
      assets.push({ asset: a, assetId: 0n, decimals: ALGO_DECIMALS });
    } else if (a === 'FARM') {
      if (!/^\d+$/.test(env.FARM_ASA_ID ?? '')) continue;
      // FARM is sent from the reserve, so its signer must be configured.
      if (!env.FARM_RESERVE_MNEMONIC?.trim()) {
        problems.push('FARM_RESERVE_MNEMONIC is needed to send FARM');
        continue;
      }
      assets.push({
        asset: a,
        assetId: BigInt(env.FARM_ASA_ID!),
        decimals: FARM_DECIMALS,
      });
    } else {
      if (!/^\d+$/.test(env.USDC_ASA_ID ?? '')) continue;
      const id = BigInt(env.USDC_ASA_ID!);
      if (c.network === 'mainnet' && id !== MAINNET_USDC_ASA_ID) {
        problems.push(
          `USDC_ASA_ID must be ${MAINNET_USDC_ASA_ID.toString()} on mainnet`,
        );
        continue;
      }
      assets.push({ asset: a, assetId: id, decimals: USDC_DECIMALS });
    }
  }
  if (
    env.ONCHAIN_WITHDRAW_HOT_MNEMONIC?.trim() &&
    !/^[A-Z2-7]{58}$/.test(env.ONCHAIN_WITHDRAW_HOT_ADDRESS ?? '')
  )
    problems.push(
      'ONCHAIN_WITHDRAW_HOT_ADDRESS must be set to the hot wallet address',
    );
  const limits = {
    minFarm: envNumber(env, 'ONCHAIN_WITHDRAW_MIN_FARM', 100),
    maxFarm: envNumber(env, 'ONCHAIN_WITHDRAW_MAX_FARM', 250_000),
    userDailyMaxFarm: envNumber(
      env,
      'ONCHAIN_WITHDRAW_USER_DAILY_MAX_FARM',
      500_000,
    ),
    platformDailyMaxFarm: envNumber(
      env,
      'ONCHAIN_WITHDRAW_PLATFORM_DAILY_MAX_FARM',
      2_000_000,
    ),
  };
  return {
    enabled: flag && c.wallets.enabled && !problems.length && assets.length > 0,
    flag,
    network: c.network,
    assets,
    problems,
    limits,
    funderFloorMicro: BigInt(
      Math.round(
        envNumber(env, 'ONCHAIN_WITHDRAW_FUNDER_FLOOR_ALGO', 10) * 1e6,
      ),
    ),
    liquidityWaitMs:
      envNumber(env, 'ONCHAIN_WITHDRAW_LIQUIDITY_WAIT_MINUTES', 60) * 60_000,
  };
}

export function explorerTxUrl(network: string, txId: string): string {
  const base =
    network === 'mainnet'
      ? 'https://explorer.perawallet.app/tx/'
      : 'https://testnet.explorer.perawallet.app/tx/';
  return `${base}${txId}`;
}

/** Number with at most `dp` decimals (no float noise like 0.1+0.2). */
export function hasAtMostDecimals(n: number, dp: number): boolean {
  if (!Number.isFinite(n)) return false;
  const f = 10 ** dp;
  return Math.abs(Math.round(n * f) - n * f) < 1e-6;
}

/**
 * KSh value -> asset base units, rounded DOWN so the platform never pays out
 * more than the settled FARM is worth.
 */
export function assetUnitsFor(
  settlementKes: number,
  rateKesPerAsset: number,
  decimals: number,
): bigint {
  if (!(settlementKes > 0) || !(rateKesPerAsset > 0)) return 0n;
  const units = Math.floor(
    (settlementKes / rateKesPerAsset) * 10 ** decimals + 1e-9,
  );
  return units > 0 ? BigInt(units) : 0n;
}

export function unitsToAmount(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, '0');
  const fracTrim = frac.replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toString()}${fracTrim ? `.${fracTrim}` : ''}`;
}

/**
 * Public readiness view (variable NAMES only, never values) for
 * GET /platform/status, so an operator can confirm the chain settings exist
 * before switching on, without a login.
 */
export function onchainWithdrawReadiness(env: Env = process.env) {
  const c = onchainWithdrawConfig(env);
  const chain = chainConfig(env);
  const has = (k: string) => !!env[k]?.trim();
  const optional = [
    'ONCHAIN_WITHDRAW_HOT_ADDRESS',
    'ONCHAIN_WITHDRAW_HOT_MNEMONIC',
  ].filter((k) => !has(k));
  const rateMissing = (a: 'ALGO' | 'USDC') =>
    a === 'ALGO' ? chain.algoConversion.missing : chain.conversion.missing;
  const rates = Object.fromEntries(
    (['ALGO', 'USDC'] as const).map((a) => [
      a,
      { configured: rateMissing(a).length === 0, missing: rateMissing(a) },
    ]),
  );
  return {
    enabled: c.enabled,
    flag: c.flag,
    network: c.network,
    assets: c.assets.map((a) => a.asset),
    limits: {
      min_farm: c.limits.minFarm,
      max_farm: c.limits.maxFarm,
      user_daily_max_farm: c.limits.userDailyMaxFarm,
      platform_daily_max_farm: c.limits.platformDailyMaxFarm,
    },
    chain_wallets_enabled: chain.wallets.enabled,
    missing: [
      ...chain.wallets.missing,
      ...(has('FARM_RESERVE_MNEMONIC') ? [] : ['FARM_RESERVE_MNEMONIC']),
    ],
    missing_optional: optional,
    hot_wallet: hotWalletReadiness(env),
    rates,
    problems: c.problems,
  };
}

let hotCache: { key: string; address: string | null } | null = null;

/**
 * ALGO/USDC payout wallet. Reports the PUBLIC address and whether the
 * configured mnemonic derives to it (with ONCHAIN_WITHDRAW_HOT_KEY_SCHEME or
 * the default scheme). The mnemonic itself is never returned or logged.
 */
export function hotWalletReadiness(env: Env = process.env) {
  const mnemonic = env.ONCHAIN_WITHDRAW_HOT_MNEMONIC?.trim() ?? '';
  const address = env.ONCHAIN_WITHDRAW_HOT_ADDRESS?.trim() || null;
  const scheme = roleScheme('ONCHAIN_WITHDRAW_HOT', env);
  if (!mnemonic)
    return {
      configured: false,
      address,
      scheme,
      matches: null as boolean | null,
    };
  const key = createHash('sha256')
    .update(`${scheme}:${mnemonic}`)
    .digest('hex');
  if (hotCache?.key !== key) {
    let derived: string | null;
    try {
      const s = signerFromMnemonic(mnemonic, scheme);
      derived = s.address;
      s.wipe();
    } catch {
      derived = null;
    }
    hotCache = { key, address: derived };
  }
  return {
    configured: true,
    address,
    scheme,
    matches: !!address && hotCache.address === address,
  };
}
