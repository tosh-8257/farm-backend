import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isValidAddress } from 'algosdk';
import {
  ALGORAND_WORMHOLE_CHAIN_ID,
  evmToUniversal,
  famBridgeConfig,
  FamBridgeConfig,
  famToBaseUnits,
  wormholeScanUrl,
} from './fam-bridge.config';
import { FamBridgePrepareDto, FamBridgeTrackDto } from './fam-bridge.dto';

type Env = Record<string, string | undefined>;

export interface FamBridgePublicStatus {
  enabled: boolean;
  network: string;
  asaId: string;
  chains: { key: string; label: string; evmChainId: number; token: string }[];
  limits: { minFam: number; maxFamPerTransfer: number };
  /** Variable NAMES that are missing. Empty when ready. Admin only. */
  problems?: string[];
}

/**
 * Plan the user's wallet signs. Non-custodial: FARM never holds the user's FAM
 * while bridging. The app hands this plan to Pera (WalletConnect) which builds
 * and signs the NTT transfer with the Folks Finance Wormhole NTT SDK.
 */
export interface FamBridgePlan {
  direction: 'ALGORAND_TO_BASE' | 'BASE_TO_ALGORAND';
  amountBaseUnits: string;
  sender: string;
  recipient: string;
  /** Wormhole 32-byte universal address of the recipient. */
  recipientUniversal: string;
  sourceWormholeChainId: number;
  destinationWormholeChainId: number;
  algorand: {
    asaId: string;
    nttTokenAppId: string;
    nttManagerAppId: string;
    transceiverAppId: string;
  };
  base: {
    evmChainId: number;
    tokenAddress: string;
    nttManagerAddress: string;
    transceiverAddress: string;
  };
  /** Steps the wallet must do, in order. */
  steps: string[];
}

@Injectable()
export class FamBridgeService {
  private readonly env: Env;

  constructor() {
    this.env = process.env;
  }

  /** For tests. */
  static withEnv(env: Env): FamBridgeService {
    const s = new FamBridgeService();
    (s as unknown as { env: Env }).env = env;
    return s;
  }

  private cfg(): FamBridgeConfig {
    return famBridgeConfig(this.env);
  }

  status(admin = false): FamBridgePublicStatus {
    const c = this.cfg();
    const out: FamBridgePublicStatus = {
      enabled: c.enabled,
      network: c.network,
      asaId: c.asaId.toString(),
      chains: c.enabled
        ? c.peers.map((p) => ({
            key: p.key,
            label: p.label,
            evmChainId: p.evmChainId,
            token: p.tokenAddress,
          }))
        : [],
      limits: c.limits,
    };
    if (admin)
      out.problems = c.flag
        ? c.problems
        : ['FAM_MULTICHAIN_ENABLED is off', ...c.problems];
    return out;
  }

  prepare(dto: FamBridgePrepareDto): FamBridgePlan {
    const c = this.cfg();
    if (!c.enabled)
      throw new ServiceUnavailableException(
        'Sending FAM to other chains is not switched on yet',
      );
    if (dto.from === dto.to)
      throw new BadRequestException('from and to must be different chains');
    if (dto.amount < c.limits.minFam)
      throw new BadRequestException(`Minimum is ${c.limits.minFam} FAM`);
    if (dto.amount > c.limits.maxFamPerTransfer)
      throw new BadRequestException(
        `Maximum per transfer is ${c.limits.maxFamPerTransfer} FAM`,
      );

    const base = c.peers[0];
    const toBase = dto.to === 'BASE';
    if (toBase) {
      if (!isValidAddress(dto.sender))
        throw new BadRequestException('sender must be your Algorand address');
      if (!/^0x[0-9a-fA-F]{40}$/.test(dto.recipient))
        throw new BadRequestException('recipient must be a 0x address on Base');
    } else {
      if (!/^0x[0-9a-fA-F]{40}$/.test(dto.sender))
        throw new BadRequestException('sender must be your 0x address on Base');
      if (!isValidAddress(dto.recipient))
        throw new BadRequestException('recipient must be an Algorand address');
    }

    let amount: bigint;
    try {
      amount = famToBaseUnits(dto.amount);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }

    const a = c.algorand;
    return {
      direction: toBase ? 'ALGORAND_TO_BASE' : 'BASE_TO_ALGORAND',
      amountBaseUnits: amount.toString(),
      sender: dto.sender,
      recipient: dto.recipient,
      recipientUniversal: toBase
        ? evmToUniversal(dto.recipient)
        : dto.recipient,
      sourceWormholeChainId: toBase
        ? ALGORAND_WORMHOLE_CHAIN_ID
        : base.wormholeChainId,
      destinationWormholeChainId: toBase
        ? base.wormholeChainId
        : ALGORAND_WORMHOLE_CHAIN_ID,
      algorand: {
        asaId: c.asaId.toString(),
        nttTokenAppId: String(a.nttTokenAppId),
        nttManagerAppId: String(a.nttManagerAppId),
        transceiverAppId: String(a.transceiverAppId),
      },
      base: {
        evmChainId: base.evmChainId,
        tokenAddress: base.tokenAddress,
        nttManagerAddress: base.nttManagerAddress,
        transceiverAddress: base.transceiverAddress,
      },
      steps: toBase
        ? [
            'Connect Pera (Algorand account)',
            'Sign one group: FAM transfer to the NTT token app + NttManager transfer call + relay fee in ALGO',
            'Wait for Wormhole guardians (usually minutes); FAM arrives on Base automatically',
          ]
        : [
            'Connect Pera (EVM account on Base) — needs a little ETH on Base for gas',
            'Approve FAM for the NttManager',
            'Sign the NttManager transfer (relay fee paid in ETH)',
            'Make sure the Algorand recipient has opted in to FAM',
          ],
    };
  }

  track(dto: FamBridgeTrackDto): {
    wormholeScan: string;
    sourceExplorer: string;
  } {
    const c = this.cfg();
    const sourceExplorer =
      dto.chain === 'ALGORAND'
        ? `https://${c.network === 'mainnet' ? '' : 'testnet.'}allo.info/tx/${dto.txId}`
        : `${c.peers[0].explorerTx}${dto.txId}`;
    return {
      wormholeScan: wormholeScanUrl(dto.txId, c.network),
      sourceExplorer,
    };
  }
}
