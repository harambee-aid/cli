import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildInstructionsCsv, type SubmissionSource } from '@harambee-aid/connectors';
import {
  buildBatch,
  buildReport,
  mapSubmission,
  renderReportCsv,
  sumAmounts,
  validateBeneficiary,
  type Rejection,
  type RejectionCode,
  type Submission,
} from '@harambee-aid/core';
import { amountConfig, fieldMapping, validationRules, type Config } from '../config.js';
import { keysOf } from '../keys.js';
import type { State, StagedTransfer } from '../state.js';

export class PrepareError extends Error {
  override name = 'PrepareError';
}

export interface PrepareDeps {
  config: Config;
  source: SubmissionSource;
  state: State;
  now?: Date;
  since?: Date;
  dryRun?: boolean;
}

export interface PrepareResult {
  name: string;
  read: number;
  beforeSince: number;
  alreadyStaged: number;
  staged: number;
  total: string;
  rejected: Partial<Record<RejectionCode, number>>;
  instructionsPath: string;
  reviewPath: string;
}

// the name becomes a file name and the disbursement name in the SDP
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;

export async function prepare(deps: PrepareDeps, name: string): Promise<PrepareResult> {
  const { config, state } = deps;
  if (!NAME.test(name)) {
    throw new PrepareError(
      'the batch name may use letters, digits, spaces, dots, dashes and underscores, up to 64 characters',
    );
  }
  if (state.getBatch(name)) throw new PrepareError(`a batch named "${name}" already exists`);

  const submissions: Submission[] = [];
  for await (const s of deps.source.read()) submissions.push(s);

  const eligible = deps.since
    ? submissions.filter((submission) => submission.submittedAt >= deps.since!)
    : submissions;

  const staged = state.stagedIds();
  const fresh = eligible.filter((s) => !staged.has(s.id));

  // someone who registered again under a new submission must not be paid twice
  const known = state.stagedKeys();
  const rules = validationRules(config, deps.now);
  const mapping = fieldMapping(config);
  const repeats: Rejection[] = [];
  const keep: Submission[] = [];
  for (const s of fresh) {
    const checked = validateBeneficiary(mapSubmission(s, mapping), rules);
    const keys = checked.ok ? keysOf(checked.beneficiary, rules.contact) : {};
    const seen = [keys.contactKey, keys.idKey]
      .map((k) => (k ? known.get(k) : undefined))
      .find((batch) => batch !== undefined);
    if (seen === undefined) {
      keep.push(s);
    } else {
      repeats.push({
        submissionId: s.id,
        code: 'duplicate',
        detail: `already staged in batch "${seen}"`,
      });
    }
  }

  const options = {
    name,
    mapping,
    validation: rules,
    amount: amountConfig(config),
    ...(deps.now ? { now: deps.now } : {}),
  };
  const built = keep.length > 0 ? buildBatch(keep, options) : undefined;
  if (!built || built.transfers.length === 0) {
    throw new PrepareError(
      'nothing to stage: every submission was rejected or is already staged. no batch was created',
    );
  }
  const batch = { ...built, rejections: [...built.rejections, ...repeats] };

  const precision = config.amount.precision ?? 2;
  const report = buildReport(batch, [], precision);

  const csv = buildInstructionsCsv(batch.transfers, {
    contact: rules.contact,
    verification: rules.verification !== undefined,
  });
  const contentHash = createHash('sha256').update(csv).digest('hex');

  if (deps.dryRun) {
    const rejected: Partial<Record<RejectionCode, number>> = {};
    for (const [code, count] of Object.entries(report.rejected)) {
      if (count > 0) rejected[code as RejectionCode] = count;
    }
    return {
      name,
      read: submissions.length,
      beforeSince: submissions.length - eligible.length,
      alreadyStaged: eligible.length - fresh.length,
      staged: batch.transfers.length,
      total: sumAmounts(
        batch.transfers.map((t) => t.amount),
        precision,
      ),
      rejected,
      instructionsPath: '',
      reviewPath: '',
    };
  }

  const outDir = config.out;
  mkdirSync(outDir, { recursive: true });
  const instructionsPath = join(outDir, `${name}.instructions.csv`);
  const reviewPath = join(outDir, `${name}.review.csv`);
  // the instruction file holds contacts, so only its owner may read it
  writeFileSync(instructionsPath, csv, { mode: 0o600 });
  writeFileSync(reviewPath, renderReportCsv(report));

  const transfers: StagedTransfer[] = batch.transfers.map((t) => ({
    submissionId: t.beneficiary.submissionId,
    amount: t.amount,
    ...keysOf(t.beneficiary, rules.contact),
  }));
  try {
    state.saveBatch(
      {
        name,
        createdAt: batch.createdAt,
        transfers,
        rejections: batch.rejections.map((r) => ({ ...r })),
      },
      contentHash,
    );
  } catch (err) {
    rmSync(instructionsPath, { force: true });
    rmSync(reviewPath, { force: true });
    throw err;
  }

  const rejected: Partial<Record<RejectionCode, number>> = {};
  for (const [code, count] of Object.entries(report.rejected)) {
    if (count > 0) rejected[code as RejectionCode] = count;
  }
  return {
    name,
    read: submissions.length,
    beforeSince: submissions.length - eligible.length,
    alreadyStaged: eligible.length - fresh.length,
    staged: batch.transfers.length,
    total: sumAmounts(
      batch.transfers.map((t) => t.amount),
      precision,
    ),
    rejected,
    instructionsPath,
    reviewPath,
  };
}
