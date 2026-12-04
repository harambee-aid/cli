import {
  REJECTION_CODES,
  buildReport,
  renderReportCsv,
  renderReportHtml,
  renderReportJson,
  renderReportMarkdown,
  type Batch,
  type PaymentOutcome,
  type PaymentStatus,
  type ReportLocale,
  type RejectionCode,
} from '@harambee-aid/core';
import type { Config } from '../config.js';
import type { State } from '../state.js';

export class ReportError extends Error {
  override name = 'ReportError';
}

export type ReportFormat = 'markdown' | 'csv' | 'json' | 'html';

const PAYMENT_STATUSES: readonly string[] = ['PAID', 'FAILED', 'PENDING', 'CANCELED'];

// the report is built from the ledger alone, so it holds submission ids and
// amounts and no one's name or contact
export interface ReportOptions {
  format?: ReportFormat;
  locale?: ReportLocale;
}

export function report(
  deps: { state: State; config: Config },
  name: string,
  opts: ReportOptions = {},
): string {
  const format = opts.format ?? 'markdown';
  const locale = opts.locale;
  const { state, config } = deps;
  const record = state.getBatch(name);
  if (!record) throw new ReportError(`no batch named "${name}"`);

  const transfers = state.transfersOf(name);
  const batch: Batch = {
    name,
    createdAt: new Date(record.createdAt),
    transfers: transfers.map((t) => ({ beneficiary: { submissionId: t.submissionId }, amount: t.amount })),
    rejections: state.rejectionsOf(name).map((r) => {
      if (!(REJECTION_CODES as readonly string[]).includes(r.code)) {
        throw new ReportError(`the ledger has a rejection code this version does not know: ${r.code}`);
      }
      const rejection: Batch['rejections'][number] = {
        submissionId: r.submissionId,
        code: r.code as RejectionCode,
      };
      if (r.detail !== undefined) rejection.detail = r.detail;
      return rejection;
    }),
  };

  const outcomes: PaymentOutcome[] = transfers
    .filter((t) => t.paymentStatus !== null && PAYMENT_STATUSES.includes(t.paymentStatus))
    .map((t) => ({ submissionId: t.submissionId, status: t.paymentStatus as PaymentStatus }));

  const built = buildReport(batch, outcomes, config.amount.precision ?? 2);
  if (format === 'csv') return renderReportCsv(built);
  if (format === 'json') return renderReportJson(built);
  const localeOpts = locale !== undefined ? { locale } : {};
  if (format === 'html') return renderReportHtml(built, localeOpts);
  return renderReportMarkdown(built, localeOpts);
}
