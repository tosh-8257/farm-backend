import { randomBytes } from 'crypto';
import {
  onchainWithdrawConfig,
  onchainWithdrawReadiness,
} from './onchain-withdraw.config';
import { platformStatus } from '../../platform/platform-status';
import algosdk from 'algosdk';
import { signerFromMnemonic } from '../../chain-wallet/signer';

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

  describe('hot wallet', () => {
    const hotMnemonic = algosdk.mnemonicFromSeed(randomBytes(32));
    const falconAddr = signerFromMnemonic(hotMnemonic, 'falcon1024').address;
    const edAddr = signerFromMnemonic(hotMnemonic, 'ed25519').address;

    it('reports the public address and that the mnemonic matches it', () => {
      const env = {
        ...full(),
        ONCHAIN_WITHDRAW_HOT_MNEMONIC: hotMnemonic,
        ONCHAIN_WITHDRAW_HOT_ADDRESS: falconAddr,
        ONCHAIN_WITHDRAW_HOT_KEY_SCHEME: 'falcon1024',
      };
      const status = platformStatus(env);
      const r = status.data.onchain_withdrawals;
      expect(r.hot_wallet).toEqual({
        configured: true,
        address: falconAddr,
        scheme: 'falcon1024',
        matches: true,
      });
      expect(r.missing_optional).toEqual([]);
      expect(JSON.stringify(status)).not.toContain(
        hotMnemonic.split(' ')[0] + ' ' + hotMnemonic.split(' ')[1],
      );
    });

    it('flags a mismatch (wrong scheme or address)', () => {
      const env = {
        ...full(),
        ONCHAIN_WITHDRAW_HOT_MNEMONIC: hotMnemonic,
        ONCHAIN_WITHDRAW_HOT_ADDRESS: falconAddr,
        ONCHAIN_WITHDRAW_HOT_KEY_SCHEME: 'ed25519',
      };
      expect(edAddr).not.toBe(falconAddr);
      expect(onchainWithdrawReadiness(env).hot_wallet.matches).toBe(false);
    });

    it('not configured', () => {
      expect(onchainWithdrawReadiness(full()).hot_wallet).toMatchObject({
        configured: false,
        matches: null,
      });
    });

    it('reports ALGO and USDC rate source names', () => {
      const env = {
        ...full(),
        USDC_KES_RATE_URL: 'https://rates.example/usdc',
        USDC_KES_RATE_JSON_PATH: 'kes',
      };
      const r = onchainWithdrawReadiness(env).rates;
      expect(r.USDC).toEqual({ configured: true, missing: [] });
      expect(r.ALGO.configured).toBe(false);
      expect(r.ALGO.missing).toEqual(
        expect.arrayContaining([
          'ALGO_KES_RATE_URL',
          'ALGO_KES_RATE_JSON_PATH',
        ]),
      );
    });
  });
});
