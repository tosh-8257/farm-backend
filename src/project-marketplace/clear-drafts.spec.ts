import { BusinessProjectsService } from './business-projects.service';
import { ownerTrack } from './project-rules';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

function build(opts: {
  drafts: any[];
  investments?: Record<string, number>;
  tokens?: Record<string, any>;
}) {
  const prisma: any = {
    investment_projects: {
      findMany: jest.fn().mockResolvedValue(opts.drafts),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    user_investments: {
      count: jest.fn(({ where }: any) =>
        Promise.resolve(opts.investments?.[where.project_id] ?? 0),
      ),
    },
    project_tokens: {
      findUnique: jest.fn(({ where }: any) =>
        Promise.resolve(opts.tokens?.[where.project_id] ?? null),
      ),
    },
    project_reviews: { create: jest.fn() },
  };
  const access: any = {
    resolve: jest.fn().mockResolvedValue({ business: { id: 'biz-1' } }),
  };
  return { svc: new BusinessProjectsService(prisma, access), prisma, access };
}

const d = (id: string, extra: any = {}) => ({
  id,
  project_name: `P ${id.slice(0, 1)}`,
  status: 'draft',
  discarded_at: null,
  raised_amount: 0,
  ...extra,
});

describe('clear all drafts', () => {
  it('only queries the caller business drafts and needs manage permission', async () => {
    const { svc, prisma, access } = build({ drafts: [] });
    const r = await svc.clearDrafts('owner');
    expect(access.resolve).toHaveBeenCalledWith('owner', 'projects:manage');
    expect(prisma.investment_projects.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { business_id: 'biz-1', status: 'draft', discarded_at: null },
      }),
    );
    expect(r.data.cleared).toBe(0);
  });

  it('discards clean drafts and skips ones with money, investments or a token', async () => {
    const { svc, prisma } = build({
      drafts: [d(A), d(B, { raised_amount: 5 }), d(C)],
      tokens: { [C]: { id: 't' } },
    });
    const r = await svc.clearDrafts('owner');
    expect(r.data.cleared).toBe(1);
    expect(r.data.cleared_ids).toEqual([A]);
    expect(r.data.skipped.map((s) => s.id)).toEqual([B, C]);
    // Every soft delete is guarded on draft status in the WHERE clause.
    expect(prisma.investment_projects.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.investment_projects.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: A, status: 'draft', discarded_at: null },
      }),
    );
    expect(prisma.project_reviews.create).toHaveBeenCalledTimes(1);
  });

  it('never discards a row the guarded update did not claim', async () => {
    const { svc, prisma } = build({ drafts: [d(A)] });
    prisma.investment_projects.updateMany.mockResolvedValue({ count: 0 });
    const r = await svc.clearDrafts('owner');
    expect(r.data.cleared).toBe(0);
    expect(prisma.project_reviews.create).not.toHaveBeenCalled();
  });

  it('skips a draft with an investment', async () => {
    const { svc } = build({ drafts: [d(A)], investments: { [A]: 1 } });
    const r = await svc.clearDrafts('owner');
    expect(r.data.cleared).toBe(0);
    expect(r.data.skipped).toHaveLength(1);
  });
});

describe('owner status tracking', () => {
  const complete = {
    project_name: 'Solar',
    sector: 'energy',
    summary: 's',
    description: 'd',
    use_of_funds: 'u',
    risk_factors: 'r',
    instrument_type: 'equity',
    location: 'Nakuru',
    target_amount: 1000,
    minimum_investment: 10,
    milestones: [{ amount: 1000 }],
    documents: [{ kind: 'business_plan' }, { kind: 'financial_statements' }],
  };

  it('draft with gaps cannot be submitted and lists what is missing', () => {
    const t = ownerTrack({ status: 'draft', project_name: 'X' });
    expect(t.steps[0].state).toBe('current');
    expect(t.can_submit).toBe(false);
    expect(t.can_discard).toBe(true);
    expect(t.missing).toContain('document:business_plan');
  });

  it('complete draft can be submitted', () => {
    const t = ownerTrack({ ...complete, status: 'draft' });
    expect(t.can_submit).toBe(true);
    expect(t.missing).toEqual([]);
  });

  it('more info needed sits on the review step with the reason', () => {
    const t = ownerTrack({
      ...complete,
      status: 'more_info_required',
      review_notes: 'Add title deed',
    });
    expect(t.steps[1]).toEqual(
      expect.objectContaining({ label: 'More info needed', state: 'current' }),
    );
    expect(t.next_step).toContain('Add title deed');
    expect(t.can_discard).toBe(false);
  });

  it('funded and closed progress, legacy open reads as listed', () => {
    expect(ownerTrack({ status: 'funded' }).steps[4].state).toBe('current');
    const closed = ownerTrack({ status: 'closed' });
    expect(closed.steps.every((s) => s.state === 'done')).toBe(true);
    expect(ownerTrack({ status: 'open' }).status).toBe('listed');
  });

  it('rejected and cancelled are terminal with a way forward', () => {
    const r = ownerTrack({ status: 'rejected', review_notes: 'Weak plan' });
    expect(r.terminal).toBe(true);
    expect(r.next_step).toContain('new draft');
    expect(ownerTrack({ status: 'cancelled' }).terminal).toBe(true);
  });

  it('approved with a pending on-invest token says it mints at listing', () => {
    const t = ownerTrack(
      { status: 'approved' },
      { status: 'requested', mode: 'on_invest' },
    );
    expect(t.next_step).toContain('Algorand Mainnet');
    expect(t.token).toEqual({ status: 'requested', mode: 'on_invest' });
  });
});

describe('duplicate into a new draft', () => {
  it('copies fields, milestones and documents but never money or status', async () => {
    const src = {
      id: A,
      business_id: 'biz-1',
      status: 'rejected',
      discarded_at: null,
      project_name: 'Solar',
      sector: 'energy',
      target_amount: 1000,
      raised_amount: 0,
      consolidation_fee: 99,
      milestones: [
        { position: 1, title: 'M1', description: null, amount: 1000 },
      ],
      documents: [
        {
          kind: 'business_plan',
          title: 'bp',
          url: 'https://x/y.pdf',
          visibility: 'investors',
        },
      ],
      updates: [],
      reviews: [],
    };
    const tx: any = {
      investment_projects: {
        create: jest.fn().mockResolvedValue({ id: B, status: 'draft' }),
      },
      project_milestones: { createMany: jest.fn() },
      project_documents: { createMany: jest.fn() },
      project_reviews: { create: jest.fn() },
    };
    const prisma: any = {
      investment_projects: { findFirst: jest.fn().mockResolvedValue(src) },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    const access: any = {
      resolve: jest.fn().mockResolvedValue({ business: { id: 'biz-1' } }),
    };
    const svc = new BusinessProjectsService(prisma, access);
    const r = await svc.duplicate('owner', A);
    expect(r.data.id).toBe(B);
    const data = tx.investment_projects.create.mock.calls[0][0].data;
    expect(data.status).toBe('draft');
    expect(data.project_name).toBe('Solar (copy)');
    expect(data.raised_amount).toBeUndefined();
    expect(data.consolidation_fee).toBeUndefined();
    expect(tx.project_milestones.createMany).toHaveBeenCalled();
    expect(tx.project_documents.createMany).toHaveBeenCalled();
    expect(access.resolve).toHaveBeenCalledWith('owner', 'projects:manage');
  });
});
