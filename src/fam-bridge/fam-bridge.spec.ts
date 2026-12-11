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

  it('stays off when flag is on but contracts are missing', () => {
    const c = famBridgeConfig({ FAM_MULTICHAIN_ENABLED: 'true' });
    expect(c.enabled).toBe(false);
    expect(c.problems).toContain('FAM_NTT_ALGORAND_MANAGER_APP_ID is not set');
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
  });

  it('hides problems from normal users', () => {
    expect(FamBridgeService.withEnv({}).status(false).problems).toBeUndefined();
    expect(FamBridgeService.withEnv({}).status(true).problems?.[0]).toBe(
      'FAM_MULTICHAIN_ENABLED is off',
    );
  });
});
