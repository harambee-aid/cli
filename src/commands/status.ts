import { sumAmounts } from '@harambee-aid/core';
import type { State } from '../state.js';

export interface BatchStatus {
  name: string;
  createdAt: string;
  stage: 'prepared' | 'created in the SDP' | 'pushed';
  people: number;
  total: string;
  paid: number;
  failed: number;
  pending: number;
  canceled: number;
}

export function status(state: State, precision = 2): BatchStatus[] {
  const batches = state.listBatches();
  return batches.map((batch) => {
    const transfers = state.transfersOf(batch.name);
    const people = transfers.length;
    const total = sumAmounts(transfers.map((t) => t.amount), precision);
    
    let paid = 0;
    let failed = 0;
    let pending = 0;
    let canceled = 0;
    
    for (const t of transfers) {
      if (t.paymentStatus === 'PAID' || t.paymentStatus === 'SUCCESS') paid++;
      else if (t.paymentStatus === 'FAILED') failed++;
      else if (t.paymentStatus === 'CANCELED') canceled++;
      else pending++;
    }
    
    const stage = batch.pushedAt 
      ? 'pushed' 
      : batch.disbursementId 
        ? 'created in the SDP' 
        : 'prepared';
    
    return {
      name: batch.name,
      createdAt: batch.createdAt,
      stage,
      people,
      total,
      paid,
      failed,
      pending,
      canceled,
    };
  });
}
