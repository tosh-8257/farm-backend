import { isAxiosError } from 'axios';

/**
 * Provider failures never carry the request config, headers or URL, because
 * those can hold access tokens or consumer secrets.
 */
export class StoreProviderError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'StoreProviderError';
  }
}

export function providerError(provider: string, error: unknown) {
  if (error instanceof StoreProviderError) return error;
  if (isAxiosError(error)) {
    const status = error.response?.status ?? null;
    const label =
      status === 401 || status === 403
        ? 'rejected the credentials'
        : status === 404
          ? 'did not find that resource'
          : status === 429
            ? 'is rate limiting requests'
            : status
              ? `answered with status ${status}`
              : 'could not be reached';
    return new StoreProviderError(provider, status, `${provider} ${label}`);
  }
  return new StoreProviderError(provider, null, `${provider} request failed`);
}
