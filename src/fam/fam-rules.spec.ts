import { famAssetId, famWalletEnabled, formatFam } from './fam-rules';

describe('fam rules', () => {
  it('reads the asset id and flag', () => {
    expect(famAssetId({ FAM_ASA_ID: '3808875871' })).toBe(3808875871n);
    expect(famAssetId({})).toBeNull();
    expect(famWalletEnabled({})).toBe(false);
    expect(famWalletEnabled({ FAM_WALLET_ENABLED: 'true' })).toBe(true);
  });
  it('formats base units', () => {
    expect(formatFam(20_000_000n)).toBe('20');
    expect(formatFam(1_500_000n)).toBe('1.5');
    expect(formatFam(1n)).toBe('0.000001');
  });
});
