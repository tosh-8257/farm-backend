import { WinstonModuleOptions } from 'nest-winston';
import * as winston from 'winston';

const { combine, timestamp, printf, colorize, errors, json } = winston.format;

const devFormat = combine(
  colorize({ all: true }),
  timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  errors({ stack: true }),
  printf(({ timestamp, level, message, context, stack, requestId }) => {
    const toText = (v: unknown): string => {
      if (typeof v === 'string') return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      try {
        return JSON.stringify(v);
      } catch {
        return '';
      }
    };
    const ts = toText(timestamp);
    const msg = toText(message);
    const ctx = context ? `[${toText(context)}]` : '';
    const rid = requestId ? ` (req:${toText(requestId)})` : '';
    const stk = stack ? `\n${toText(stack)}` : '';
    return `${ts} ${level} ${ctx}${rid} ${msg}${stk}`;
  }),
);

const prodFormat = combine(timestamp(), errors({ stack: true }), json());

export const winstonConfig: WinstonModuleOptions = {
  transports: [
    new winston.transports.Console({
      format: process.env.NODE_ENV === 'production' ? prodFormat : devFormat,
    }),
    // Persistent log files
    new winston.transports.File({
      filename: 'logs/error.log',
      level: 'error',
      format: combine(timestamp(), errors({ stack: true }), json()),
      maxsize: 10 * 1024 * 1024, // 10MB
      maxFiles: 10,
    }),
    new winston.transports.File({
      filename: 'logs/combined.log',
      format: combine(timestamp(), json()),
      maxsize: 20 * 1024 * 1024, // 20MB
      maxFiles: 14,
    }),
  ],
  exceptionHandlers: [
    new winston.transports.File({ filename: 'logs/exceptions.log' }),
  ],
  rejectionHandlers: [
    new winston.transports.File({ filename: 'logs/rejections.log' }),
  ],
};
