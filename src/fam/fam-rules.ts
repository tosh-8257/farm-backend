/** FAM (FARM Coin, MainNet ASA 3808875871) app wallet rules. Pure. */
export const FAM_DECIMALS = 6;

export function famAssetId(env: NodeJS.ProcessEnv): bigint | null {
  const raw = env.FAM_ASA_ID?.trim();
  return raw && /^\d+$/.test(raw) ? BigInt(raw) : null;
}

export function famWalletEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.FAM_WALLET_ENABLED ?? '').toLowerCase() === 'true';
}

export function famDailyOptIns(env: NodeJS.ProcessEnv): number {
  const n = Number(env.FAM_DAILY_OPTINS ?? '');
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 100) : 20;
}

export function formatFam(base: bigint): string {
  const neg = base < 0n;
  const v = neg ? -base : base;
  const w = v / 10n ** 6n;
  const f = (v % 10n ** 6n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${w}${f ? '.' + f : ''}`;
}

export function famTradeEnabled(env: NodeJS.ProcessEnv): boolean {
  return (
    famWalletEnabled(env) &&
    (env.FAM_TRADE_ENABLED ?? '').toLowerCase() === 'true'
  );
}

export function famSendEnabled(env: NodeJS.ProcessEnv): boolean {
  return (
    famWalletEnabled(env) &&
    (env.FAM_SEND_ENABLED ?? '').toLowerCase() === 'true'
  );
}

export interface FamTradeLimits {
  minPerTx: number;
  maxPerTx: number;
  dailyPerUser: number;
}

export function famTradeLimits(env: NodeJS.ProcessEnv): FamTradeLimits {
  const n = (raw: string | undefined, d: number) => {
    const v = Number(raw ?? '');
    return Number.isFinite(v) && v > 0 ? v : d;
  };
  return {
    minPerTx: n(env.FAM_TRADE_MIN, 0.000001),
    maxPerTx: n(env.FAM_TRADE_MAX_PER_TX, 1000),
    dailyPerUser: n(env.FAM_TRADE_DAILY_MAX, 5000),
  };
}

/** Validates an amount (max 6 dp) against the caps. Returns an error or null. */
export function checkFamAmount(
  amount: number,
  usedToday: number,
  l: FamTradeLimits,
): string | null {
  if (!Number.isFinite(amount) || amount <= 0)
    return 'Enter an amount above 0.';
  if (
    Math.round(amount * 1e6) !== amount * 1e6 &&
    Math.abs(Math.round(amount * 1e6) - amount * 1e6) > 1e-6
  )
    return 'FAM has at most 6 decimal places.';
  if (amount < l.minPerTx) return `Minimum is ${l.minPerTx} FAM.`;
  if (amount > l.maxPerTx)
    return `Maximum is ${l.maxPerTx} FAM per transaction.`;
  if (usedToday + amount > l.dailyPerUser)
    return `Daily limit is ${l.dailyPerUser} FAM.`;
  return null;
}
