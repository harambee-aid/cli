import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sampleIds, stratifiedSampleIds } from '@harambee-aid/core';
import type { Config } from '../config.js';
import type { State } from '../state.js';

export class SampleError extends Error {
  override name = 'SampleError';
}

export interface SampleOptions {
  seed: string;
  size?: number;
  percent?: number;
  excludePrevious?: boolean;
  by?: string;
}

export interface SampleResult {
  name: string;
  paid: number;
  sampled: number;
  path: string;
  stratified?: boolean;
}

// picks paid people to check on after the money has moved. the same seed gives the
// same people, so a donor can re-run it. the file lists submission ids only: staff
// look the contacts up in their own records
export function sample(
  deps: { state: State; config: Config },
  name: string,
  opts: SampleOptions,
): SampleResult {
  const { state, config } = deps;
  if (!state.getBatch(name)) throw new SampleError(`no batch named "${name}"`);

  const paid = state.transfersOf(name).filter((t) => t.paymentStatus === 'PAID');
  if (paid.length === 0) {
    throw new SampleError(`nobody in "${name}" is marked paid yet. run sync first`);
  }

  const exclude = opts.excludePrevious ? state.sampledIds(name, opts.seed) : [];
  const coreOpts = {
    seed: opts.seed,
    ...(opts.size !== undefined ? { size: opts.size } : {}),
    ...(opts.percent !== undefined ? { percent: opts.percent } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
  };

  let ids: string[];
  let stratified = false;
  try {
    if (opts.by !== undefined) {
      const groups = state.groupsOf(name);
      const groupNames = Object.keys(groups);
      if (groupNames.length === 0) {
        throw new SampleError(
          `no paid submissions have a group stored. make sure the config has mapping.group set`,
        );
      }
      ids = stratifiedSampleIds(groups, coreOpts);
      stratified = true;
    } else {
      ids = sampleIds(paid.map((t) => t.submissionId), coreOpts);
    }
  } catch (err) {
    if (err instanceof RangeError) throw new SampleError(err.message);
    throw err;
  }

  const sampleName = `${opts.seed}`;
  state.recordSample(name, sampleName, ids);

  const amount = new Map(paid.map((t) => [t.submissionId, t.amount]));
  const group = new Map(
    paid.filter((t) => t.groupName !== null).map((t) => [t.submissionId, t.groupName as string]),
  );

  const hasGroups = stratified || group.size > 0;
  const header = hasGroups ? 'submission_id,amount,group' : 'submission_id,amount';
  const rows = ids.map((id) =>
    hasGroups
      ? `${id},${amount.get(id) ?? ''},${group.get(id) ?? ''}`
      : `${id},${amount.get(id) ?? ''}`,
  );

  mkdirSync(config.out, { recursive: true });
  const path = join(config.out, `${name}.sample.csv`);
  writeFileSync(path, `${[header, ...rows].join('\n')}\n`);
  return { name, paid: paid.length, sampled: ids.length, path, ...(stratified ? { stratified } : {}) };
}
