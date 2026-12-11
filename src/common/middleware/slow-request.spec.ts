import { safeRoute, slowThreshold } from './slow-request';

describe('slow request logger', () => {
  it('threshold', () => {
    expect(slowThreshold({})).toBe(1500);
    expect(slowThreshold({ SLOW_REQUEST_MS: '0' })).toBe(0);
    expect(slowThreshold({ SLOW_REQUEST_MS: 'x' })).toBe(1500);
  });
  it('strips query and ids', () => {
    expect(
      safeRoute(
        '/api/v1/users/123e4567-e89b-12d3-a456-426614174000/x?token=abc',
      ),
    ).toBe('/api/v1/users/:id/x');
    expect(safeRoute('/api/v1/phone/254712345678')).toBe('/api/v1/phone/:id');
  });
});
