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
