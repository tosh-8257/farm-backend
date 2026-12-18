import { TokenizationService } from './tokenization.service';
import { ProjectReviewService } from '../project-marketplace/project-review.service';
import {
  autoTokenizeOnApprovalEnabled,
  deriveProjectTokenNames,
} from './on-invest';

describe('Auto-tokenization on project approval', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('defaults AUTO_TOKENIZE_ON_APPROVAL to true unless explicitly false', () => {
    expect(autoTokenizeOnApprovalEnabled({})).toBe(true);
    expect(
      autoTokenizeOnApprovalEnabled({ AUTO_TOKENIZE_ON_APPROVAL: 'true' }),
    ).toBe(true);
    expect(
      autoTokenizeOnApprovalEnabled({ AUTO_TOKENIZE_ON_APPROVAL: 'false' }),
    ).toBe(false);
  });

  it('derives valid ASA assetName (<=32 bytes) and unitName (1..8 A-Z0-9)', () => {
    const res = deriveProjectTokenNames(
      'Rift Valley Greenhouse Expansion Phase Two Very Long Title',
      '9f8e7d6c-1234-4000-8000-000000000001',
    );
    expect(Buffer.byteLength(res.assetName, 'utf8')).toBeLessThanOrEqual(32);
    expect(res.unitName).toMatch(/^[A-Z0-9]{1,8}$/);
  });

  it('automatically mints a token on project approval and is idempotent on repeat calls', async () => {
    process.env.TOKENIZATION_ENABLED = 'true';
    process.env.TOKENIZE_ON_INVEST_ENABLED = 'true';
    process.env.TOKENIZATION_NETWORK = 'testnet';
    process.env.ALGORAND_NODE_URL = 'https://testnet-api.algonode.cloud';
    process.env.ALGORAND_ISSUER_MNEMONIC = 'word '.repeat(25).trim();
    delete process.env.ALGORAND_NETWORK;

    let tokenRow: any = null;
    const prisma: any = {
      investment_projects: {
        findUnique: jest.fn().mockImplementation(async () => ({
          id: 'proj-1',
          project_name: 'Nyeri Coffee Drying',
          status: 'approved',
          target_amount: 50000,
          raised_amount: 0,
          token: tokenRow,
        })),
      },
      project_tokens: {
        create: jest.fn().mockImplementation(async ({ data }: any) => {
          tokenRow = { id: 'tok-1', ...data };
          return tokenRow;
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockImplementation(async () => ({
          ...tokenRow,
          project: {
            id: 'proj-1',
            project_name: 'Nyeri Coffee Drying',
            status: 'approved',
            target_amount: 50000,
            raised_amount: 0,
          },
        })),
        update: jest.fn().mockImplementation(async ({ data }: any) => {
          tokenRow = { ...tokenRow, ...data };
          return tokenRow;
        }),
      },
      blockchain_transactions: { create: jest.fn().mockResolvedValue({}) },
      project_reviews: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn().mockImplementation(async (fn: any) => fn(prisma)),
    };
    const chain: any = {
      createAsset: jest.fn().mockResolvedValue({
        assetId: 777001n,
        txId: 'TX-777',
        confirmedRound: 12345n,
        issuer: 'ISSUER_ADDR',
      }),
    };

    const svc = new TokenizationService(prisma, {} as any, chain);
    const first = await svc.autoTokenizeOnApproval('admin-1', 'proj-1');
    expect(first.status).toBe('created');
    expect(chain.createAsset).toHaveBeenCalledTimes(1);

    // Second call is idempotent and never double-mints
    const second = await svc.autoTokenizeOnApproval('admin-1', 'proj-1');
    expect(second.status).toBe('already_tokenized');
    expect(chain.createAsset).toHaveBeenCalledTimes(1);
  });

  it('queues tokenization cleanly without failing approval when chain env vars are missing', async () => {
    delete process.env.TOKENIZATION_ENABLED;
    delete process.env.TOKENIZE_ON_INVEST_ENABLED;

    const prisma: any = {
      investment_projects: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'proj-2',
          project_name: 'Meru Dairy Co-op',
          status: 'submitted',
          target_amount: 10000,
          business_id: 'biz-1',
          business: { status: 'approved' },
          token: null,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      project_reviews: { create: jest.fn().mockResolvedValue({}) },
      project_tokens: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({
          id: 'tok-2',
          ...data,
        })),
      },
    };

    const tokSvc = new TokenizationService(prisma, {} as any, {} as any);
    const reviewSvc = new ProjectReviewService(prisma, undefined, tokSvc);
    const res = await reviewSvc.transition('admin-1', 'proj-2', 'approve');
    expect(res.data.status).toBe('approved');
    expect(res.data.tokenization.status).toBe('queued');
    expect(prisma.project_tokens.create).toHaveBeenCalledTimes(1);
  });
});
