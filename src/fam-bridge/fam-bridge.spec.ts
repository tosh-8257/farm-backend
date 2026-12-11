import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  evmToUniversal,
  famBridgeConfig,
  famToBaseUnits,
} from './fam-bridge.config';
import { FamBridgeService } from './fam-bridge.service';
import { FamBridgePrepareDto } from './fam-bridge.dto';

const READY = {
  FAM_MULTICHAIN_ENABLED: 'true',
  FAM_NTT_NETWORK: 'testnet',
  FAM_ASA_ID: '123456',
  FAM_NTT_ALGORAND_TOKEN_APP_ID: '1001',
  FAM_NTT_ALGORAND_MANAGER_APP_ID: '1002',
  FAM_NTT_ALGORAND_TRANSCEIVER_APP_ID: '1003',
  FAM_NTT_BASE_TOKEN_ADDRESS: '0x' + '1'.repeat(40),
  FAM_NTT_BASE_MANAGER_ADDRESS: '0x' + '2'.repeat(40),
  FAM_NTT_BASE_TRANSCEIVER_ADDRESS: '0x' + '3'.repeat(40),
};
/** Mainnet needs only the switch: the verified deployment is built in. */
const LIVE = { FAM_MULTICHAIN_ENABLED: 'true' };
const DUPLICATE_POLYGON_TOKEN = '0xD52119bFb48fEF1577bc0a42c96dF5A61928b270';
const ALGO_ADDR = 'EB7PR6P7E6AQOLOXX2YHEBS6ARR2G66LCBTF4O2DJWINQRAGQ2T3F3PBLQ';
const EVM_ADDR = '0x4a5a24ea2A67b7Adc1AF709474C5833C2Bd17895';

function dto(p: Partial<FamBridgePrepareDto>): FamBridgePrepareDto {
  return Object.assign(new FamBridgePrepareDto(), {
    from: 'ALGORAND',
    to: 'BASE',
    amount: 5,
    sender: ALGO_ADDR,
    recipient: EVM_ADDR,
    ...p,
  });
}

describe('FAM multichain config', () => {
  it('is off by default', () => {
    const c = famBridgeConfig({});
    expect(c.enabled).toBe(false);
    expect(c.flag).toBe(false);
    expect(c.asaId).toBe(3808875871n);
  });

  it('stays off on testnet when contracts are missing', () => {
    const c = famBridgeConfig({
      FAM_MULTICHAIN_ENABLED: 'true',
      FAM_NTT_NETWORK: 'testnet',
    });
    expect(c.enabled).toBe(false);
    expect(c.problems).toContain('FAM_NTT_ALGORAND_MANAGER_APP_ID is not set');
  });

  it('mainnet has the 6 live EVM chains built in, with verified addresses', () => {
    const c = famBridgeConfig(LIVE);
    expect(c.problems).toEqual([]);
    expect(c.enabled).toBe(true);
    expect(c.algorand.nttManagerAppId).toBe(3808912488n);
    expect(
      c.peers.map((p) => [p.key, p.wormholeChainId, p.evmChainId]),
    ).toEqual([
      ['BASE', 30, 8453],
      ['ARBITRUM', 23, 42161],
      ['OPTIMISM', 24, 10],
      ['BSC', 4, 56],
      ['POLYGON', 5, 137],
      ['AVALANCHE', 6, 43114],
    ]);
    // same FAM token address on every chain
    expect(new Set(c.peers.map((p) => p.tokenAddress))).toEqual(
      new Set(['0xe32c2ed54E398E77Daf673A120C55c8b95b1fbde']),
    );
    const pol = c.peers.find((p) => p.key === 'POLYGON')!;
    expect(pol.nttManagerAddress).toBe(
      '0x993416dd909a27c7eC93BB9a331ad853863A27F1',
    );
    expect(pol.transceiverAddress).toBe(
      '0xc483eBc5E885A17a01DbFC3357425f0358f8A937',
    );
    // the accidental duplicate Polygon token must never be listed
    const all = JSON.stringify(c.peers).toLowerCase();
    expect(all).not.toContain(DUPLICATE_POLYGON_TOKEN.toLowerCase());
  });

  it('an env override must be a valid address', () => {
    const c = famBridgeConfig({
      ...LIVE,
      FAM_NTT_ARBITRUM_MANAGER_ADDRESS: 'nope',
    });
    expect(c.enabled).toBe(false);
    expect(c.problems).toContain(
      'FAM_NTT_ARBITRUM_MANAGER_ADDRESS is not a 0x address',
    );
  });

  it('refuses a different ASA on mainnet (protects the FARM stablecoin)', () => {
    const c = famBridgeConfig({
      ...READY,
      FAM_NTT_NETWORK: 'mainnet',
      FAM_ASA_ID: '3759208862',
    });
    expect(c.enabled).toBe(false);
    expect(c.problems).toContain('FAM_ASA_ID must be 3808875871 on mainnet');
  });

  it('is on when everything is set', () => {
    const c = famBridgeConfig(READY);
    expect(c.problems).toEqual([]);
    expect(c.enabled).toBe(true);
    expect(c.peers[0].wormholeChainId).toBe(10004);
  });

  it('converts amounts and addresses', () => {
    expect(famToBaseUnits(1.5)).toBe(1_500_000n);
    expect(() => famToBaseUnits(0.0000001)).toThrow();
    expect(evmToUniversal(EVM_ADDR)).toBe(
      '0x0000000000000000000000004a5a24ea2a67b7adc1af709474c5833c2bd17895',
    );
  });
});

describe('FamBridgeService', () => {
  it('refuses to prepare when switched off', () => {
    expect(() => FamBridgeService.withEnv({}).prepare(dto({}))).toThrow(
      ServiceUnavailableException,
    );
  });

  it('prepares an Algorand -> Base plan', () => {
    const plan = FamBridgeService.withEnv(READY).prepare(dto({}));
    expect(plan.direction).toBe('ALGORAND_TO_BASE');
    expect(plan.amountBaseUnits).toBe('5000000');
    expect(plan.sourceWormholeChainId).toBe(8);
    expect(plan.destinationWormholeChainId).toBe(10004);
  });

  it('prepares Algorand -> each live chain with the right ids', () => {
    const s = FamBridgeService.withEnv(LIVE);
    const want: Record<string, number> = {
      BASE: 30,
      ARBITRUM: 23,
      OPTIMISM: 24,
      BSC: 4,
      POLYGON: 5,
      AVALANCHE: 6,
    };
    for (const [to, wh] of Object.entries(want)) {
      const plan = s.prepare(dto({ to: to as 'BASE' }));
      expect(plan.direction).toBe(`ALGORAND_TO_${to}`);
      expect(plan.destinationWormholeChainId).toBe(wh);
      expect(plan.destination?.key).toBe(to);
      expect(plan.source).toBeNull();
    }
    const status = s.status(false);
    expect(status.chains).toHaveLength(6);
    expect(status.chains.find((c) => c.key === 'BSC')?.gasToken).toBe('BNB');
  });

  it('prepares EVM -> Algorand and EVM -> EVM', () => {
    const s = FamBridgeService.withEnv(LIVE);
    const back = s.prepare(
      dto({
        from: 'POLYGON',
        to: 'ALGORAND',
        sender: EVM_ADDR,
        recipient: ALGO_ADDR,
      }),
    );
    expect(back.sourceWormholeChainId).toBe(5);
    expect(back.destinationWormholeChainId).toBe(8);
    expect(back.source?.nttManagerAddress).toBe(
      '0x993416dd909a27c7eC93BB9a331ad853863A27F1',
    );
    const evm = s.prepare(
      dto({
        from: 'ARBITRUM',
        to: 'OPTIMISM',
        sender: EVM_ADDR,
        recipient: EVM_ADDR,
      }),
    );
    expect(evm.direction).toBe('ARBITRUM_TO_OPTIMISM');
    expect(evm.sourceWormholeChainId).toBe(23);
    expect(evm.destinationWormholeChainId).toBe(24);
  });

  it('rejects the same chain on both sides', () => {
    expect(() =>
      FamBridgeService.withEnv(LIVE).prepare(dto({ from: 'BASE', to: 'BASE' })),
    ).toThrow(BadRequestException);
  });

  it('prepares a Base -> Algorand plan', () => {
    const plan = FamBridgeService.withEnv(READY).prepare(
      dto({
        from: 'BASE',
        to: 'ALGORAND',
        sender: EVM_ADDR,
        recipient: ALGO_ADDR,
      }),
    );
    expect(plan.direction).toBe('BASE_TO_ALGORAND');
  });

  it('enforces limits and address formats', () => {
    const s = FamBridgeService.withEnv({
      ...READY,
      FAM_BRIDGE_MAX_PER_TRANSFER: '10',
    });
    expect(() => s.prepare(dto({ amount: 11 }))).toThrow(BadRequestException);
    expect(() => s.prepare(dto({ amount: 0.5 }))).toThrow(BadRequestException);
    expect(() => s.prepare(dto({ recipient: ALGO_ADDR }))).toThrow(
      BadRequestException,
    );
    expect(() => s.prepare(dto({ to: 'ALGORAND' }))).toThrow(
      BadRequestException,
    );
    expect(() => s.prepare(dto({ to: 'NOPE' as 'BASE' }))).toThrow(
      BadRequestException,
    );
  });

  it('tracks on the right explorer per chain', () => {
    const s = FamBridgeService.withEnv(LIVE);
    const tx = '0x' + 'a'.repeat(64);
    expect(s.track({ chain: 'BSC', txId: tx }).sourceExplorer).toBe(
      `https://bscscan.com/tx/${tx}`,
    );
    expect(
      s.track({ chain: 'ALGORAND', txId: 'A'.repeat(52) }).sourceExplorer,
    ).toContain('allo.info/tx/');
  });

  it('hides problems from normal users', () => {
    expect(FamBridgeService.withEnv({}).status(false).problems).toBeUndefined();
    expect(FamBridgeService.withEnv({}).status(true).problems?.[0]).toBe(
      'FAM_MULTICHAIN_ENABLED is off',
    );
  });
});
