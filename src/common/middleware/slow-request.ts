import type { NextFunction, Request, Response } from 'express';
import { Logger } from '@nestjs/common';

/** Threshold in ms (SLOW_REQUEST_MS, default 1500; 0 disables). */
export function slowThreshold(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SLOW_REQUEST_MS);
  return Number.isFinite(n) && n >= 0 ? n : 1500;
}

/** Path without query string, with ids collapsed so logs never carry tokens or personal values. */
export function safeRoute(url: string): string {
  const path = (url.split('?')[0] ?? '').slice(0, 200);
  return path
    .split('/')
    .map((seg) =>
      /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(seg) ||
      /^\d{4,}$/.test(seg) ||
      seg.length > 40
        ? ':id'
        : seg,
    )
    .join('/');
}

const logger = new Logger('SlowRequest');

/** Logs method, route, status and duration for slow API requests (Section 16 profiling). */
export function slowRequestLogger(threshold = slowThreshold()) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (threshold <= 0) return next();
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      if (ms >= threshold) {
        logger.warn(
          `${req.method} ${safeRoute(req.originalUrl || req.url)} ${res.statusCode} ${Math.round(ms)} ms`,
        );
      }
    });
    next();
  };
}
