import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { BusinessAccessService } from '../business-ops/business-access.service';
import { BusinessFinanceService } from '../business-ops/business-finance.service';
import { accrualPnl, entriesFromSales, taxConfig } from './accrual-pnl';
import { BI_NOT_YET_INCLUDED, BI_RANGES, BiTxRow, summarize } from './bi-rules';

const TX_SELECT = {
  amount: true,
  fee: true,
  net_amount: true,
  status: true,
  payment_channel: true,
  metadata: true,
  created_at: true,
} as const;

/**
 * One read-only Business Intelligence engine for both the Merchant Portal
 * (individual sellers, no registered business needed) and Business Accounts.
 * Reads real transaction records only. It never moves money.
 */
@Injectable()
export class BusinessIntelligenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: BusinessAccessService,
    private readonly finance: BusinessFinanceService,
  ) {}

  private range(raw?: string) {
    const range = raw && BI_RANGES[raw] ? raw : '30d';
    if (raw && !BI_RANGES[raw])
      throw new BadRequestException('range must be one of 7d, 30d, 90d, 1y');
    const since = new Date(Date.now() - BI_RANGES[range] * 86400_000);
    const bucket: 'day' | 'month' = range === '1y' ? 'month' : 'day';
    return { range, since, bucket };
  }

  async merchant(userId: string, rawRange?: string) {
    const { range, since, bucket } = this.range(rawRange);
    const wallet = await this.prisma.wallets.findFirst({
      where: { user_id: userId, is_active: true, wallet_type: 'user' },
      select: { id: true },
    });
    if (!wallet) throw new NotFoundException('Wallet not found');
    const rows = (await this.prisma.transactions.findMany({
      where: {
        receiver_wallet_id: wallet.id,
        transaction_type: 'merchant_payment',
        created_at: { gte: since },
      },
      select: TX_SELECT,
      orderBy: { created_at: 'asc' },
      take: 20000,
    })) as BiTxRow[];
    const merchant = await this.prisma.merchants.findFirst({
      where: { user_id: userId },
      select: { id: true },
    });
    const dropship = merchant
      ? await this.prisma.commerce_settlements.aggregate({
          where: {
            created_at: { gte: since },
            order_id: {
              in: (
                await this.prisma.sales_orders.findMany({
                  where: { merchant_id: merchant.id },
                  select: { id: true },
                  take: 5000,
                })
              ).map((o) => o.id),
            },
          },
          _sum: { seller_net: true },
          _count: true,
        })
      : null;
    return {
      data: {
        scope: 'merchant',
        range,
        bucket,
        currency: 'FARM',
        ...summarize(rows, bucket),
        dropshipping_recorded: dropship
          ? {
              settlements: dropship._count,
              seller_net: Number(dropship._sum.seller_net ?? 0),
              note: 'Recorded split only. Not counted as income until it is paid to you.',
            }
          : null,
        pnl: accrualPnl(
          entriesFromSales(rows),
          since,
          new Date(),
          taxConfig(process.env),
        ),
        basis:
          'Completed FARM sales only. Pending and failed payments are not counted.',
        not_yet_included: BI_NOT_YET_INCLUDED,
      },
    };
  }

  async business(userId: string, rawRange?: string) {
    const { range, since, bucket } = this.range(rawRange);
    const a = await this.access.resolve(userId, 'analytics:read');
    const bid = a.business.id;
    const w = await this.finance.walletFor(a.business.owner_user_id);
    const rows = (await this.prisma.transactions.findMany({
      where: {
        transaction_type: 'merchant_payment',
        created_at: { gte: since },
        OR: [
          { metadata: { path: ['business_id'], equals: bid } },
          ...(w.wallet_type === 'merchant'
            ? [{ receiver_wallet_id: w.id }]
            : []),
        ],
      },
      select: TX_SELECT,
      orderBy: { created_at: 'asc' },
      take: 20000,
    })) as BiTxRow[];
    const refunds = await this.prisma.payment_refunds.aggregate({
      where: {
        business_id: bid,
        live_mode: true,
        status: 'succeeded',
        created_at: { gte: since },
      },
      _sum: { amount: true },
      _count: true,
    });
    const refundRows = await this.prisma.payment_refunds.findMany({
      where: {
        business_id: bid,
        live_mode: true,
        status: 'succeeded',
        created_at: { gte: since },
      },
      select: { amount: true, created_at: true },
      take: 5000,
    });
    const s = summarize(rows, bucket);
    const refunded = Number(refunds._sum.amount ?? 0);
    return {
      data: {
        scope: 'business',
        business_id: bid,
        range,
        bucket,
        currency: 'FARM',
        ...s,
        refunds: { count: refunds._count, amount: refunded },
        net_after_refunds: Math.round((s.income.net - refunded) * 100) / 100,
        pnl: accrualPnl(
          entriesFromSales(rows, refundRows),
          since,
          new Date(),
          taxConfig(process.env),
        ),
        basis:
          'Completed FARM sales only. Pending and failed payments are not counted.',
        not_yet_included: BI_NOT_YET_INCLUDED,
      },
    };
  }
}
