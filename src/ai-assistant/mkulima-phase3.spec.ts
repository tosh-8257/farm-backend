import {
  BadRequestException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import { CurrencyConversionService } from '../currency/currency-conversion.service';
import { AiProvider } from './ai-provider';
import {
  CUSTOMER_BILLING_DESCRIPTION,
  MkulimaBillingService,
} from './mkulima-billing.service';
import {
  MkulimaSearchService,
  SEARCH_MODEL,
  SEARCH_PROVIDER,
} from './mkulima-search.service';
import {
  IMAGE_MODEL,
  IMAGE_PROVIDER,
  MkulimaMediaService,
  VIDEO_MODEL,
  VIDEO_PROVIDER,
} from './mkulima-media.service';
import {
  MKULIMA_MAX_FILE_BYTES,
  MkulimaDocumentService,
} from './mkulima-document.service';
import { MkulimaCodingService } from './mkulima-coding.service';
import {
  MkulimaVoiceService,
  VOICE_REALTIME_MODEL,
  VOICE_REALTIME_PROVIDER,
} from './mkulima-voice.service';

interface WalletState {
  id: string;
  user_id: string;
  balance: number;
  locked_balance: number;
  is_active: boolean;
  is_frozen: boolean;
}

function makeInMemoryPrisma(initialBalance = 500) {
  const wallets = new Map<string, WalletState>([
    [
      'w-user-a',
      {
        id: 'w-user-a',
        user_id: 'user-a',
        balance: initialBalance,
        locked_balance: 0,
        is_active: true,
        is_frozen: false,
      },
    ],
    [
      'w-platform',
      {
        id: 'w-platform',
        user_id: 'platform-user',
        balance: 0,
        locked_balance: 0,
        is_active: true,
        is_frozen: false,
      },
    ],
  ]);

  const reservations = new Map<string, Record<string, unknown>>();
  const billingRecords = new Map<string, Record<string, unknown>>();
  const files = new Map<string, Record<string, unknown>>();
  const generations = new Map<string, Record<string, unknown>>();
  const voiceSessions = new Map<string, Record<string, unknown>>();
  const conversations = new Map<string, Record<string, unknown>>([
    ['conv-1', { id: 'conv-1', user_id: 'user-a', title: 'Test Chat' }],
  ]);
  const messages: Array<Record<string, unknown>> = [
    {
      id: 'msg-0',
      conversation_id: 'conv-1',
      user_id: 'user-a',
      role: 'user',
      content: 'Earlier text context about maize prices',
      created_at: new Date(),
    },
  ];
  const pricingRows = [
    {
      provider: 'xai',
      model: 'grok-4',
      input_per_million_usd: 3,
      cached_input_per_million_usd: 0.75,
      output_per_million_usd: 15,
      service_fee_rate: 0.2,
      is_active: true,
    },
    {
      provider: IMAGE_PROVIDER,
      model: IMAGE_MODEL,
      input_per_million_usd: 0.07,
      cached_input_per_million_usd: null,
      output_per_million_usd: 0.07,
      service_fee_rate: 0.2,
      is_active: true,
    },
    {
      provider: VIDEO_PROVIDER,
      model: VIDEO_MODEL,
      input_per_million_usd: 0.5,
      cached_input_per_million_usd: null,
      output_per_million_usd: 0.5,
      service_fee_rate: 0.2,
      is_active: true,
    },
    {
      provider: VOICE_REALTIME_PROVIDER,
      model: VOICE_REALTIME_MODEL,
      input_per_million_usd: 0.05,
      cached_input_per_million_usd: null,
      output_per_million_usd: 0.05,
      service_fee_rate: 0.2,
      is_active: true,
    },
    {
      provider: SEARCH_PROVIDER,
      model: SEARCH_MODEL,
      input_per_million_usd: 0.005,
      cached_input_per_million_usd: null,
      output_per_million_usd: 0.005,
      service_fee_rate: 0.2,
      is_active: true,
    },
  ];

  let seq = 1;
  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  const client: Record<string, unknown> = {
    wallets: {
      findFirst: ({ where }: { where: Record<string, unknown> }) => {
        for (const w of wallets.values()) {
          if (where.id && w.id !== where.id) continue;
          if (where.user_id && w.user_id !== where.user_id) continue;
          if (where.is_active !== undefined && w.is_active !== where.is_active)
            continue;
          return Promise.resolve({ ...w });
        }
        return Promise.resolve(null);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { id: string; is_active?: boolean; is_frozen?: boolean };
        data: Record<string, unknown>;
      }) => {
        const w = wallets.get(where.id);
        if (!w || !w.is_active || w.is_frozen)
          return Promise.resolve({ count: 0 });
        const lock = data.locked_balance as { increment?: number } | undefined;
        if (lock?.increment) {
          if (w.balance - w.locked_balance < lock.increment) {
            return Promise.resolve({ count: 0 });
          }
          w.locked_balance += lock.increment;
        }
        return Promise.resolve({ count: 1 });
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const w = wallets.get(where.id);
        if (!w) return Promise.resolve(null);
        const bal = data.balance as
          | { increment?: number; decrement?: number }
          | undefined;
        const lock = data.locked_balance as
          | { increment?: number; decrement?: number }
          | undefined;
        if (bal?.increment) w.balance += bal.increment;
        if (bal?.decrement) w.balance = Math.max(0, w.balance - bal.decrement);
        if (lock?.increment) w.locked_balance += lock.increment;
        if (lock?.decrement)
          w.locked_balance = Math.max(0, w.locked_balance - lock.decrement);
        return Promise.resolve({ ...w });
      },
    },
    users: {
      findFirst: () => Promise.resolve({ id: 'platform-user' }),
    },
    transactions: {
      create: ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: nextId('tx'), ...data }),
    },
    ledger_entries: {
      create: ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: nextId('le'), ...data }),
    },
    mk_provider_pricing: {
      findFirst: ({ where }: { where: Record<string, unknown> }) => {
        const found = pricingRows.find(
          (r) =>
            r.provider === where.provider &&
            r.model === where.model &&
            r.is_active === true,
        );
        return Promise.resolve(found ?? null);
      },
    },
    mk_spending_limits: {
      findUnique: () => Promise.resolve(null),
    },
    mk_wallet_reservations: {
      findUnique: ({ where }: { where: Record<string, unknown> }) => {
        if (typeof where.id === 'string')
          return Promise.resolve(reservations.get(where.id) ?? null);
        if (where.idempotency_key) {
          for (const r of reservations.values()) {
            if (r.idempotency_key === where.idempotency_key) {
              return Promise.resolve(r);
            }
          }
        }
        return Promise.resolve(null);
      },
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: nextId('res'),
          ...data,
          created_at: new Date(),
          updated_at: new Date(),
        };
        reservations.set(String(row.id), row);
        return Promise.resolve(row);
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const cur = reservations.get(where.id);
        if (!cur) return Promise.resolve(null);
        const upd = { ...cur, ...data };
        reservations.set(where.id, upd);
        return Promise.resolve(upd);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        const cur = reservations.get(String(where.id));
        if (!cur || (where.status && cur.status !== where.status)) {
          return Promise.resolve({ count: 0 });
        }
        reservations.set(String(where.id), { ...cur, ...data });
        return Promise.resolve({ count: 1 });
      },
      aggregate: () => Promise.resolve({ _sum: { reserved_farm: 0 } }),
    },
    mk_billing_records: {
      findUnique: ({ where }: { where: Record<string, unknown> }) => {
        for (const r of billingRecords.values()) {
          if (where.reservation_id && r.reservation_id === where.reservation_id)
            return Promise.resolve(r);
          if (where.id && r.id === where.id) return Promise.resolve(r);
        }
        return Promise.resolve(null);
      },
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId('bill'), ...data, created_at: new Date() };
        billingRecords.set(String(row.id), row);
        return Promise.resolve(row);
      },
      aggregate: () => Promise.resolve({ _sum: { final_charge_farm: 0 } }),
    },
    mk_files: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId('file'), ...data, created_at: new Date() };
        files.set(String(row.id), row);
        return Promise.resolve(row);
      },
      findMany: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          [...files.values()].filter((f) => f.user_id === where.user_id),
        ),
      findFirst: ({ where }: { where: Record<string, unknown> }) => {
        const f = files.get(String(where.id));
        if (!f || (where.user_id && f.user_id !== where.user_id))
          return Promise.resolve(null);
        return Promise.resolve(f);
      },
      delete: ({ where }: { where: { id: string } }) => {
        const f = files.get(where.id);
        files.delete(where.id);
        return Promise.resolve(f ?? null);
      },
    },
    mk_generations: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: nextId('gen'),
          ...data,
          created_at: new Date(),
          updated_at: new Date(),
        };
        generations.set(String(row.id), row);
        return Promise.resolve(row);
      },
      findMany: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          [...generations.values()].filter((g) => g.user_id === where.user_id),
        ),
      findFirst: ({ where }: { where: Record<string, unknown> }) => {
        const g = generations.get(String(where.id));
        if (!g || (where.user_id && g.user_id !== where.user_id))
          return Promise.resolve(null);
        return Promise.resolve(g);
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const cur = generations.get(where.id);
        const upd = { ...cur, ...data, updated_at: new Date() };
        generations.set(where.id, upd);
        return Promise.resolve(upd);
      },
    },
    mk_voice_sessions: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: nextId('vs'),
          started_at: new Date(),
          ended_at: null,
          ...data,
          created_at: new Date(),
          updated_at: new Date(),
        };
        voiceSessions.set(String(row.id), row);
        return Promise.resolve(row);
      },
      findFirst: ({ where }: { where: Record<string, unknown> }) => {
        const s = voiceSessions.get(String(where.id));
        if (!s || (where.user_id && s.user_id !== where.user_id))
          return Promise.resolve(null);
        return Promise.resolve(s);
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const cur = voiceSessions.get(where.id);
        const upd = { ...cur, ...data, updated_at: new Date() };
        voiceSessions.set(where.id, upd);
        return Promise.resolve(upd);
      },
    },
    ai_conversations: {
      findFirst: ({ where }: { where: Record<string, unknown> }) => {
        const c = conversations.get(String(where.id));
        if (!c || c.user_id !== where.user_id) return Promise.resolve(null);
        return Promise.resolve(c);
      },
    },
    ai_messages: {
      findMany: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          messages.filter(
            (m) =>
              m.conversation_id === where.conversation_id &&
              m.user_id === where.user_id,
          ),
        ),
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: nextId('msg'), ...data, created_at: new Date() };
        messages.push(row);
        return Promise.resolve(row);
      },
    },
  };

  client.$transaction = <T>(fn: (tx: unknown) => Promise<T>) => fn(client);

  return {
    prisma: client as unknown as PrismaService,
    wallets,
    reservations,
    billingRecords,
    files,
    generations,
    voiceSessions,
    messages,
  };
}

function makeConfig(overrides: Record<string, string | undefined> = {}) {
  const map: Record<string, string | undefined> = {
    AI_ASSISTANT_ENABLED: 'true',
    MKULIMA_BILLING_ENABLED: 'true',
    XAI_API_KEY: 'test-xai-key',
    AI_API_KEY: 'test-xai-key',
    AI_MODEL: 'grok-4',
    MKULIMA_MIN_BALANCE_FARM: '1',
    ...overrides,
  };
  return {
    get: (k: string) => map[k],
  } as unknown as ConfigService;
}

function makeCurrency() {
  return {
    getCurrentRate: jest
      .fn()
      .mockResolvedValue({ usd_kes_rate: 130, farm_kes_rate: 1 }),
  } as unknown as CurrencyConversionService;
}

describe('Mkulima AI Phase 3 — Media, Docs, Coding & Voice', () => {
  const origFetch = global.fetch;

  afterEach(() => {
    global.fetch = origFetch;
    jest.restoreAllMocks();
  });

  // ── 1. Call Mkulima Voice: Prepaid Gate, Monitoring, Auto-Pause & Context ──

  it('blocks Call Mkulima voice session start when wallet balance is zero (before calling provider)', async () => {
    const db = makeInMemoryPrisma(0);
    const config = makeConfig();
    const billing = new MkulimaBillingService(
      db.prisma,
      config,
      makeCurrency(),
    );
    const voice = new MkulimaVoiceService(config, db.prisma, billing);

    const fetchSpy = jest.fn();
    global.fetch = fetchSpy;

    await expect(
      voice.startSession('user-a', { conversation_id: 'conv-1' }),
    ).rejects.toThrow(HttpException);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('monitors voice usage, emits low-balance warning, auto-pauses when funds run out, settles as Mkulima Usage Fees & saves transcript to conversation', async () => {
    // 18 FARM available: initial 2 min = $0.10 * 1.20 * 130 = 15.60 FARM reserved;
    // remaining available = 2.40 FARM, not enough to extend another 2 min (15.60 FARM).
    const db = makeInMemoryPrisma(18);
    const config = makeConfig();
    const billing = new MkulimaBillingService(
      db.prisma,
      config,
      makeCurrency(),
    );
    const voice = new MkulimaVoiceService(config, db.prisma, billing);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          client_secret: { value: 'eph-secret-123', expires_at: 9999999999 },
        }),
    });

    const started = await voice.startSession('user-a', {
      conversation_id: 'conv-1',
    });
    expect(started.session.status).toBe('active');
    expect(started.realtime.client_secret).toBe('eph-secret-123');
    expect(started.conversation_context).toHaveLength(1);

    // Heartbeat at 100s (~83% of 2 min allocation): cannot extend -> low_balance_warning = true
    const hbWarn = await voice.heartbeat('user-a', started.session.id, {
      duration_seconds: 100,
      transcript_chunk: [{ role: 'user', text: 'What is maize price today?' }],
    });
    expect(hbWarn.low_balance_warning).toBe(true);
    expect(hbWarn.should_stop).toBe(false);

    // Heartbeat at 130s (>100% of allocation): auto-pauses, settles, saves transcript
    const hbStop = await voice.heartbeat('user-a', started.session.id, {
      duration_seconds: 130,
      transcript_chunk: [
        { role: 'assistant', text: 'Maize is KSh 4,200 per 90kg bag.' },
      ],
    });
    expect(hbStop.should_stop).toBe(true);
    expect(hbStop.session.status).toBe('paused_low_balance');
    expect(hbStop.billing?.description).toBe(CUSTOMER_BILLING_DESCRIPTION);

    // Internal record uses separate xai-voice-realtime pricing (NOT Grok text)
    const billRec = [...db.billingRecords.values()][0];
    expect(billRec.provider).toBe(VOICE_REALTIME_PROVIDER);
    expect(billRec.model).toBe(VOICE_REALTIME_MODEL);

    // Voice transcript persisted back into text conversation for seamless continuity
    const voiceMsgs = db.messages.filter((m) =>
      String(m.content).startsWith('[Voice] '),
    );
    expect(voiceMsgs.length).toBe(2);
  });

  // ── 2. Separate Provider Pricing Rules (Image / Video / Search / Voice) ────

  it('uses separate xai-image pricing rule and strictly customer-facing Mkulima Usage Fees', async () => {
    const db = makeInMemoryPrisma(200);
    const config = makeConfig();
    const billing = new MkulimaBillingService(
      db.prisma,
      config,
      makeCurrency(),
    );
    const media = new MkulimaMediaService(config, db.prisma, billing);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          id: 'img-job-1',
          data: [{ url: 'https://cdn.x.ai/generated/farm-sunset.png' }],
        }),
    });

    const result = await media.generateImage('user-a', {
      prompt: 'Kenyan green farm at sunrise',
    });
    expect(result.generation.status).toBe('completed');
    expect(result.generation.output_url).toContain('farm-sunset.png');
    expect(result.billing?.description).toBe(CUSTOMER_BILLING_DESCRIPTION);
    // Customer receipt never exposes internal cost/markup
    expect(JSON.stringify(result.billing)).not.toContain('provider_cost');
    expect(JSON.stringify(result.billing)).not.toContain('service_fee');

    const billRec = [...db.billingRecords.values()][0];
    expect(billRec.provider).toBe(IMAGE_PROVIDER);
    expect(billRec.model).toBe(IMAGE_MODEL);
    expect(Number(billRec.provider_cost_usd)).toBeCloseTo(0.07, 4);
  });

  // ── 3. Web & X Live Search (Never Fabricates When Unconfigured) ────────────

  it('returns distinct sourced results for live Web/X search and refuses when unconfigured', async () => {
    const db = makeInMemoryPrisma(200);
    const unconfigured = makeConfig({ XAI_API_KEY: '', AI_API_KEY: '' });
    const billingUnconf = new MkulimaBillingService(
      db.prisma,
      unconfigured,
      makeCurrency(),
    );
    const searchUnconf = new MkulimaSearchService(
      unconfigured,
      db.prisma,
      billingUnconf,
    );

    await expect(
      searchUnconf.search('user-a', { query: 'Nairobi weather', mode: 'web' }),
    ).rejects.toThrow(ServiceUnavailableException);

    // Configured live search
    const config = makeConfig();
    const billing = new MkulimaBillingService(
      db.prisma,
      config,
      makeCurrency(),
    );
    const search = new MkulimaSearchService(config, db.prisma, billing);

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          output_text: 'CBK kept the benchmark rate steady.',
          output: [
            {
              type: 'web_search_call',
              results: [
                {
                  title: 'Central Bank of Kenya',
                  url: 'https://www.centralbank.go.ke/rates',
                  snippet: 'MPC decision summary',
                },
              ],
            },
            {
              type: 'x_search_call',
              results: [
                {
                  title: '@CBKKenya post',
                  url: 'https://x.com/CBKKenya/status/12345',
                  snippet: 'Official update on X',
                },
              ],
            },
          ],
          usage: { cost_in_usd_ticks: 100_000_000 }, // $0.01
        }),
    });

    const res = await search.search('user-a', {
      query: 'Kenya CBK rate',
      mode: 'both',
    });
    expect(res.isLiveSearch).toBe(true);
    expect(res.answer).toContain('CBK');
    expect(res.sources).toHaveLength(2);
    expect(res.sources.map((s) => s.sourceType).sort()).toEqual(['web', 'x']);
    expect(res.billing?.description).toBe(CUSTOMER_BILLING_DESCRIPTION);

    const billRec = [...db.billingRecords.values()][0];
    expect(billRec.provider).toBe(SEARCH_PROVIDER);
    expect(billRec.model).toBe(SEARCH_MODEL);
  });

  // ── 4. Document Intelligence: Validation, User Isolation & Prepaid Analysis ─

  it('enforces file size/malware validation, strict user-to-user isolation, and prepaid analysis', async () => {
    const db = makeInMemoryPrisma(200);
    const config = makeConfig();
    const billing = new MkulimaBillingService(
      db.prisma,
      config,
      makeCurrency(),
    );
    const fakeAiProvider = {
      model: () => 'grok-4',
      complete: jest.fn().mockResolvedValue({
        content: 'Summary: 3 rows of farm expenses totaling KSh 12,500.',
        usage: {
          model: 'grok-4',
          prompt_tokens: 120,
          cached_tokens: 0,
          output_tokens: 40,
          cost_usd: 0.002,
        },
      }),
    } as unknown as AiProvider;

    const docs = new MkulimaDocumentService(
      config,
      db.prisma,
      fakeAiProvider,
      billing,
    );

    // Reject oversized file
    await expect(
      docs.uploadFile('user-a', {
        filename: 'huge.txt',
        mimeType: 'text/plain',
        buffer: Buffer.alloc(MKULIMA_MAX_FILE_BYTES + 1, 65),
      }),
    ).rejects.toThrow(BadRequestException);

    // Reject executable binary disguised as .txt
    await expect(
      docs.uploadFile('user-a', {
        filename: 'sneaky.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]), // MZ PE header
      }),
    ).rejects.toThrow(BadRequestException);

    // Valid CSV upload by user-a
    const uploaded = await docs.uploadFile('user-a', {
      filename: 'expenses.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('item,amount\nSeeds,5000\nFertilizer,7500\n'),
    });
    expect(uploaded.scan_status).toBe('clean');
    expect(uploaded.extracted_text).toContain('Fertilizer');

    // User-to-user isolation: user-b cannot read, delete, or analyze user-a's file
    await expect(docs.getFile('user-b', uploaded.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(docs.deleteFile('user-b', uploaded.id)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      docs.analyzeFiles('user-b', { file_ids: [uploaded.id] }),
    ).rejects.toThrow(NotFoundException);

    // Prepaid analysis succeeds for user-a
    const analysis = await docs.analyzeFiles('user-a', {
      file_ids: [uploaded.id],
      mode: 'spreadsheet',
    });
    expect(analysis.analysis).toContain('12,500');
    expect(analysis.billing?.description).toBe(CUSTOMER_BILLING_DESCRIPTION);
  });

  // ── 5. Coding Agent: Never Executes Untrusted Code Locally ─────────────────

  it('refuses to execute untrusted code on production backend when isolated sandbox is unconfigured', async () => {
    const db = makeInMemoryPrisma(200);
    const config = makeConfig({ MKULIMA_SANDBOX_URL: '' });
    const billing = new MkulimaBillingService(
      db.prisma,
      config,
      makeCurrency(),
    );
    const fakeAiProvider = {
      model: () => 'grok-4',
      complete: jest.fn(),
    } as unknown as AiProvider;
    const coding = new MkulimaCodingService(config, fakeAiProvider, billing);

    await expect(
      coding.executeInSandbox('user-a', {
        language: 'javascript',
        code: 'console.log(process.env)',
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
