import { AuthService } from './auth.service';
import { hashRefreshToken } from './refresh-token-hash';
import { SecurityService } from '../security/security.service';

describe('Biometric login persistence fixes', () => {
  const savedLongLived = process.env.LONG_LIVED_SESSIONS_ENABLED;

  afterEach(() => {
    if (savedLongLived === undefined)
      delete process.env.LONG_LIVED_SESSIONS_ENABLED;
    else process.env.LONG_LIVED_SESSIONS_ENABLED = savedLongLived;
  });

  it('rotates a legacy elapsed-expiry session into a persistent session when biometrics are enabled', async () => {
    const rawToken = 'legacy-refresh-token-12345';
    const legacySession = {
      id: 'sess-legacy',
      user_id: 'user-1',
      refresh_token: hashRefreshToken(rawToken),
      jwt_id: 'jti-old',
      is_revoked: false,
      used_at: null,
      expires_at: new Date(Date.now() - 86_400_000),
      trusted_device_id: null,
      users: { role: 'user', wallets: [{ id: 'w1' }] },
    };
    const prisma: any = {
      user_sessions: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(legacySession),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue({ id: 'sess-new' }),
        update: jest.fn().mockResolvedValue({}),
      },
      biometric_settings: {
        findUnique: jest.fn().mockResolvedValue({ enabled: true }),
      },
      security_events: { create: jest.fn().mockResolvedValue({}) },
      device_tokens: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const jwt = {
      signAsync: jest
        .fn()
        .mockResolvedValueOnce('new-access')
        .mockResolvedValueOnce('new-refresh'),
    };
    const cfg = {
      get: (k: string) =>
        k === 'JWT_ACCESS_SECRET'
          ? 'a'.repeat(40)
          : k === 'JWT_REFRESH_SECRET'
            ? 'b'.repeat(40)
            : undefined,
    };
    const svc = new AuthService(
      prisma,
      jwt as any,
      cfg as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const res = await svc.refresh(
      'user-1',
      rawToken,
      '127.0.0.1',
      undefined,
      'jti-old',
    );
    expect(res.data.access_token).toBe('new-access');
    expect(res.data.refresh_token).toBe('new-refresh');
    expect(prisma.user_sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ expires_at: null }),
      }),
    );
  });

  it('migrates legacy dev_* biometric device_id on biometricReauth instead of rejecting', async () => {
    process.env.LONG_LIVED_SESSIONS_ENABLED = 'true';
    const prisma: any = {
      trusted_devices: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'td-1',
          user_id: 'user-1',
          device_id: 'real-phone-uuid',
          name: 'Pixel',
          platform: 'android',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      biometric_settings: {
        findUnique: jest.fn().mockResolvedValue({
          enabled: true,
          device_id: 'dev_legacyrandom1234',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      users: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          is_deleted: false,
          is_suspended: false,
          is_active: true,
          role: 'user',
          wallets: [{ id: 'w1' }],
        }),
      },
      user_sessions: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 's-bio' }),
      },
      device_tokens: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      security_events: { create: jest.fn().mockResolvedValue({}) },
    };
    const jwt = {
      signAsync: jest
        .fn()
        .mockResolvedValueOnce('acc')
        .mockResolvedValueOnce('ref'),
    };
    const cfg = {
      get: (k: string) =>
        k === 'JWT_ACCESS_SECRET'
          ? 'a'.repeat(40)
          : k === 'JWT_REFRESH_SECRET'
            ? 'b'.repeat(40)
            : undefined,
    };
    const devices = {
      isEnabled: () => true,
      verifyProof: jest.fn().mockResolvedValue(undefined),
    };
    const svc = new AuthService(
      prisma,
      jwt as any,
      cfg as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      devices as any,
    );
    const res = await svc.biometricReauth({
      device: {
        device_id: 'real-phone-uuid',
        public_key: 'pk',
        key_alg: 'ed25519',
        challenge_id: '00000000-0000-4000-8000-000000000001',
        signature: 'sig',
      } as any,
    });
    expect(res.data.access_token).toBe('acc');
    expect(prisma.biometric_settings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ device_id: 'real-phone-uuid' }),
      }),
    );
  });

  it('stores supplied client deviceId in SecurityService.enableBiometrics', async () => {
    const prisma: any = {
      biometric_settings: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockImplementation(async ({ create }: any) => create),
      },
      user_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const svc = new SecurityService(prisma);
    const res = await svc.enableBiometrics(
      'user-1',
      'fp-123',
      'fingerprint',
      'client-device-uuid',
    );
    expect(res.deviceId).toBe('client-device-uuid');
  });
});
