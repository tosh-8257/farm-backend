/**
 * EVM side of FAM NTT: read a source transfer receipt, check whether a message
 * was executed, build calldata for users' own wallets, and (optionally) relay
 * receiveMessage(vaa) with FAM_BRIDGE_EVM_RELAYER_PRIVATE_KEY. The key is read
 * only here and never logged or returned.
 */
import {
  AbiCoder,
  Contract,
  ContractTransactionResponse,
  Interface,
  JsonRpcProvider,
  Wallet,
} from 'ethers';
import { FamPeerChain, FamPeerKey } from './fam-bridge.config';
import {
  LOG_MESSAGE_PUBLISHED,
  fromHex,
  parseTransceiverMessage,
  NttTransfer,
} from './wormhole';

const DEFAULT_RPC: Record<FamPeerKey, string> = {
  BASE: 'https://mainnet.base.org',
  ARBITRUM: 'https://arb1.arbitrum.io/rpc',
  OPTIMISM: 'https://mainnet.optimism.io',
  BSC: 'https://bsc-dataseed.bnbchain.org',
  POLYGON: 'https://polygon.drpc.org',
  AVALANCHE: 'https://api.avax.network/ext/bc/C/rpc',
};

export const MANAGER_ABI = [
  'function transfer(uint256 amount, uint16 recipientChain, bytes32 recipient) payable returns (uint64)',
  'function quoteDeliveryPrice(uint16 recipientChain, bytes transceiverInstructions) view returns (uint256[], uint256)',
  'function isMessageExecuted(bytes32 digest) view returns (bool)',
];
export const TOKEN_ABI = [
  'function approve(address spender, uint256 amount) returns (bool)',
];
export const TRANSCEIVER_ABI = [
  'function receiveMessage(bytes encodedMessage)',
];

export const rpcUrl = (key: FamPeerKey, env = process.env) =>
  env[`FAM_NTT_${key}_RPC_URL`]?.trim() || DEFAULT_RPC[key];

export const evmRelayerConfigured = (env = process.env) =>
  /^(0x)?[0-9a-fA-F]{64}$/.test(
    env.FAM_BRIDGE_EVM_RELAYER_PRIVATE_KEY?.trim() ?? '',
  );

export class EvmNtt {
  constructor(private readonly env = process.env) {}

  provider(p: FamPeerChain) {
    return new JsonRpcProvider(rpcUrl(p.key, this.env), p.evmChainId, {
      staticNetwork: true,
    });
  }

  /** Finds the Wormhole message our transceiver published in a source tx. */
  async readSourceTransfer(
    p: FamPeerChain,
    txHash: string,
  ): Promise<{
    sequence: bigint;
    from: string;
    transfer: NttTransfer;
  } | null> {
    const prov = this.provider(p);
    const r = await prov.getTransactionReceipt(txHash);
    if (!r) return null;
    if (r.status !== 1) throw new Error('source transaction failed');
    const emitterTopic =
      '0x' + p.transceiverAddress.slice(2).toLowerCase().padStart(64, '0');
    const log = r.logs.find(
      (l) =>
        l.topics[0]?.toLowerCase() === LOG_MESSAGE_PUBLISHED &&
        l.topics[1]?.toLowerCase() === emitterTopic,
    );
    if (!log) throw new Error('no FAM bridge message in that transaction');
    const d = AbiCoder.defaultAbiCoder().decode(
      ['uint64', 'uint32', 'bytes', 'uint8'],
      log.data,
    );
    const seq = d[0] as bigint;
    const payload = d[2] as string;
    return {
      sequence: seq,
      from: r.from,
      transfer: parseTransceiverMessage(fromHex(payload)),
    };
  }

  async isExecuted(p: FamPeerChain, digest: string): Promise<boolean> {
    const m = new Contract(p.nttManagerAddress, MANAGER_ABI, this.provider(p));
    return (await m.isMessageExecuted(digest)) as boolean;
  }

  /** Calldata + value for the user's own wallet (approve, then transfer). */
  async walletCalls(
    p: FamPeerChain,
    amount: bigint,
    toChain: number,
    recipient32: string,
  ) {
    const mi = new Interface(MANAGER_ABI);
    const ti = new Interface(TOKEN_ABI);
    let value: bigint;
    try {
      const m = new Contract(
        p.nttManagerAddress,
        MANAGER_ABI,
        this.provider(p),
      );
      const q = (await m.quoteDeliveryPrice(toChain, '0x00')) as [
        bigint[],
        bigint,
      ];
      value = BigInt(q[1]);
    } catch {
      value = 0n;
    }
    return {
      chain_id: p.evmChainId,
      chain_id_hex: '0x' + p.evmChainId.toString(16),
      approve: {
        to: p.tokenAddress,
        data: ti.encodeFunctionData('approve', [p.nttManagerAddress, amount]),
        value: '0x0',
      },
      transfer: {
        to: p.nttManagerAddress,
        data: mi.encodeFunctionData('transfer', [amount, toChain, recipient32]),
        value: '0x' + value.toString(16),
      },
    };
  }

  /** Calldata to claim (redeem) a VAA from any wallet: receiveMessage(vaa). */
  claimCall(p: FamPeerChain, vaa: Uint8Array) {
    return {
      chain_id: p.evmChainId,
      chain_id_hex: '0x' + p.evmChainId.toString(16),
      to: p.transceiverAddress,
      data: new Interface(TRANSCEIVER_ABI).encodeFunctionData(
        'receiveMessage',
        [vaa],
      ),
      value: '0x0',
    };
  }

  /** Relays receiveMessage(vaa) with the relayer key. Returns the tx hash. */
  async relay(p: FamPeerChain, vaa: Uint8Array): Promise<string> {
    if (!evmRelayerConfigured(this.env))
      throw new Error('EVM relayer key not configured');
    const raw = this.env.FAM_BRIDGE_EVM_RELAYER_PRIVATE_KEY!.trim();
    const w = new Wallet(
      raw.startsWith('0x') ? raw : `0x${raw}`,
      this.provider(p),
    );
    const t = new Contract(p.transceiverAddress, TRANSCEIVER_ABI, w);
    const fn = t.getFunction('receiveMessage');
    const tx = (await fn(vaa)) as ContractTransactionResponse;
    const r = await tx.wait(1, 120_000);
    if (!r || r.status !== 1) throw new Error('relay transaction failed');
    return tx.hash;
  }
}
