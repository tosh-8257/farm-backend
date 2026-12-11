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
  FamPeerChain,
  famToBaseUnits,
  wormholeScanUrl,
} from './fam-bridge.config';
import { FamBridgePrepareDto, FamBridgeTrackDto } from './fam-bridge.dto';

type Env = Record<string, string | undefined>;

export interface FamBridgePublicStatus {
  enabled: boolean;
  network: string;
  asaId: string;
  chains: {
    key: string;
    label: string;
    evmChainId: number;
    wormholeChainId: number;
    gasToken: string;
    token: string;
    nttManager: string;
    transceiver: string;
    explorer: string;
  }[];
  limits: { minFam: number; maxFamPerTransfer: number };
  inApp: {
    custodialSend: boolean;
    autoRedeemToAlgorand: boolean;
    autoRedeemToEvm: boolean;
    userDailyMaxFam: number;
  };
  /** Variable NAMES that are missing. Empty when ready. Admin only. */
  problems?: string[];
}

/**
 * Plan the user's wallet signs. Non-custodial: FARM never holds the user's FAM
 * while bridging. The app hands this plan to Pera (WalletConnect) which builds
 * and signs the NTT transfer with the Folks Finance Wormhole NTT SDK.
 */
export interface FamPlanChain {
  key: string;
  label: string;
  evmChainId: number;
  wormholeChainId: number;
  gasToken: string;
  tokenAddress: string;
  nttManagerAddress: string;
  transceiverAddress: string;
}

export interface FamBridgePlan {
  /** e.g. ALGORAND_TO_BASE, ARBITRUM_TO_ALGORAND, BASE_TO_POLYGON. */
  direction: string;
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
  /** Source-side EVM chain (null when the source is Algorand). */
  source: FamPlanChain | null;
  /** Destination-side EVM chain (null when the destination is Algorand). */
  destination: FamPlanChain | null;
  /** The EVM chain involved when exactly one side is EVM (kept for older apps). */
  base: FamPlanChain | null;
  /** Steps the wallet must do, in order. */
  steps: string[];
}

import { evmRelayerConfigured } from './evm-ntt';
import { famBridgeDailyMax } from './fam-bridge.config';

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
            wormholeChainId: p.wormholeChainId,
            gasToken: p.gasToken,
            token: p.tokenAddress,
            nttManager: p.nttManagerAddress,
            transceiver: p.transceiverAddress,
            explorer: `${p.explorerAddress}${p.tokenAddress}`,
          }))
        : [],
      limits: c.limits,
      inApp: {
        custodialSend: c.enabled,
        autoRedeemToAlgorand: c.enabled,
        autoRedeemToEvm: c.enabled && evmRelayerConfigured(this.env),
        userDailyMaxFam: famBridgeDailyMax(this.env),
      },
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

    const peer = (k: string) => c.peers.find((p) => p.key === k) ?? null;
    const src = dto.from === 'ALGORAND' ? null : peer(dto.from);
    const dst = dto.to === 'ALGORAND' ? null : peer(dto.to);
    if ((dto.from !== 'ALGORAND' && !src) || (dto.to !== 'ALGORAND' && !dst))
      throw new BadRequestException('That chain is not available');
    const isEvm = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
    const srcName = src ? src.label : 'Algorand';
    const dstName = dst ? dst.label : 'Algorand';
    if (src ? !isEvm(dto.sender) : !isValidAddress(dto.sender))
      throw new BadRequestException(
        src
          ? `sender must be your 0x address on ${srcName}`
          : 'sender must be your Algorand address',
      );
    if (dst ? !isEvm(dto.recipient) : !isValidAddress(dto.recipient))
      throw new BadRequestException(
        dst
          ? `recipient must be a 0x address on ${dstName}`
          : 'recipient must be an Algorand address',
      );

    let amount: bigint;
    try {
      amount = famToBaseUnits(dto.amount);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }

    const a = c.algorand;
    const toPlan = (p: FamPeerChain | null): FamPlanChain | null =>
      p && {
        key: p.key,
        label: p.label,
        evmChainId: p.evmChainId,
        wormholeChainId: p.wormholeChainId,
        gasToken: p.gasToken,
        tokenAddress: p.tokenAddress,
        nttManagerAddress: p.nttManagerAddress,
        transceiverAddress: p.transceiverAddress,
      };
    const steps: string[] = [];
    if (!src) {
      steps.push(
        'Connect Pera (Algorand account)',
        'Sign one group: FAM transfer to the NTT token app + NttManager transfer call (a tiny ALGO fee)',
      );
    } else {
      steps.push(
        `Connect Pera (your 0x account on ${srcName}) — needs a little ${src.gasToken} for gas`,
        'Approve FAM for the NttManager',
        'Sign the NttManager transfer',
      );
    }
    steps.push(
      'Wait for the Wormhole guardians (Base-family chains can take ~15-20 minutes to finalize)',
      dst
        ? `Complete the transfer on ${dstName} (redeem the Wormhole message) — needs a little ${dst.gasToken} for gas`
        : 'Complete the transfer on Algorand (redeem the Wormhole message); your Algorand address must have opted in to FAM',
    );
    const evmSide = toPlan(src ?? dst);
    return {
      direction: `${dto.from}_TO_${dto.to}`,
      amountBaseUnits: amount.toString(),
      sender: dto.sender,
      recipient: dto.recipient,
      recipientUniversal: dst ? evmToUniversal(dto.recipient) : dto.recipient,
      sourceWormholeChainId: src
        ? src.wormholeChainId
        : ALGORAND_WORMHOLE_CHAIN_ID,
      destinationWormholeChainId: dst
        ? dst.wormholeChainId
        : ALGORAND_WORMHOLE_CHAIN_ID,
      algorand: {
        asaId: c.asaId.toString(),
        nttTokenAppId: String(a.nttTokenAppId),
        nttManagerAppId: String(a.nttManagerAppId),
        transceiverAppId: String(a.transceiverAppId),
      },
      source: toPlan(src),
      destination: toPlan(dst),
      base: evmSide,
      steps,
    };
  }

  track(dto: FamBridgeTrackDto): {
    wormholeScan: string;
    sourceExplorer: string;
  } {
    const c = this.cfg();
    const peer = c.peers.find((p) => p.key === dto.chain);
    if (dto.chain !== 'ALGORAND' && !peer)
      throw new BadRequestException('That chain is not available');
    const sourceExplorer = peer
      ? `${peer.explorerTx}${dto.txId}`
      : `https://${c.network === 'mainnet' ? '' : 'testnet.'}allo.info/tx/${dto.txId}`;
    return {
      wormholeScan: wormholeScanUrl(dto.txId, c.network),
      sourceExplorer,
    };
  }
}
