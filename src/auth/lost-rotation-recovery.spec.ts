import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';

jest.mock('bcrypt', () => ({
  compare: jest.fn().mockResolvedValue(true),
  hash: jest.fn().mockResolvedValue('hashed-new'),
}));

const users = { role: 'user', wallets: [{ id: 'w1' }] };

function build(opts: {
  rotated?: any[];
  nodes?: Record<string, any>;
  biometrics?: boolean;
  deviceValid?: boolean;
  active?: any[];
}) {
  const nodes = opts.nodes ?? {};
  const prisma: any = {
    user_sessions: {
      findFirst: jest.fn().mockResolvedValue(opts.active?.[0] ?? null),
      findMany: jest.fn().mockImplementation(({ where }: any) => {
        if (where?.replaced_by_id) return Promise.resolve(opts.rotated ?? []);
        return Promise.resolve(opts.active ?? []);
      }),
      findUnique: jest
        .fn()
        .mockImplementation(({ where }: any) =>
          Promise.resolve(nodes[where.id] ?? null),
        ),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({ id: 'new-session' }),
    },
    biometric_settings: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          opts.biometrics === undefined ? null : { enabled: opts.biometrics },
        ),
    },
    device_tokens: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    security_events: { create: jest.fn().mockResolvedValue({}) },
  };
  const jwt = {
    signAsync: jest
      .fn()
      .mockImplementation((_p: any, o: any) =>
        Promise.resolve(o?.expiresIn ? `tok-exp-${o.expiresIn}` : 'tok-noexp'),
      ),
  };
  const cfg = {
    get: (key: string) => {
      if (key === 'JWT_ACCESS_SECRET') return 'a'.repeat(40);
      if (key === 'JWT_REFRESH_SECRET') return 'b'.repeat(40);
      if (key === 'JWT_ACCESS_EXPIRES') return '15m';
      if (key === 'JWT_REFRESH_EXPIRES') return '30d';
      if (key === 'BCRYPT_ROUNDS') return '4';
      return undefined;
    },
  };
  const devices = {
    isEnabled: () => opts.deviceValid !== undefined,
    isSessionDeviceValid: jest.fn().mockResolvedValue(opts.deviceValid),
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
  return { svc, prisma, jwt };
}

const origin = {
  id: 'old',
  user_id: 'u1',
  refresh_token: 'hash-old',
  used_at: new Date(Date.now() - 60 * 60_000),
  is_revoked: true,
  replaced_by_id: 'head',
  users,
};

describe('lost refresh rotation recovery', () => {
  it('recovers when the rotated pair never reached the phone', async () => {
    const { svc, prisma } = build({
      rotated: [origin],
      nodes: {
        head: {
          id: 'head',
          user_id: 'u1',
          is_revoked: false,
          used_at: null,
          last_active_at: null,
          expires_at: null,
        },
      },
    });
    const result = await svc.refresh(
      'u1',
      'raw-old',
      '1.1.1.1',
      undefined,
      'jti-old',
    );
    expect(result.data.access_token).toBeTruthy();
    expect(prisma.user_sessions.updateMany).toHaveBeenCalledWith({
      where: { id: 'head', is_revoked: false, used_at: null },
      data: { is_revoked: true },
    });
    expect(prisma.user_sessions.update).toHaveBeenCalledWith({
      where: { id: 'head' },
      data: { replaced_by_id: 'new-session' },
    });
    // Never treated as theft: no user-wide revoke.
    expect(prisma.user_sessions.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { user_id: 'u1', is_revoked: false } }),
    );
  });

  it('follows sessions superseded by an earlier recovery', async () => {
    const { svc } = build({
      rotated: [origin],
      nodes: {
        head: {
          id: 'head',
          user_id: 'u1',
          is_revoked: true,
          used_at: null,
          replaced_by_id: 'head2',
        },
        head2: {
          id: 'head2',
          user_id: 'u1',
          is_revoked: false,
          used_at: null,
          last_active_at: null,
        },
      },
    });
    const result = await svc.refresh(
      'u1',
      'raw-old',
      undefined,
      undefined,
      'jti-old',
    );
    expect(result.data.refresh_token).toBeTruthy();
  });

  it('rejects when the replacement was already used by the client', async () => {
    const { svc } = build({
      rotated: [origin],
      nodes: {
        head: {
          id: 'head',
          user_id: 'u1',
          is_revoked: false,
          used_at: null,
          last_active_at: new Date(),
        },
      },
    });
    await expect(
      svc.refresh('u1', 'raw-old', undefined, undefined, 'jti-old'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects after an explicit logout or password reset', async () => {
    const { svc } = build({
      rotated: [origin],
      nodes: {
        head: { id: 'head', user_id: 'u1', is_revoked: true, used_at: null },
      },
    });
    await expect(
      svc.refresh('u1', 'raw-old', undefined, undefined, 'jti-old'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects when the successor was rotated normally', async () => {
    const { svc } = build({
      rotated: [origin],
      nodes: {
        head: {
          id: 'head',
          user_id: 'u1',
          is_revoked: true,
          used_at: new Date(),
          replaced_by_id: 'x',
        },
      },
    });
    await expect(
      svc.refresh('u1', 'raw-old', undefined, undefined, 'jti-old'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('biometric sessions', () => {
  const active = {
    id: 's1',
    refresh_token: 'h',
    used_at: null,
    trusted_device_id: 'td',
    users,
  };

  it('rotates to a refresh token with no expiry when biometrics are on', async () => {
    const { svc, prisma } = build({ active: [active], biometrics: true });
    const result = await svc.refresh('u1', 'raw', undefined, undefined, 'jti');
    expect(result.data.refresh_token).toBe('tok-noexp');
    expect(prisma.user_sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ expires_at: null }),
      }),
    );
    expect(prisma.user_sessions.update).toHaveBeenCalledWith({
      where: { id: 's1' },
      data: { replaced_by_id: 'new-session' },
    });
  });

  it('keeps the configured expiry without biometrics', async () => {
    const { svc, prisma } = build({ active: [active], biometrics: false });
    await svc.refresh('u1', 'raw', undefined, undefined, 'jti');
    const data = prisma.user_sessions.create.mock.calls[0][0].data;
    expect(data.expires_at).toBeInstanceOf(Date);
  });

  it('rejects a device mismatch without revoking the session', async () => {
    const { svc, prisma } = build({ active: [active], deviceValid: false });
    await expect(
      svc.refresh('u1', 'raw', undefined, 'other-device', 'jti'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.user_sessions.update).not.toHaveBeenCalled();
    expect(prisma.user_sessions.updateMany).not.toHaveBeenCalled();
  });
});
