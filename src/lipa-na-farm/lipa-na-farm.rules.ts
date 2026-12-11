import { BadRequestException } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';

export type LipaKind = 'till' | 'paybill' | 'mobile';
export const LIPA_KINDS: readonly LipaKind[] = ['till', 'paybill', 'mobile'];

/** Prefix that routes Paystack transfer webhooks to Lipa na FARM. */
export const LIPA_REFERENCE_PREFIX = 'lnf_';

/** Statuses that still hold funds in wallets.locked_balance. */
export const LIPA_OPEN_STATUSES = ['held', 'processing', 'unknown'] as const;

type Env = Record<string, string | undefined>;

function envInt(env: Env, name: string, fallback: number) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** LIPA_NA_FARM_ENABLED must be the string "true". Default off. */
export function lipaEnabled(env: Env = process.env) {
  return env.LIPA_NA_FARM_ENABLED === 'true';
}

/** Fee in basis points. Default 150 (1.5%, same as withdrawals). Max 10000. */
export function lipaFeeBps(env: Env = process.env) {
  const bps = envInt(env, 'LIPA_NA_FARM_FEE_BPS', 150);
  return bps <= 10_000 ? bps : 150;
}

/** Per-user limits in KES (1 FARM = 1 KES). 0 disables a limit. */
export function lipaLimits(env: Env = process.env) {
  return {
    minAmount: envInt(env, 'LIPA_NA_FARM_MIN_AMOUNT', 10),
    maxAmount: envInt(env, 'LIPA_NA_FARM_MAX_AMOUNT', 250_000),
    dailyMaxAmount: envInt(env, 'LIPA_NA_FARM_DAILY_MAX_AMOUNT', 500_000),
    dailyMaxCount: envInt(env, 'LIPA_NA_FARM_DAILY_MAX_COUNT', 30),
  };
}

export function round2(n: number) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** amount, fee and total in KES. The FARM debit equals total (1 FARM = 1 KES). */
export function lipaQuote(amount: number, bps = lipaFeeBps()) {
  const fee = round2((amount * bps) / 10_000);
  return { amount, fee, total: round2(amount + fee), fee_bps: bps };
}

export interface LipaTarget {
  kind: LipaKind;
  destination: string;
  accountReference: string | null;
}

/** Normalises a Kenyan mobile number to 07XXXXXXXX / 01XXXXXXXX. */
export function normalizeKenyanMobile(raw: string): string | null {
  const digits = String(raw ?? '').replace(/[\s-]/g, '');
  const m = /^(?:\+?254|0)?([17]\d{8})$/.exec(digits);
  return m ? `0${m[1]}` : null;
}

export function validateTarget(input: {
  kind?: string;
  destination?: string;
  accountReference?: string | null;
}): LipaTarget {
  const kind = String(input.kind ?? '').toLowerCase() as LipaKind;
  if (!LIPA_KINDS.includes(kind)) {
    throw new BadRequestException('Choose Till, Paybill or Mobile');
  }
  const raw = String(input.destination ?? '').trim();
  if (kind === 'mobile') {
    const phone = normalizeKenyanMobile(raw);
    if (!phone) {
      throw new BadRequestException('Enter a valid Kenyan mobile number');
    }
    return { kind, destination: phone, accountReference: null };
  }
  if (!/^\d{5,8}$/.test(raw)) {
    throw new BadRequestException(
      kind === 'till'
        ? 'Enter a valid till number'
        : 'Enter a valid paybill number',
    );
  }
  if (kind === 'till') {
    return { kind, destination: raw, accountReference: null };
  }
  const account = String(input.accountReference ?? '').trim();
  if (!/^[A-Za-z0-9 ._\-/#]{1,50}$/.test(account)) {
    throw new BadRequestException('Enter the paybill account number');
  }
  return { kind, destination: raw, accountReference: account };
}

export function validateAmount(amount: unknown, env: Env = process.env) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new BadRequestException('Enter a whole amount in KES');
  }
  const { minAmount, maxAmount } = lipaLimits(env);
  if (minAmount > 0 && n < minAmount) {
    throw new BadRequestException(`Minimum payment is KES ${minAmount}`);
  }
  if (maxAmount > 0 && n > maxAmount) {
    throw new BadRequestException(
      `Maximum payment is KES ${maxAmount.toLocaleString('en-US')}`,
    );
  }
  return n;
}

/** Paystack recipient type and bank code for each kind (Kenya docs). */
export function paystackRecipientFor(kind: LipaKind) {
  switch (kind) {
    case 'till':
      return { type: 'mobile_money_business', bank_code: 'MPTILL' };
    case 'paybill':
      return { type: 'mobile_money_business', bank_code: 'MPPAYBILL' };
    default:
      return { type: 'mobile_money', bank_code: 'MPESA' };
  }
}

/** Paystack transfer reference: lowercase, 16-50 chars, [a-z0-9_-]. */
export function newLipaReference() {
  return `${LIPA_REFERENCE_PREFIX}${randomUUID().replace(/-/g, '')}`;
}

export function isLipaReference(reference: unknown) {
  return (
    typeof reference === 'string' && reference.startsWith(LIPA_REFERENCE_PREFIX)
  );
}

export function lipaRequestHash(target: LipaTarget, amount: number) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        target.kind,
        target.destination,
        target.accountReference ?? '',
        amount,
      ]),
    )
    .digest('hex');
}

export function describeTarget(t: {
  kind: string;
  destination: string;
  account_reference?: string | null;
}) {
  if (t.kind === 'till') return `Till ${t.destination}`;
  if (t.kind === 'paybill')
    return `Paybill ${t.destination} acc ${t.account_reference ?? ''}`.trim();
  return `M-Pesa ${t.destination}`;
}

/**
 * Name Paystack itself resolved for a transfer recipient
 * (recipient.details.account_name). Our own label in recipient.name is
 * never treated as verified. Returns null when absent.
 */
export function providerRecipientName(recipient: unknown): string | null {
  if (!recipient || typeof recipient !== 'object') return null;
  const details = (recipient as { details?: unknown }).details;
  if (!details || typeof details !== 'object') return null;
  const name = (details as { account_name?: unknown }).account_name;
  if (typeof name !== 'string') return null;
  const trimmed = name.trim().slice(0, 120);
  return trimmed.length > 0 ? trimmed : null;
}

type NamedTarget = {
  kind: string;
  destination: string;
  account_reference?: string | null;
  recipient_name?: string | null;
  name_verified?: boolean | null;
};

/** "Jane Shop (Till 123)" when verified; "Jane (saved name, Till 123)" when not; number only when no name. */
export function payeeLabelFor(p: NamedTarget): string {
  const target = describeTarget(p);
  if (!p.recipient_name) return target;
  return p.name_verified
    ? `${p.recipient_name} (${target})`
    : `${p.recipient_name} (saved name, ${target})`;
}

export function lipaHistoryDescription(p: NamedTarget): string {
  return `Lipa na FARM — ${payeeLabelFor(p)}`.slice(0, 255);
}
