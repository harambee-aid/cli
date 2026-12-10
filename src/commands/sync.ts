import type { KoboWriteback, SdpClient, SdpPayment } from '@harambee-aid/connectors';
import type { PaymentStatus } from '@harambee-aid/core';
import type { State } from '../state.js';

export class SyncError extends Error {
  override name = 'SyncError';
}

export interface SyncDeps {
  state: State;
  sdp: Pick<SdpClient, 'listPayments'>;
  kobo?: Pick<KoboWriteback, 'setValidation'>;
  writeBack?: boolean;
}

export interface SyncResult {
  name: string;
  disbursementId: string;
  counts: Record<PaymentStatus, number>;
  // people in the batch whose payment the sdp has not shown yet
  missing: number;
  // submission ids of the failed payments, so staff can follow them up.
  // ids only: nothing else about the person
  failed: string[];
  koboMarked?: { approved: number; onHold: number; notApproved: number };
}

// payments are created when the file is uploaded, a little after the batch was
// prepared. look back an hour further than that so clock drift cannot hide one
const LOOKBACK_MS = 60 * 60 * 1000;

// how many failed submission ids to print before giving only a count
const MAX_FAILED = 20;

export function failedLines(failed: readonly string[]): string[] {
  if (failed.length === 0) return [];
  const lines = ['Failed submissions:', ...failed.slice(0, MAX_FAILED).map((id) => `  ${id}`)];
  if (failed.length > MAX_FAILED) lines.push(`  and ${failed.length - MAX_FAILED} more`);
  return lines;
}

function outcome(status: string): PaymentStatus {
  switch (status) {
    case 'SUCCESS':
      return 'PAID';
    case 'FAILED':
      return 'FAILED';
    case 'CANCELED':
      return 'CANCELED';
    default:
      return 'PENDING';
  }
}

export async function sync(deps: SyncDeps, name: string): Promise<SyncResult> {
  const { state } = deps;

  const batch = state.getBatch(name);
  if (!batch) throw new SyncError(`no batch named "${name}"`);
  if (!batch.pushedAt || !batch.disbursementId) {
    throw new SyncError(`batch "${name}" has not been pushed yet`);
  }
  if (deps.writeBack && !deps.kobo) {
    throw new SyncError('writing back needs a kobo source');
  }

  const transfers = state.transfersOf(name);
  const ours = new Set(transfers.map((t) => t.submissionId));
  const query = {
    type: 'DISBURSEMENT' as const,
    createdAfter: new Date(new Date(batch.createdAt).getTime() - LOOKBACK_MS),
  };

  const found = new Map<string, PaymentStatus>();
  for await (const payment of deps.sdp.listPayments(query)) {
    const id = matched(payment, batch.disbursementId, ours);
    if (id !== undefined) found.set(id, outcome(payment.status));
  }

  const counts: Record<PaymentStatus, number> = { PAID: 0, FAILED: 0, PENDING: 0, CANCELED: 0 };
  for (const [submissionId, status] of found) {
    state.recordPaymentStatus(submissionId, status);
    counts[status] += 1;
  }

  const ids = (wanted: PaymentStatus) =>
    [...found].filter(([, status]) => status === wanted).map(([id]) => id);

  const result: SyncResult = {
    name,
    disbursementId: batch.disbursementId,
    counts,
    missing: transfers.length - found.size,
    failed: ids('FAILED'),
  };

  if (deps.writeBack && deps.kobo) {
    const approved = ids('PAID');
    const onHold = result.failed;
    const notApproved = state.rejectionsOf(name).map((r) => r.submissionId);

    if (approved.length > 0) await deps.kobo.setValidation(approved, 'approved');
    if (onHold.length > 0) await deps.kobo.setValidation(onHold, 'on_hold');
    if (notApproved.length > 0) await deps.kobo.setValidation(notApproved, 'not_approved');
    result.koboMarked = {
      approved: approved.length,
      onHold: onHold.length,
      notApproved: notApproved.length,
    };
  }

  return result;
}

// the platform cannot filter by disbursement, so each payment is checked here.
// the submission id we sent as paymentID is what ties it back to a person
function matched(payment: SdpPayment, disbursementId: string, ours: Set<string>): string | undefined {
  const id = payment.externalPaymentId;
  if (id === undefined || !ours.has(id)) return undefined;
  if (payment.disbursementId !== undefined && payment.disbursementId !== disbursementId) {
    return undefined;
  }
  return id;
}
