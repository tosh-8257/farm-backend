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

/**
 * Rails whose credit path actually deducts the fee. Only rails listed in
 * DEPOSIT_FEE_METHODS (default: crypto = NOWPayments deposits, the only wired
 * rail; direct receipts on a user's Algorand address are never charged) charge or quote
 * a fee, so the quote never shows a fee the credit would not take.
 */
export const WIRED_DEPOSIT_FEE_METHODS: readonly DepositMethod[] = [
  'crypto',
  'card',
  'mobile_money',
];

export function depositFeeEnabledFor(
  method: DepositMethod,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!depositFeePassthroughEnabled(env)) return false;
  const raw = env.DEPOSIT_FEE_METHODS?.trim();
  const listed = raw
    ? raw.split(',').map((m) => m.trim().toLowerCase())
    : [...WIRED_DEPOSIT_FEE_METHODS];
  return listed.includes(method) && WIRED_DEPOSIT_FEE_METHODS.includes(method);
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

/**
 * Metadata stored on a fee-bearing deposit transaction. `credit_amount` is
 * what every credit path credits (see resolveDepositCreditAmount); the
 * provider still charges the gross, so amount_fiat stays the gross for
 * provider amount checks. `deposit_fee_collect` lets the collector move the
 * fee to the fee wallet once the deposit completes.
 */
export function depositFeeMetadata(
  split: { fee: number; net: number },
  grossFarm: number,
): Record<string, number | boolean> {
  if (!(split.fee > 0)) return {};
  return {
    credit_amount: split.net,
    deposit_fee: split.fee,
    amount_farm_gross: grossFarm,
    deposit_fee_collect: true,
  };
}
