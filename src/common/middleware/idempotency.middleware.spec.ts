import { EventEmitter } from 'events';
import { IdempotencyMiddleware } from './idempotency.middleware';
import type { RedisService } from '../redis/redis.service';

describe('IdempotencyMiddleware', () => {
  it('releases the Redis lock only once even when both finish and close emit', async () => {
    const store = new Map<string, string>();
    const client = {
      set: jest.fn((key: string, val: string) => {
        if (store.has(key)) return Promise.resolve(null);
        store.set(key, val);
        return Promise.resolve('OK');
      }),
      get: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      del: jest.fn((key: string) => {
        store.delete(key);
        return Promise.resolve(1);
      }),
    };
    const redis = {
      getClient: () => client,
    } as unknown as RedisService;

    const middleware = new IdempotencyMiddleware(redis);
    const req = {
      method: 'POST',
      originalUrl: '/api/v1/wallet/transfer',
      headers: { 'idempotency-key': 'idem-key-123' },
      user: { id: 'user-1' },
    };
    const res = new EventEmitter() as EventEmitter & {
      status: jest.Mock;
      json: jest.Mock;
    };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    const next = jest.fn();

    await middleware.use(req as never, res as never, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(client.set).toHaveBeenCalledTimes(1);

    // Both finish and close fire on normal Node HTTP responses
    res.emit('finish');
    res.emit('close');
    await new Promise((resolve) => setImmediate(resolve));

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(client.del).toHaveBeenCalledTimes(1);
  });

  it('rejects duplicate in-flight requests with 409', async () => {
    const client = {
      set: jest.fn(() => Promise.resolve(null)),
      get: jest.fn(),
      del: jest.fn(),
    };
    const redis = {
      getClient: () => client,
    } as unknown as RedisService;

    const middleware = new IdempotencyMiddleware(redis);
    const req = {
      method: 'POST',
      originalUrl: '/api/v1/wallet/transfer',
      headers: { 'idempotency-key': 'dup-key-1' },
      user: { id: 'user-1' },
    };
    const res = new EventEmitter() as EventEmitter & {
      status: jest.Mock;
      json: jest.Mock;
    };
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    const next = jest.fn();

    await middleware.use(req as never, res as never, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
  });
});
