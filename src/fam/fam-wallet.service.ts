import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { AlgorandWalletClient } from '../chain-wallet/algorand-wallet.client';
import { FeeTopupService } from '../chain-wallet/fee-topup.service';
import { walletSigner } from '../chain-wallet/key-vault';
import { OPT_IN_NEED } from '../tokenization/on-invest';
import {
  FAM_DECIMALS,
  famAssetId,
  famDailyOptIns,
  famSendEnabled,
  famTradeEnabled,
  famWalletEnabled,
  formatFam,
} from './fam-rules';

/**
 * FAM in the user's FΛЯM custodial Algorand wallet: balance, receive address
 * and a graceful opt-in. FAM is separate from the FARM stablecoin and from
 * the FARM ledger balance. Buy/sell/send are not part of this service yet.
 */
@Injectable()
export class FamWalletService {
  private readonly log = new Logger(FamWalletService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: AlgorandWalletClient,
    @Optional() private readonly topup?: FeeTopupService,
  ) {}

  async mine(userId: string) {
    const enabled = famWalletEnabled(process.env);
    const assetId = famAssetId(process.env);
    const base = {
      enabled: enabled && !!assetId,
      asset_id: assetId?.toString() ?? null,
      unit: 'FAM',
      name: 'FARM Coin',
      decimals: FAM_DECIMALS,
      price_farm: 1,
      buy_sell_enabled: famTradeEnabled(process.env),
      send_enabled: famSendEnabled(process.env),
    };
    if (!base.enabled || !assetId) return { data: { ...base, wallet: null } };
    const w = await this.prisma.user_chain_wallets.findUnique({
      where: { user_id: userId },
      select: { address: true, status: true },
    });
    if (!w || w.status !== 'ready') return { data: { ...base, wallet: null } };
    const status = await this.chain.optInStatus(w.address, assetId);
    let balance: string | null = null;
    if (status === 'opted_in') {
      try {
        balance = formatFam(await this.chain.assetBalance(w.address, assetId));
      } catch {
        balance = null;
      }
    }
    return {
      data: {
        ...base,
        wallet: {
          address: w.address,
          opted_in:
            status === 'opted_in' ? true : status === 'unknown' ? null : false,
          balance,
        },
      },
    };
  }

  async optIn(userId: string) {
    const assetId = famAssetId(process.env);
    if (!famWalletEnabled(process.env) || !assetId)
      throw new ServiceUnavailableException('FAM is not available yet.');
    const w = await this.prisma.user_chain_wallets.findUnique({
      where: { user_id: userId },
    });
    if (!w || w.status !== 'ready')
      throw new BadRequestException('Your FΛЯM wallet is not ready yet.');
    const status = await this.chain.optInStatus(w.address, assetId);
    if (status === 'opted_in') return { data: { opted_in: true } };
    if (status === 'unknown')
      throw new ServiceUnavailableException('Network busy, try again shortly.');
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const today = await this.prisma.audit_logs.count({
      where: {
        action: { in: ['FAM_OPTIN', 'REFERRAL_FAM_OPTIN'] },
        created_at: { gte: since },
      },
    });
    if (today >= famDailyOptIns(process.env))
      throw new ServiceUnavailableException(
        'FAM setup is busy today. Please try again tomorrow.',
      );
    const t = this.topup
      ? await this.topup.ensure(w.address, 'fam_optin', OPT_IN_NEED)
      : 'disabled';
    if (t !== 'enough' && t !== 'sent')
      throw new ServiceUnavailableException('Could not set up FAM right now.');
    const sk = walletSigner(w);
    try {
      await this.chain.optIn(w.address, sk, assetId);
    } finally {
      sk.wipe();
    }
    await this.prisma.audit_logs.create({
      data: {
        user_id: userId,
        action: 'FAM_OPTIN',
        entity_type: 'user_chain_wallets',
        new_values: { asset_id: assetId.toString() },
      },
    });
    this.log.log('FAM opt-in done for a user wallet');
    return { data: { opted_in: true } };
  }
}
