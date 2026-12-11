import { FeeKey } from './fee-defaults';

/** Deposit rails that pass the provider fee to the user. */
export type DepositMethod = 'mobile_money' | 'card' | 'crypto';

export const DEPOSIT_FEE_KEY: Record<DepositMethod, FeeKey> = {
  mobile_money: 'deposit_mobile_money',
  card: 'deposit_card',
  crypto: 'deposit_crypto',
};

export function depositFeePassthroughEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.DEPOSIT_FEE_PASSTHROUGH_ENABLED ?? '').toLowerCase() === 'true';
}

export interface DepositFeeQuote {
  method: DepositMethod;
  gross: number;
  fee: number;
  net: number;
  percent: number;
  enabled: boolean;
}

/**
 * Pure quote: the user sends `gross`, FΛЯM keeps `fee` as platform revenue and
 * credits `net`. With the flag off the fee is 0 and net = gross (today's
 * behaviour). `computeFee` comes from the admin-editable schedule.
 */
export function quoteDeposit(
  method: DepositMethod,
  gross: number,
  enabled: boolean,
  feeOf: (amount: number) => number,
  percent: number,
): DepositFeeQuote {
  const g = Number.isFinite(gross) && gross > 0 ? gross : 0;
  const fee = enabled ? Math.min(g, feeOf(g)) : 0;
  const net = Math.round((g - fee) * 1e8) / 1e8;
  return {
    method,
    gross: g,
    fee,
    net,
    percent: enabled ? percent : 0,
    enabled,
  };
}

export function isDepositMethod(v: string): v is DepositMethod {
  return v === 'mobile_money' || v === 'card' || v === 'crypto';
}
