import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { SdpError, type SdpClient } from '@harambee-aid/connectors';
import { sumAmounts } from '@harambee-aid/core';
import type { Config } from '../config.js';
import type { State } from '../state.js';

export class PushError extends Error {
  override name = 'PushError';
}

export type Staging = Pick<SdpClient, 'createDisbursement' | 'getDisbursement' | 'uploadInstructions'>;

export interface PushDeps {
  config: Config;
  state: State;
  sdp: Staging;
  now?: Date;
  deleteInstructions?: boolean;
}

export interface PushResult {
  name: string;
  disbursementId: string;
  status: string;
  payments: number;
  total: string;
  resumed: boolean;
  instructionsDeleted: boolean;
  warnings: string[];
}

// stages the batch in the sdp and stops there. it never starts the disbursement
export async function push(deps: PushDeps, name: string): Promise<PushResult> {
  const { config, state, sdp } = deps;

  const batch = state.getBatch(name);
  if (!batch) throw new PushError(`no batch named "${name}". run prepare first`);
  if (batch.pushedAt) {
    throw new PushError(`batch "${name}" was already pushed as disbursement ${batch.disbursementId}`);
  }

  const path = join(config.out, `${name}.instructions.csv`);
  let csv: string;
  try {
    csv = readFileSync(path, 'utf8');
  } catch {
    throw new PushError(
      `cannot read ${path}. restore it, or discard this batch and prepare it again`,
    );
  }
  if (createHash('sha256').update(csv).digest('hex') !== batch.contentHash) {
    throw new PushError(
      `${path} has changed since it was prepared, so nothing was sent. restore it, or discard this batch and prepare it again`,
    );
  }

  let id = batch.disbursementId;
  const resumed = id !== null;
  if (id === null) {
    try {
      const created = await sdp.createDisbursement({
        name,
        assetId: config.sdp.assetId,
        walletId: config.sdp.walletId,
        contactType: config.sdp.registrationContactType,
        ...(config.sdp.verificationField ? { verificationField: config.sdp.verificationField } : {}),
      });
      id = created.id;
    } catch (err) {
      if (err instanceof SdpError && err.status === 409) {
        throw new PushError(
          `the SDP already has a disbursement named "${name}" that this ledger does not know about. ` +
            'if an earlier push was cut off, remove that disbursement in the SDP and push again',
        );
      }
      throw err;
    }
    state.markCreated(name, id);
  }

  await sdp.uploadInstructions(id, csv, `${name}.csv`);
  state.markUploaded(name, deps.now);

  const warnings: string[] = [];
  let instructionsDeleted = false;
  if (deps.deleteInstructions) {
    try {
      unlinkSync(path);
      instructionsDeleted = true;
    } catch {
      warnings.push(`the instructions were uploaded, but ${path} could not be deleted. remove it manually`);
    }
  }

  let status: string;
  try {
    status = (await sdp.getDisbursement(id)).status;
  } catch {
    status = 'unknown';
    warnings.push('the instructions were uploaded, but the SDP status could not be retrieved. check it in the SDP');
  }
  const transfers = state.transfersOf(name);

  return {
    name,
    disbursementId: id,
    status,
    payments: transfers.length,
    total: sumAmounts(
      transfers.map((t) => t.amount),
      config.amount.precision ?? 2,
    ),
    resumed,
    instructionsDeleted,
    warnings,
  };
}
