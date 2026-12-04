import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepare } from '../src/commands/prepare.js';
import { sample, SampleError } from '../src/commands/sample.js';
import type { Config } from '../src/config.js';
import { State } from '../src/state.js';
import { crowd, listSource, now, registrations, testConfig } from './helpers.js';

let state: State;
let config: Config;
let out: string;

// twenty people staged, the first fifteen of them paid
beforeEach(async () => {
  out = mkdtempSync(join(tmpdir(), 'harambee-sample-'));
  state = State.open(':memory:');
  config = testConfig(out);
  await prepare({ config, source: listSource(crowd(20)), state, now }, 'Nov');
  state.transfersOf('Nov').forEach((t, i) => {
    state.recordPaymentStatus(t.submissionId, i < 15 ? 'PAID' : 'PENDING');
  });
});

afterEach(() => {
  state.close();
});

const pick = (opts: { seed: string; size?: number; percent?: number; excludePrevious?: boolean; by?: string }, name = 'Nov') =>
  sample({ state, config }, name, opts);

const ids = (path: string): string[] =>
  readFileSync(path, 'utf8').trim().split('\n').slice(1).map((l) => l.split(',')[0] as string);

describe('sample', () => {
  it('draws only from people who were paid', () => {
    const r = pick({ seed: 'x', size: 8 });
    expect(r).toMatchObject({ name: 'Nov', paid: 15, sampled: 8 });
    const paid = new Set(Array.from({ length: 15 }, (_, i) => `p${i + 1}`));
    expect(ids(r.path).every((id) => paid.has(id))).toBe(true);
    expect(new Set(ids(r.path)).size).toBe(8);
  });

  it('writes submission ids and amounts under a header, and no contacts', () => {
    const r = pick({ seed: 'x', size: 3 });
    const lines = readFileSync(r.path, 'utf8').trim().split('\n');
    expect(lines[0]).toBe('submission_id,amount');
    expect(lines.slice(1).every((l) => /^p\d+,20\.00$/.test(l))).toBe(true);
    expect(readFileSync(r.path, 'utf8')).not.toContain('07');
    expect(r.path).toBe(join(out, 'Nov.sample.csv'));
  });

  it('gives the same people for the same seed and different people for another', () => {
    const a = ids(pick({ seed: 'dec-5', size: 6 }).path);
    const again = ids(pick({ seed: 'dec-5', size: 6 }).path);
    expect(again).toEqual(a);

    const others = ['a', 'b', 'c', 'd', 'e'].map((seed) => ids(pick({ seed, size: 6 }).path).join(','));
    expect(new Set(others).size).toBeGreaterThan(1);
  });

  it('takes a percentage, rounded up', () => {
    expect(pick({ seed: 'x', percent: 10 }).sampled).toBe(2);
    expect(pick({ seed: 'x', percent: 100 }).sampled).toBe(15);
  });

  it('takes everyone when asked for more than there are', () => {
    expect(pick({ seed: 'x', size: 99 }).sampled).toBe(15);
  });
});

describe('sample refuses', () => {
  it('a batch that does not exist', () => {
    expect(() => pick({ seed: 'x', size: 1 }, 'Nope')).toThrow(/no batch named "Nope"/);
  });

  it('a batch where nobody is paid yet, and writes nothing', async () => {
    await prepare({ config, source: listSource(registrations), state, now }, 'Fresh');
    expect(() => pick({ seed: 'x', size: 1 }, 'Fresh')).toThrow(/run sync first/);
    expect(existsSync(join(out, 'Fresh.sample.csv'))).toBe(false);
  });

  it('unclear or bad sizes', () => {
    expect(() => pick({ seed: 'x' })).toThrow(SampleError);
    expect(() => pick({ seed: 'x', size: 1, percent: 10 })).toThrow(/either size or percent/);
    expect(() => pick({ seed: 'x', size: -1 })).toThrow(SampleError);
    expect(() => pick({ seed: 'x', percent: 0 })).toThrow(SampleError);
  });
});

describe('sample - exclude previous', () => {
  it('records sampled ids in the ledger', () => {
    const r = pick({ seed: 'run1', size: 5 });
    const recorded = state.sampledIds('Nov');
    expect(recorded).toHaveLength(5);
    expect(ids(r.path).every((id) => recorded.includes(id))).toBe(true);
  });

  it('skips previously sampled people when --exclude-previous is set', () => {
    const first = ids(pick({ seed: 'run1', size: 5 }).path);
    const second = ids(pick({ seed: 'run2', size: 5, excludePrevious: true }).path);
    const overlap = second.filter((id) => first.includes(id));
    expect(overlap).toHaveLength(0);
  });

  it('a donor can re-run with the same seed and exclusions to verify the sample', () => {
    pick({ seed: 'run1', size: 5 });
    const a = ids(pick({ seed: 'run2', size: 5, excludePrevious: true }).path);
    const b = ids(pick({ seed: 'run2', size: 5, excludePrevious: true }).path);
    expect(a).toEqual(b);
  });

  it('without the flag, previous samples are not excluded', () => {
    pick({ seed: 'run1', size: 5 });
    const second = ids(pick({ seed: 'run2', size: 5 }).path);
    // second sample CAN overlap with first (no guarantee of no overlap)
    expect(second).toHaveLength(5);
  });
});

describe('sample - stratified (--by)', () => {
  let groupState: State;
  let groupConfig: Config;
  let groupOut: string;

  beforeEach(async () => {
    groupOut = mkdtempSync(join(tmpdir(), 'harambee-strat-'));
    groupState = State.open(':memory:');
    // config with mapping.group so the district field is stored
    groupConfig = testConfig(groupOut);
    // override with group mapping by rebuilding the config manually
    const { parseConfig } = await import('../src/config.js');
    groupConfig = parseConfig(
      `
source: { type: csv, path: ./unused.csv }
sdp:
  baseUrl: http://localhost:8000
  assetId: a1
  walletId: w1
mapping: { name: name, phone: phone, group: district }
defaultCountry: KE
amount: { rule: { type: flat, amount: "20.00" } }
out: ${JSON.stringify(groupOut)}
`,
      { SDP_API_KEY: 'k' },
    );
    // ten people in north, ten in south
    const { sub } = await import('./helpers.js');
    const submissions = [
      ...Array.from({ length: 10 }, (_, i) =>
        sub(`n${i + 1}`, i + 1, { name: `North ${i + 1}`, phone: `071${1000000 + i}`, district: 'north' }),
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        sub(`s${i + 1}`, i + 11, { name: `South ${i + 1}`, phone: `072${1000000 + i}`, district: 'south' }),
      ),
    ];
    await prepare({ config: groupConfig, source: listSource(submissions), state: groupState, now }, 'Feb');
    groupState.transfersOf('Feb').forEach((t) => groupState.recordPaymentStatus(t.submissionId, 'PAID'));
  });

  afterEach(() => {
    groupState.close();
  });

  const pickStratified = (opts: { seed: string; size?: number; percent?: number; by?: string }) =>
    sample({ state: groupState, config: groupConfig }, 'Feb', opts);

  it('covers every group and writes a group column', () => {
    const r = pickStratified({ seed: 'x', size: 2, by: 'district' });
    const lines = readFileSync(r.path, 'utf8').trim().split('\n');
    expect(lines[0]).toBe('submission_id,amount,group');
    const north = lines.slice(1).filter((l) => l.endsWith(',north'));
    const south = lines.slice(1).filter((l) => l.endsWith(',south'));
    expect(north).toHaveLength(2);
    expect(south).toHaveLength(2);
    expect(r.sampled).toBe(4);
    expect(r.stratified).toBe(true);
  });

  it('is deterministic for the same seed', () => {
    const a = readFileSync(pickStratified({ seed: 'z', size: 3, by: 'district' }).path, 'utf8');
    const b = readFileSync(pickStratified({ seed: 'z', size: 3, by: 'district' }).path, 'utf8');
    expect(a).toBe(b);
  });
});
