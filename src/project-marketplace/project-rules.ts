/** V2 Phase 4 investment rules: one place for sectors, statuses and gates. */
export const SECTORS = [
  'agriculture',
  'energy',
  'real_estate',
  'infrastructure',
  'technology',
  'manufacturing',
  'other',
] as const;
export type Sector = (typeof SECTORS)[number];

export const INSTRUMENT_TYPES = [
  'equity',
  'debt',
  'revenue_share',
  'asset_backed',
  'other',
] as const;

export const DOCUMENT_KINDS = [
  'business_plan',
  'financial_statements',
  'financial_projections',
  'licence_permit',
  'land_title_lease',
  'pitch_deck',
  'valuation_report',
  'legal_agreement',
  'environmental_assessment',
  'other',
] as const;
/** Documents a business must attach before a project can be submitted. */
export const REQUIRED_DOCUMENTS = [
  'business_plan',
  'financial_statements',
] as const;

/**
 * Fields and uploads required before submit-for-review or tokenization.
 * Tokenization is not a shortcut around an unfinished application.
 */
export function projectApplicationGaps(p: {
  project_name?: string | null;
  sector?: string | null;
  summary?: string | null;
  description?: string | null;
  use_of_funds?: string | null;
  risk_factors?: string | null;
  instrument_type?: string | null;
  location?: string | null;
  target_amount?: unknown;
  minimum_investment?: unknown;
  maximum_investment?: unknown;
  milestones?: { amount?: unknown }[] | null;
  documents?: { kind?: string | null }[] | null;
}): string[] {
  const missing: string[] = [];
  for (const f of [
    'project_name',
    'sector',
    'summary',
    'description',
    'use_of_funds',
    'risk_factors',
    'instrument_type',
    'location',
  ] as const)
    if (!p[f]) missing.push(f);
  if (!p.target_amount || Number(p.target_amount) <= 0)
    missing.push('target_amount');
  if (!p.minimum_investment || Number(p.minimum_investment) <= 0)
    missing.push('minimum_investment');
  if (
    p.maximum_investment &&
    Number(p.maximum_investment) < Number(p.minimum_investment)
  )
    missing.push('maximum_investment (below minimum)');
  if (Number(p.minimum_investment ?? 0) > Number(p.target_amount))
    missing.push('minimum_investment (above target)');
  const ms = p.milestones ?? [];
  if (!ms.length) missing.push('milestones');
  else if (
    Math.abs(
      ms.reduce((t, m) => t + Number(m.amount), 0) - Number(p.target_amount),
    ) > 0.005
  )
    missing.push('milestones (amounts must add up to the target)');
  const kinds = new Set((p.documents ?? []).map((d) => d.kind));
  for (const k of REQUIRED_DOCUMENTS)
    if (!kinds.has(k)) missing.push(`document:${k}`);
  return missing;
}
export const DOCUMENT_VISIBILITY = ['public', 'investors', 'admin'] as const;

/** Project lifecycle. Every step after `submitted` is an explicit admin action. */
export const PROJECT_STATUSES = [
  'draft',
  'submitted', // = Under Review
  'more_info_required',
  'approved',
  'rejected',
  'listed',
  'funded',
  'closed',
  'cancelled',
] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** Business-editable states. */
export const EDITABLE: string[] = ['draft', 'more_info_required'];
/** Legacy admin-created projects used `open`; treat as listed. */
export const INVESTABLE: string[] = ['listed', 'open'];
export const MARKET_VISIBLE: string[] = ['listed', 'open', 'funded', 'closed'];

/** Allowed admin transitions (never automatic). */
export const ADMIN_TRANSITIONS: Record<
  string,
  { from: string[]; to: ProjectStatus }
> = {
  start_review: { from: ['submitted'], to: 'submitted' },
  request_info: { from: ['submitted'], to: 'more_info_required' },
  approve: { from: ['submitted'], to: 'approved' },
  reject: {
    from: ['submitted', 'more_info_required', 'approved'],
    to: 'rejected',
  },
  list: { from: ['approved'], to: 'listed' },
  unlist: { from: ['listed'], to: 'approved' },
  close: { from: ['listed', 'funded', 'open'], to: 'closed' },
  cancel: { from: ['approved', 'listed', 'funded', 'open'], to: 'cancelled' },
};

/** Bump when the disclosure text changes; investors must accept the current version. */
export const RISK_DISCLOSURE_VERSION = '2026-10-v2';
export const RISK_DISCLOSURE_TEXT = [
  'Investing in projects is risky. You can lose some or all of the money you invest.',
  'Returns are not guaranteed. Any figures a business shares are its own estimates, not promises by FARM.',
  'Your investment may be hard or impossible to sell or withdraw before the project ends.',
  'FARM reviews projects before listing them, but this is not investment advice or an endorsement.',
  'Only invest money you can afford to lose, and spread your money across different investments.',
  "Fees: an investment fee is added on top of what you invest and is not refunded. When the round closes, part of the total raised is held as this project's consolidation fund (a reserve); if the project is cancelled or makes a loss, investors get their share of that reserve back; if it completes successfully, FARM keeps it. Current rates are shown with each project.",
];

/**
 * Investor eligibility (approved rule): any KYC-verified user may invest,
 * unless an admin has restricted them. No per-investor retail cap.
 */
export const ELIGIBILITY_RULE = 'kyc_verified';

/** Milestones: raised funds are released to the business stage by stage, each by an admin. */
export const MAX_MILESTONES = 12;
/** Funding rounds that have ended and can release milestones. */
export const RELEASABLE: string[] = ['funded', 'closed'];

/** Strip every guaranteed-return / ROI field before a project leaves the API. */
export const HIDDEN_RETURN_FIELDS = [
  'roi_percent',
  'roi_percentage',
  'expected_roi',
];
export function stripReturns<T extends Record<string, any>>(o: T): T {
  const c: any = { ...o };
  for (const k of HIDDEN_RETURN_FIELDS) delete c[k];
  return c;
}

/** Owner-facing progress steps, in order. */
export const OWNER_TRACK_STEPS = [
  { key: 'draft', label: 'Draft' },
  { key: 'submitted', label: 'Under review' },
  { key: 'approved', label: 'Approved' },
  { key: 'listed', label: 'Listed' },
  { key: 'funded', label: 'Funded' },
  { key: 'closed', label: 'Round closed' },
] as const;

const TRACK_INDEX: Record<string, number> = {
  draft: 0,
  more_info_required: 1,
  submitted: 1,
  approved: 2,
  listed: 3,
  open: 3,
  funded: 4,
  closed: 5,
};

export interface OwnerTrack {
  status: string;
  steps: { key: string; label: string; state: 'done' | 'current' | 'todo' }[];
  terminal: boolean;
  next_step: string;
  can_edit: boolean;
  can_submit: boolean;
  can_discard: boolean;
  missing: string[];
  token: { status: string; mode: string | null } | null;
}

/**
 * Where a project is and what its owner does next. Pure: the API adds it to
 * the owner's project so the app never has to guess the lifecycle.
 */
export function ownerTrack(
  p: Parameters<typeof projectApplicationGaps>[0] & {
    status?: string | null;
    review_notes?: string | null;
  },
  token?: { status?: string | null; mode?: string | null } | null,
): OwnerTrack {
  const status = p.status === 'open' ? 'listed' : (p.status ?? 'draft');
  const idx = TRACK_INDEX[status];
  const terminal = idx === undefined;
  type StepState = OwnerTrack['steps'][number]['state'];
  const stepState = (i: number): StepState => {
    if (terminal) return 'todo';
    if (i < idx || (status === 'closed' && i === idx)) return 'done';
    return i === idx ? 'current' : 'todo';
  };
  const steps = OWNER_TRACK_STEPS.map((s, i) => ({
    key: s.key,
    label:
      s.key === 'submitted' && status === 'more_info_required'
        ? 'More info needed'
        : s.label,
    state: stepState(i),
  }));
  const editable = EDITABLE.includes(status);
  const missing = editable ? projectApplicationGaps(p) : [];
  const t =
    token && token.status
      ? { status: token.status, mode: token.mode ?? null }
      : null;
  const reason = p.review_notes?.trim();
  const tokenPending =
    t && ['requested', 'creating', 'failed'].includes(t.status);
  let next: string;
  switch (status) {
    case 'draft':
      next = missing.length
        ? 'Finish the application, then submit it for review.'
        : t
          ? 'Submit the project for review.'
          : 'Submit the project for review. You can also submit it for tokenization on Algorand Mainnet.';
      break;
    case 'more_info_required':
      next = reason
        ? `FARM needs more information: ${reason}. Edit the project and submit it again.`
        : 'FARM needs more information. Edit the project and submit it again.';
      break;
    case 'submitted':
      next =
        'FARM is reviewing the project. You will be notified of the decision.';
      break;
    case 'approved':
      next = tokenPending
        ? 'Approved. FARM creates the token on Algorand Mainnet when it lists the project.'
        : 'Approved. FARM lists it on the marketplace next.';
      break;
    case 'listed':
      next = 'Open for investment. Post updates to keep investors informed.';
      break;
    case 'funded':
      next =
        'Target reached. FARM closes the round, then you request milestone releases.';
      break;
    case 'closed':
      next =
        'Round closed. Request each milestone release with evidence of progress.';
      break;
    case 'rejected':
      next = reason
        ? `Rejected: ${reason}. Copy it into a new draft to fix and resubmit.`
        : 'Rejected. Copy it into a new draft to fix and resubmit.';
      break;
    case 'cancelled':
      next =
        'Cancelled. Investors were refunded their share of held funds and the consolidation reserve.';
      break;
    default:
      next = 'No further action.';
  }
  return {
    status,
    steps,
    terminal,
    next_step: next,
    can_edit: editable,
    can_submit: editable && missing.length === 0,
    can_discard: status === 'draft',
    missing,
    token: t,
  };
}
