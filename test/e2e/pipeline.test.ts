import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../../src/main.js';
import { startMockSdp, type MockSdp } from './mock-sdp.js';

// these drive the real command line against a real, running mock sdp. they
// need a built copy of the mock: set MOCK_SDP_DIR to its folder
const mockDir = process.env['MOCK_SDP_DIR'];

const header = '_id,_submission_time,name,phone,dob,members\n';
const person = (id: number, phone: string, members = 2) =>
  `${id},2026-11-02T08:${String(id).padStart(2, '0')}:00,Person ${id},${phone},1990-04-12,${members}\n`;

// twelve people who pass, one repeat of the first and one bad number
const firstWave =
  header +
  Array.from({ length: 12 }, (_, i) => person(i + 1, `07${12000000 + i + 1}`, (i % 4) + 1)).join('') +
  person(13, `07${12000001}`) +
  person(14, '07123');

describe.skipIf(!mockDir)('the whole pipeline against the mock sdp', () => {
  let sdp: MockSdp;
  let dir: string;
  let configPath: string;
  let out: string[];
  let err: string[];

  beforeAll(async () => {
    sdp = await startMockSdp(mockDir as string);
  });

  afterAll(async () => {
    await sdp.stop();
  });

  const writeConfig = (baseUrl = sdp.url) =>
    writeFileSync(
      configPath,
      `
source: { type: csv, path: ${JSON.stringify(join(dir, 'registrations.csv'))} }
sdp:
  baseUrl: ${baseUrl}
  assetId: a1
  walletId: w1
  verificationField: DATE_OF_BIRTH
mapping: { name: name, phone: phone, verification: dob, householdSize: members }
defaultCountry: KE
amount: { rule: { type: per_household, base: "10", perMember: "5" }, cap: "25" }
state: ${JSON.stringify(join(dir, 'state.sqlite'))}
out: ${JSON.stringify(join(dir, 'out'))}
`,
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harambee-e2e-'));
    configPath = join(dir, 'harambee.yml');
    out = [];
    err = [];
    writeFileSync(join(dir, 'registrations.csv'), firstWave);
    writeConfig();
  });

  const io = {
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
  };

  const harambee = (key: string | undefined, ...args: string[]) =>
    run(['node', 'harambee', '--config', configPath, ...args], io, key ? { SDP_API_KEY: key } : {});

  const cli = (...args: string[]) => harambee(sdp.apiKey, ...args);

  // each test names its own batch, so the shared mock never sees a clash
  const batchName = () => `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  const disbursement = async (name: string) => {
    const { json } = await sdp.request('GET', '/disbursements?page_limit=100');
    return (json.data as { id: string; name: string; status: string; total_payments: number }[]).find(
      (d) => d.name === name,
    );
  };

  it('previews, filters and stages a batch, then removes its local instructions', async () => {
    const name = batchName();
    const instructions = join(dir, 'out', `${name}.instructions.csv`);
    writeFileSync(join(dir, 'registrations.csv'), firstWave.replace('\n2,2026-11-02', '\n2,2026-11-01'));

    expect(await cli('--json', 'prepare', '--name', name, '--since', '2026-11-02', '--dry-run')).toBe(0);
    expect(JSON.parse(out[0] ?? '')).toMatchObject({ read: 14, beforeSince: 1, staged: 11 });
    expect(existsSync(join(dir, 'state.sqlite'))).toBe(false);
    expect(existsSync(instructions)).toBe(false);

    out.length = 0;
    expect(await cli('prepare', '--name', name, '--since', '2026-11-02')).toBe(0);
    expect(existsSync(instructions)).toBe(true);
    out.length = 0;
    expect(await cli('status')).toBe(0);
    expect(out.join('\n')).toContain(`${name}: prepared, 11 people, 235.00 total`);

    out.length = 0;
    expect(await cli('push', '--name', name, '--delete-instructions')).toBe(0);
    expect(existsSync(instructions)).toBe(false);
    expect(await disbursement(name)).toMatchObject({ status: 'READY', total_payments: 11 });
    out.length = 0;
    expect(await cli('status')).toBe(0);
    expect(out.join('\n')).toContain(`${name}: pushed, 11 people, 235.00 total`);
    expect(await cli('report', '--name', name)).toBe(0);
  });

  it('takes registrations to staged payments, then to a report and a sample', async () => {
    const name = batchName();

    expect(await cli('prepare', '--name', name)).toBe(0);
    expect(out).toContain('Staged 12 transfers totalling 255.00.');
    expect(out).toContain('Rejected 2: invalid_phone 1, duplicate 1.');

    out.length = 0;
    expect(await cli('push', '--name', name)).toBe(0);
    expect(out[1]).toBe('Uploaded 12 payments totalling 255.00. Status: READY.');

    // the sdp now holds a ready disbursement with a payment per person, and nothing has moved
    const staged = await disbursement(name);
    expect(staged).toMatchObject({ status: 'READY', total_payments: 12 });
    const { json: before } = await sdp.request('GET', '/payments?page_limit=100');
    const mine = (before.data as { status: string; external_payment_id: string }[]).filter((p) =>
      Array.from({ length: 12 }, (_, i) => String(i + 1)).includes(p.external_payment_id),
    );
    expect(mine.length).toBeGreaterThanOrEqual(12);
    expect(mine.every((p) => p.status === 'READY')).toBe(true);

    // a person in the sdp starts it, then the network settles two payments as failed
    expect((await sdp.request('PATCH', `/disbursements/${staged?.id}/status`, { status: 'STARTED' })).status).toBe(200);
    out.length = 0;
    expect(await cli('sync', '--name', name)).toBe(0);
    expect(out[1]).toBe('Paid 0, failed 0, pending 12, canceled 0.');

    await sdp.request('POST', '/__mock/settle', { fail: ['3', '9'] });
    out.length = 0;
    expect(await cli('sync', '--name', name)).toBe(0);
    expect(out[1]).toBe('Paid 10, failed 2, pending 0, canceled 0.');

    out.length = 0;
    expect(await cli('status')).toBe(0);
    expect(out.join('\n')).toContain('paid 10, failed 2, pending 0, canceled 0');

    out.length = 0;
    expect(await cli('report', '--name', name)).toBe(0);
    const report = out.join('\n');
    expect(report).toContain('| Paid | 10 | 215.00 |');
    expect(report).toContain('| Failed | 2 | 40.00 |');
    expect(report).not.toMatch(/Person|0712|\+2547/);

    out.length = 0;
    expect(await cli('sample', '--name', name, '--seed', 'dec-5', '--percent', '25')).toBe(0);
    expect(out[0]).toBe('Sampled 3 of 10 paid people with seed "dec-5".');
    const sampled = readFileSync(join(dir, 'out', `${name}.sample.csv`), 'utf8');
    expect(sampled).not.toMatch(/\b(3|9),/);
  });

  it('never pays the same person twice across batches', async () => {
    const first = batchName();
    await cli('prepare', '--name', first);
    await cli('push', '--name', first);

    // a second registration drive: the same people again, someone new, and a repeat of person 5
    writeFileSync(
      join(dir, 'registrations.csv'),
      firstWave + person(15, '0712999001') + person(16, `07${12000005}`),
    );
    const second = batchName();
    out.length = 0;
    expect(await cli('prepare', '--name', second)).toBe(0);
    expect(out[0]).toBe('Read 16 submissions, 12 already staged in earlier batches.');
    expect(out[1]).toBe('Staged 1 transfers totalling 20.00.');
    expect(out.some((l) => l.startsWith('Rejected'))).toBe(true);

    expect(await cli('push', '--name', second)).toBe(0);
    expect((await disbursement(second))?.total_payments).toBe(1);
  });

  it('refuses to push a batch twice and leaves the sdp with one disbursement', async () => {
    const name = batchName();
    await cli('prepare', '--name', name);
    await cli('push', '--name', name);

    err.length = 0;
    expect(await cli('push', '--name', name)).toBe(1);
    expect(err[0]).toMatch(/already pushed as disbursement/);
    const { json } = await sdp.request('GET', '/disbursements?page_limit=100');
    expect((json.data as { name: string }[]).filter((d) => d.name === name)).toHaveLength(1);
  });

  it('lets a discarded batch be prepared and pushed again', async () => {
    const name = batchName();
    await cli('prepare', '--name', name);
    expect(await cli('discard', '--name', name)).toBe(0);
    expect(await disbursement(name)).toBeUndefined();

    expect(await cli('prepare', '--name', name)).toBe(0);
    expect(await cli('push', '--name', name), err.join('\n')).toBe(0);
    expect((await disbursement(name))?.status).toBe('READY');
  });

  it('explains a batch name the sdp already has', async () => {
    const name = batchName();
    await cli('prepare', '--name', name);
    await cli('push', '--name', name);

    // a fresh ledger knows nothing of the first push, as after losing the state file
    writeFileSync(join(dir, 'state.sqlite'), '');
    await cli('prepare', '--name', name);
    err.length = 0;
    expect(await cli('push', '--name', name)).toBe(1);
    expect(err[0]).toMatch(/already has a disbursement named/);
  });

  it('stops cleanly on a wrong api key and records nothing as pushed', async () => {
    const name = batchName();
    await cli('prepare', '--name', name);

    err.length = 0;
    expect(await harambee('SDP_wrong_key', 'push', '--name', name)).toBe(1);
    expect(err).toEqual(['error: the SDP rejected the API key']);
    expect(await disbursement(name)).toBeUndefined();

    expect(await cli('push', '--name', name)).toBe(0);
  });

  it('says so when the sdp cannot be reached', async () => {
    const name = batchName();
    await cli('prepare', '--name', name);
    writeConfig('http://127.0.0.1:1');

    err.length = 0;
    expect(await cli('push', '--name', name)).toBe(1);
    expect(err[0]).toMatch(/^error: cannot reach the SDP/);
  });
});
