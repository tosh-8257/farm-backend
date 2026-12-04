import { randomBytes } from 'crypto';
import {
  onchainWithdrawConfig,
  onchainWithdrawReadiness,
} from './onchain-withdraw.config';
import { platformStatus } from '../../platform/platform-status';

const RESERVE = 'A'.repeat(52) + 'Y5HFKQ';
const SECRET = 'word '.repeat(25).trim();
const full = (): Record<string, string> => ({
  ONCHAIN_WITHDRAWALS_ENABLED: 'true',
  ONCHAIN_WITHDRAW_ASSETS: 'FARM',
  ONCHAIN_WITHDRAW_MAX_FARM: '200',
  ONCHAIN_WITHDRAW_USER_DAILY_MAX_FARM: '500',
  ONCHAIN_WITHDRAW_PLATFORM_DAILY_MAX_FARM: '1000',
  CHAIN_WALLETS_ENABLED: 'true',
  ALGORAND_NETWORK: 'mainnet',
  ALGORAND_ALLOW_MAINNET: 'true',
  ALGORAND_NODE_URL: 'https://node.example',
  ALGORAND_INDEXER_URL: 'https://indexer.example',
  ALGORAND_FUNDER_MNEMONIC: SECRET,
  WALLET_KEY_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  USDC_ASA_ID: '31566704',
  FARM_ASA_ID: '3759208862',
  FARM_RESERVE_ADDRESS: RESERVE,
  FARM_RESERVE_MNEMONIC: SECRET,
});

describe('on-chain withdrawal readiness', () => {
  it('FARM-only test config is enabled with the small limits', () => {
    const r = onchainWithdrawReadiness(full());
    expect(r).toMatchObject({
      enabled: true,
      flag: true,
      network: 'mainnet',
      assets: ['FARM'],
      limits: {
        max_farm: 200,
        user_daily_max_farm: 500,
        platform_daily_max_farm: 1000,
      },
      missing: [],
      problems: [],
    });
  });

  it('FARM needs the reserve signer; without it on-chain stays off', () => {
    const env = full();
    delete env.FARM_RESERVE_MNEMONIC;
    expect(onchainWithdrawConfig(env).enabled).toBe(false);
    const r = onchainWithdrawReadiness(env);
    expect(r.missing).toContain('FARM_RESERVE_MNEMONIC');
    expect(r.problems).toContain(
      'FARM_RESERVE_MNEMONIC is needed to send FARM',
    );
  });

  it('lists missing chain names and never echoes values', () => {
    const env = full();
    delete env.ALGORAND_NODE_URL;
    const status = platformStatus(env);
    const body = JSON.stringify(status);
    expect(status.data.onchain_withdrawals.missing).toContain(
      'ALGORAND_NODE_URL',
    );
    expect(status.data.onchain_withdrawals.enabled).toBe(false);
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain(env.WALLET_KEY_ENCRYPTION_KEY);
    expect(
      status.data.modules.find((m) => m.id === 'onchain_withdrawals'),
    ).toMatchObject({
      enabled: false,
      gated_by: 'ONCHAIN_WITHDRAWALS_ENABLED',
    });
  });
});
