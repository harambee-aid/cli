import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PaymentQuery, SdpClient, SdpPayment } from '@harambee-aid/connectors';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepare } from '../src/commands/prepare.js';
import { failedLines, sync, type SyncDeps } from '../src/commands/sync.js';
import { State } from '../src/state.js';
import { listSource, now, registrations, testConfig } from './helpers.js';

let state: State;

// s1 and s4 are staged, s2 and s3 were rejected
beforeEach(async () => {
  state = State.open(':memory:');
  const config = testConfig(mkdtempSync(join(tmpdir(), 'harambee-sync-')));
  await prepare({ config, source: listSource(registrations), state, now }, 'Nov');
  state.markCreated('Nov', 'd-1');
  state.markUploaded('Nov', now);
});

afterEach(() => {
  state.close();
});

const payment = (externalPaymentId: string | undefined, status: string, extra: Partial<SdpPayment> = {}): SdpPayment => ({
  id: `pay-${externalPaymentId}`,
  status,
  amount: '10.00',
  disbursementId: 'd-1',
  ...(externalPaymentId ? { externalPaymentId } : {}),
  ...extra,
});

function fakeSdp(list: SdpPayment[]) {
  const queries: PaymentQuery[] = [];
  const sdp: Pick<SdpClient, 'listPayments'> = {
    async *listPayments(query = {}) {
      queries.push(query);
      for (const p of list) yield p;
    },
  };
  return { sdp, queries };
}

function fakeKobo() {
  const calls: { ids: readonly string[]; status: string }[] = [];
  const kobo: NonNullable<SyncDeps['kobo']> = {
    async setValidation(ids, status) {
      calls.push({ ids, status });
      return ids.length;
    },
  };
  return { kobo, calls };
}

const statuses = () => state.transfersOf('Nov').map((t) => t.paymentStatus);

describe('sync', () => {
  it('records each payment outcome and counts them', async () => {
    const { sdp } = fakeSdp([payment('s1', 'SUCCESS'), payment('s4', 'FAILED')]);
    const r = await sync({ state, sdp }, 'Nov');

    expect(r).toEqual({
      name: 'Nov',
      disbursementId: 'd-1',
      counts: { PAID: 1, FAILED: 1, PENDING: 0, CANCELED: 0 },
      missing: 0,
      failed: ['s4'],
    });
    expect(statuses()).toEqual(['PAID', 'FAILED']);
  });

  it('treats every state that is not finished as pending', async () => {
    for (const status of ['DRAFT', 'READY', 'PENDING', 'PAUSED']) {
      const { sdp } = fakeSdp([payment('s1', status), payment('s4', 'CANCELED')]);
      const r = await sync({ state, sdp }, 'Nov');
      expect(r.counts).toEqual({ PAID: 0, FAILED: 0, PENDING: 1, CANCELED: 1 });
    }
  });

  it('counts people whose payment is not visible yet', async () => {
    const { sdp } = fakeSdp([payment('s1', 'SUCCESS')]);
    const r = await sync({ state, sdp }, 'Nov');
    expect(r.missing).toBe(1);
    expect(statuses()).toEqual(['PAID', null]);
  });

  it('ignores payments that are not this batch', async () => {
    const { sdp } = fakeSdp([
      payment('s1', 'SUCCESS', { disbursementId: 'other' }),
      payment('zz', 'SUCCESS'),
      payment(undefined, 'SUCCESS'),
    ]);
    const r = await sync({ state, sdp }, 'Nov');
    expect(r.counts.PAID).toBe(0);
    expect(r.missing).toBe(2);
  });

  it('accepts a payment that does not say which disbursement it is in', async () => {
    const bare: SdpPayment = { id: 'pay-s1', status: 'SUCCESS', amount: '10.00', externalPaymentId: 's1' };
    const { sdp } = fakeSdp([bare]);
    expect((await sync({ state, sdp }, 'Nov')).counts.PAID).toBe(1);
  });

  it('asks only for disbursement payments from just before the batch was made', async () => {
    const { sdp, queries } = fakeSdp([]);
    await sync({ state, sdp }, 'Nov');
    expect(queries).toEqual([
      { type: 'DISBURSEMENT', createdAfter: new Date('2026-12-01T09:00:00.000Z') },
    ]);
  });

  it('updates a payment that has moved on since the last sync', async () => {
    await sync({ state, sdp: fakeSdp([payment('s1', 'PENDING')]).sdp }, 'Nov');
    expect(statuses()[0]).toBe('PENDING');
    await sync({ state, sdp: fakeSdp([payment('s1', 'SUCCESS')]).sdp }, 'Nov');
    expect(statuses()[0]).toBe('PAID');
  });

  it('refuses a batch that does not exist or was never pushed', async () => {
    const { sdp } = fakeSdp([]);
    await expect(sync({ state, sdp }, 'Nope')).rejects.toThrow(/no batch named "Nope"/);

    state.saveBatch({ name: 'Raw', createdAt: now, transfers: [], rejections: [] }, 'h');
    await expect(sync({ state, sdp }, 'Raw')).rejects.toThrow(/has not been pushed yet/);
  });
});

describe('failed submissions', () => {
  it('lists none when nothing failed', async () => {
    const { sdp } = fakeSdp([payment('s1', 'SUCCESS'), payment('s4', 'PENDING')]);
    const r = await sync({ state, sdp }, 'Nov');
    expect(r.failed).toEqual([]);
    expect(failedLines(r.failed)).toEqual([]);
  });

  it('lists the submission id of each failed payment', async () => {
    const { sdp } = fakeSdp([payment('s1', 'FAILED'), payment('s4', 'FAILED')]);
    const r = await sync({ state, sdp }, 'Nov');
    expect(r.failed).toEqual(['s1', 's4']);
    expect(failedLines(r.failed)).toEqual(['Failed submissions:', '  s1', '  s4']);
  });

  it('shows the first 20 and counts the rest', () => {
    const ids = Array.from({ length: 23 }, (_, i) => `sub-${i + 1}`);
    const lines = failedLines(ids);
    expect(lines).toHaveLength(22);
    expect(lines[0]).toBe('Failed submissions:');
    expect(lines.slice(1, 21)).toEqual(ids.slice(0, 20).map((id) => `  ${id}`));
    expect(lines[21]).toBe('  and 3 more');
  });

  it('shows exactly 20 without a remainder line', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `sub-${i + 1}`);
    expect(failedLines(ids)).toHaveLength(21);
  });
});

describe('sync with write-back', () => {
  const both = [payment('s1', 'SUCCESS'), payment('s4', 'FAILED')];

  it('marks paid approved, failed on hold and rejected not approved', async () => {
    const { kobo, calls } = fakeKobo();
    const r = await sync({ state, sdp: fakeSdp(both).sdp, kobo, writeBack: true }, 'Nov');

    expect(calls).toEqual([
      { ids: ['s1'], status: 'approved' },
      { ids: ['s4'], status: 'on_hold' },
      { ids: ['s2', 's3'], status: 'not_approved' },
    ]);
    expect(r.koboMarked).toEqual({ approved: 1, onHold: 1, notApproved: 2 });
  });

  it('leaves pending payments alone and skips empty groups', async () => {
    const { kobo, calls } = fakeKobo();
    const pending = [payment('s1', 'PENDING'), payment('s4', 'SUCCESS')];
    await sync({ state, sdp: fakeSdp(pending).sdp, kobo, writeBack: true }, 'Nov');
    expect(calls).toEqual([
      { ids: ['s4'], status: 'approved' },
      { ids: ['s2', 's3'], status: 'not_approved' },
    ]);
  });

  it('does nothing in kobo unless asked', async () => {
    const { kobo, calls } = fakeKobo();
    const r = await sync({ state, sdp: fakeSdp(both).sdp, kobo }, 'Nov');
    expect(calls).toEqual([]);
    expect(r.koboMarked).toBeUndefined();
  });

  it('needs a kobo source to write back to', async () => {
    await expect(sync({ state, sdp: fakeSdp(both).sdp, writeBack: true }, 'Nov')).rejects.toThrow(
      /needs a kobo source/,
    );
    expect(statuses()).toEqual([null, null]);
  });
});
