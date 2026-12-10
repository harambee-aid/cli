import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { State } from '../src/state.js';

let dir: string;
let configPath: string;
let outLines: string[];
let errLines: string[];

const io = {
  out: (line: string) => outLines.push(line),
  err: (line: string) => errLines.push(line),
};

const env = { SDP_API_KEY: 'SDP_test' };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harambee-cli-'));
  outLines = [];
  errLines = [];

  writeFileSync(
    join(dir, 'registrations.csv'),
    '_id,_submission_time,name,phone,dob,members\n' +
      '1,2026-11-02T08:30:00,Amina,0712 345 678,1990-04-12,4\n' +
      '2,2026-11-02T09:10:00,Amina again,+254712345678,1990-04-12,4\n' +
      '3,2026-11-02T09:40:00,Brian,call me,1985-01-30,2\n' +
      '4,2026-11-02T10:05:00,Chidi,0712 345 679,1988-07-21,3\n',
  );

  configPath = join(dir, 'harambee.yml');
  writeFileSync(
    configPath,
    `
source: { type: csv, path: ${JSON.stringify(join(dir, 'registrations.csv'))} }
sdp:
  baseUrl: http://localhost:8000
  assetId: a1
  walletId: w1
  verificationField: DATE_OF_BIRTH
mapping: { name: name, phone: phone, verification: dob, householdSize: members }
defaultCountry: KE
amount: { rule: { type: per_household, base: "10", perMember: "5" } }
state: ${JSON.stringify(join(dir, 'state.sqlite'))}
out: ${JSON.stringify(join(dir, 'out'))}
`,
  );
});

const cli = (...args: string[]) => run(['node', 'harambee', '--config', configPath, ...args], io, env);

it('reports batch totals at the configured precision', async () => {
  const config = readFileSync(configPath, 'utf8').replace(
    'amount: { rule: { type: per_household, base: "10", perMember: "5" } }',
    'amount: { rule: { type: flat, amount: "0.001" }, precision: 3 }',
  );
  writeFileSync(configPath, config);
  expect(await cli('prepare', '--name', 'Precise')).toBe(0);
  outLines.length = 0;
  expect(await cli('status')).toBe(0);
  expect(outLines[0]).toContain('2 people, 0.002 total');
});

it('reports paid and canceled ledger outcomes separately', async () => {
  expect(await cli('prepare', '--name', 'Outcomes')).toBe(0);
  const state = State.open(join(dir, 'state.sqlite'));
  state.recordPaymentStatus('1', 'PAID');
  state.recordPaymentStatus('4', 'CANCELED');
  state.close();
  outLines.length = 0;
  expect(await cli('status')).toBe(0);
  expect(outLines[0]).toContain('paid 1, failed 0, pending 0, canceled 1');
});

describe('prepare dry run', () => {
  it('does not create a ledger or output files', async () => {
    expect(await cli('prepare', '--name', 'Preview', '--dry-run')).toBe(0);
    expect(existsSync(join(dir, 'state.sqlite'))).toBe(false);
    expect(existsSync(join(dir, 'out'))).toBe(false);
  });

  it('reads existing staged people without changing the ledger', async () => {
    expect(await cli('prepare', '--name', 'First')).toBe(0);
    const ledgerPath = join(dir, 'state.sqlite');
    const before = readFileSync(ledgerPath);
    const registrations = join(dir, 'registrations.csv');
    writeFileSync(registrations, readFileSync(registrations, 'utf8') +
      '5,2026-11-02T10:10:00,New,0712345680,1988-07-21,2\n');
    outLines.length = 0;
    expect(await cli('prepare', '--name', 'Preview', '--dry-run')).toBe(0);
    expect(outLines[0]).toContain('2 already staged in earlier batches');
    expect(readFileSync(ledgerPath)).toEqual(before);
    expect(existsSync(join(dir, 'out', 'Preview.instructions.csv'))).toBe(false);
  });
});

interface Request {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

// a stand-in for the sdp that answers only what push needs
function fakeSdp(opts: { uploadStatus?: number; uploadErrors?: Record<string, string> } = {}) {
  const requests: Request[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    requests.push({
      method,
      path: url.pathname,
      authorization: new Headers(init.headers).get('authorization'),
      body: init.body,
    });
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    if (method === 'POST' && url.pathname === '/disbursements') {
      return reply({ id: 'd-1', name: 'Nov', status: 'DRAFT' }, 201);
    }
    if (method === 'POST' && url.pathname === '/disbursements/d-1/instructions') {
      return opts.uploadStatus === 400
        ? reply(
            {
              error: 'could not parse csv file',
              extras: opts.uploadErrors ?? { 'line 2 - phone': 'invalid phone format. Correct format: +380445555555' },
            },
            400,
          )
        : reply({ message: 'File uploaded successfully' }, 201);
    }
    if (method === 'GET' && url.pathname === '/disbursements/d-1') {
      return reply({ id: 'd-1', name: 'Nov', status: 'READY' });
    }
    if (method === 'GET' && url.pathname === '/payments') {
      const row = (id: string, status: string, amount: string) => ({
        id: `pay-${id}`,
        status,
        amount,
        external_payment_id: id,
        disbursement: { id: 'd-1' },
      });
      return reply({
        pagination: { pages: 1, total: 2 },
        data: [row('1', 'SUCCESS', '30.00'), row('4', 'PENDING', '25.00')],
      });
    }
    if (method === 'PATCH' && url.pathname.endsWith('/data/validation_statuses/')) {
      return reply({ detail: 'ok' });
    }
    return reply({ error: 'Not found' }, 404);
  };
  return { requests, fetchImpl };
}

describe('harambee prepare', () => {
  it('reads the registrations and reports what it staged', async () => {
    expect(await cli('prepare', '--name', 'Nov')).toBe(0);
    expect(outLines).toEqual([
      'Read 4 submissions, 0 already staged in earlier batches.',
      'Staged 2 transfers totalling 55.00.',
      'Rejected 2: invalid_phone 1, duplicate 1.',
      `Instructions: ${join(dir, 'out', 'Nov.instructions.csv')}`,
      `Review: ${join(dir, 'out', 'Nov.review.csv')}`,
      'Next: check the review file, then run: harambee push --name Nov',
    ]);
    expect(errLines).toEqual([]);
    expect(existsSync(join(dir, 'state.sqlite'))).toBe(true);
  });

  it('remembers what it staged between runs', async () => {
    await cli('prepare', '--name', 'Nov');
    outLines = [];
    expect(await cli('prepare', '--name', 'Dec')).toBe(1);
    expect(errLines[0]).toMatch(/^error: nothing to stage/);
  });

  it('will not reuse a batch name', async () => {
    await cli('prepare', '--name', 'Nov');
    errLines = [];
    expect(await cli('prepare', '--name', 'Nov')).toBe(1);
    expect(errLines).toEqual(['error: a batch named "Nov" already exists']);
  });

  it('filters submissions from the start of --since in UTC and reports the skipped count', async () => {
    expect(await cli('prepare', '--name', 'Nov', '--since', '2026-11-02')).toBe(0);
    expect(outLines[0]).toBe('Read 4 submissions, 0 before --since, 0 already staged in earlier batches.');
  });

  it('rejects an invalid --since date', async () => {
    expect(await cli('prepare', '--name', 'Nov', '--since', '2026-02-30')).toBe(1);
    expect(errLines).toEqual(['error: --since must be a real date in YYYY-MM-DD format']);
  });
});

describe('harambee prepare at the platform limit of 10,000 payments', () => {
  // n invented people with distinct phone numbers, all of whom pass the checks
  const writeRegistrations = (n: number) =>
    writeFileSync(
      join(dir, 'registrations.csv'),
      '_id,_submission_time,name,phone,dob,members\n' +
        Array.from({ length: n }, (_, i) => `${i + 1},2026-11-02T08:30:00,Person ${i + 1},07${12000000 + i},1990-04-12,2\n`).join(''),
    );

  it('refuses 10,001 payments and leaves no batch and no files behind', async () => {
    writeRegistrations(10_001);
    expect(await cli('prepare', '--name', 'Big')).toBe(1);
    expect(errLines).toEqual([
      'error: the platform takes at most 10000 payments in one disbursement and this batch has 10001',
    ]);
    expect(outLines).toEqual([]);
    const state = State.open(join(dir, 'state.sqlite'));
    expect(state.listBatches()).toEqual([]);
    expect(state.stagedIds().size).toBe(0);
    state.close();
    expect(existsSync(join(dir, 'out'))).toBe(false);
  });

  it('stages exactly 10,000 payments', async () => {
    writeRegistrations(10_000);
    expect(await cli('prepare', '--name', 'Big')).toBe(0);
    expect(errLines).toEqual([]);
    expect(outLines[1]).toBe('Staged 10000 transfers totalling 200000.00.');
    const state = State.open(join(dir, 'state.sqlite'));
    expect(state.transfersOf('Big')).toHaveLength(10_000);
    state.close();
    const instructions = readFileSync(join(dir, 'out', 'Big.instructions.csv'), 'utf8');
    expect(instructions.trimEnd().split('\n')).toHaveLength(10_001);
    expect(existsSync(join(dir, 'out', 'Big.review.csv'))).toBe(true);
  });
});

describe('errors and help', () => {
  it('names a config file it cannot read', async () => {
    const code = await run(['node', 'harambee', '--config', join(dir, 'nope.yml'), 'prepare', '-n', 'x'], io, env);
    expect(code).toBe(1);
    expect(errLines[0]).toMatch(/^error: cannot read config/);
  });

  it('names a missing environment variable', async () => {
    const code = await run(['node', 'harambee', '--config', configPath, 'prepare', '-n', 'x'], io, {});
    expect(code).toBe(1);
    expect(errLines).toEqual(['error: missing environment variables: SDP_API_KEY']);
  });

  it('asks for a batch name', async () => {
    expect(await cli('prepare')).toBe(1);
    expect(errLines.join('\n')).toMatch(/required option '-n, --name <name>'/);
  });

  it('rejects an unknown command', async () => {
    expect(await cli('zip')).toBe(1);
    expect(errLines.join('\n')).toMatch(/unknown command 'zip'/);
  });

  it('prints its version', async () => {
    expect(await cli('--version')).toBe(0);
    expect(outLines).toEqual([expect.stringMatching(/^\d+\.\d+\.\d+/)]);
  });

  it('prints help and exits cleanly', async () => {
    expect(await cli('--help')).toBe(0);
    expect(outLines.join('\n')).toMatch(/prepare/);
  });
});

describe('harambee push', () => {
  it('stages the prepared batch and says nothing was paid', async () => {
    await cli('prepare', '--name', 'Nov');
    outLines = [];
    const sdp = fakeSdp();

    const code = await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: sdp.fetchImpl,
    });

    expect(code).toBe(0);
    expect(outLines).toEqual([
      'Created disbursement "Nov" in the SDP (d-1).',
      'Uploaded 2 payments totalling 55.00. Status: READY.',
      'Nothing has been paid. Start the disbursement in the SDP when you are ready to pay.',
    ]);
    expect(sdp.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /disbursements',
      'POST /disbursements/d-1/instructions',
      'GET /disbursements/d-1',
    ]);
    expect(sdp.requests.every((r) => r.authorization === 'Bearer SDP_test')).toBe(true);
    expect(sdp.requests.some((r) => /start/i.test(r.path))).toBe(false);
  });

  it('prints the platform line errors when it rejects the file', async () => {
    await cli('prepare', '--name', 'Nov');
    errLines = [];
    const sdp = fakeSdp({ uploadStatus: 400 });

    const code = await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: sdp.fetchImpl,
    });

    expect(code).toBe(1);
    expect(errLines).toEqual([
      'error: could not parse csv file',
      '  line 2 - phone: invalid phone format. Correct format: +380445555555',
    ]);
  });

  it('shows only the first 20 platform errors and says how many more there are', async () => {
    await cli('prepare', '--name', 'Nov');
    errLines = [];
    const uploadErrors = Object.fromEntries(
      Array.from({ length: 23 }, (_, i) => [`line ${i + 2} - phone`, 'invalid phone format']),
    );

    const code = await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp({ uploadStatus: 400, uploadErrors }).fetchImpl,
    });

    expect(code).toBe(1);
    expect(errLines).toHaveLength(22);
    expect(errLines[1]).toBe('  line 2 - phone: invalid phone format');
    expect(errLines[21]).toBe('  and 3 more');
  });

  it('resumes after a rejected upload without creating a second disbursement', async () => {
    await cli('prepare', '--name', 'Nov');
    await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp({ uploadStatus: 400 }).fetchImpl,
    });
    outLines = [];
    const retry = fakeSdp();

    const code = await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: retry.fetchImpl,
    });

    expect(code).toBe(0);
    expect(outLines[0]).toBe('Resumed the earlier push of "Nov" (disbursement d-1).');
    expect(retry.requests.some((r) => r.method === 'POST' && r.path === '/disbursements')).toBe(false);
  });

  it('says so when the api key is wrong, and lets the push be tried again', async () => {
    await cli('prepare', '--name', 'Nov');
    errLines = [];
    const rejecting: typeof fetch = async () => new Response('{}', { status: 401 });

    const code = await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: rejecting,
    });
    expect(code).toBe(1);
    expect(errLines).toEqual(['error: the SDP rejected the API key']);

    outLines = [];
    const retry = await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    expect(retry).toBe(0);
    expect(outLines[0]).toBe('Created disbursement "Nov" in the SDP (d-1).');
  });

  it('asks for a prepared batch', async () => {
    expect(await cli('push', '--name', 'Nope')).toBe(1);
    expect(errLines).toEqual(['error: no batch named "Nope". run prepare first']);
  });
});

describe('harambee discard', () => {
  it('frees a prepared batch so it can be prepared again', async () => {
    await cli('prepare', '--name', 'Nov');
    outLines = [];
    expect(await cli('discard', '--name', 'Nov')).toBe(0);
    expect(outLines).toEqual(['Discarded "Nov". 2 people can be prepared again.']);
    expect(await cli('prepare', '--name', 'Nov')).toBe(0);
  });

  it('refuses a batch the sdp already has', async () => {
    await cli('prepare', '--name', 'Nov');
    errLines = [];
    await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    expect(await cli('discard', '--name', 'Nov')).toBe(1);
    expect(errLines[0]).toMatch(/already has disbursement d-1/);
  });
});

describe('harambee sync', () => {
  const stageAndPush = async () => {
    await cli('prepare', '--name', 'Nov');
    await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    outLines = [];
    errLines = [];
  };

  it('reports where the payments stand', async () => {
    await stageAndPush();
    const code = await run(['node', 'harambee', '--config', configPath, 'sync', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    expect(code).toBe(0);
    expect(outLines).toEqual([
      'Synced "Nov" (disbursement d-1).',
      'Paid 1, failed 0, pending 1, canceled 0.',
    ]);
  });

  it('refuses to write back to kobo when the source is a csv file', async () => {
    await stageAndPush();
    const code = await run(
      ['node', 'harambee', '--config', configPath, 'sync', '--name', 'Nov', '--write-back'],
      io,
      env,
      { fetchImpl: fakeSdp().fetchImpl },
    );
    expect(code).toBe(1);
    expect(errLines).toEqual(['error: writing back needs a kobo source']);
  });

  it('marks the submissions in kobo when asked', async () => {
    await stageAndPush();
    const koboConfig = join(dir, 'kobo.yml');
    const original = readFileSync(configPath, 'utf8');
    writeFileSync(
      koboConfig,
      original.replace(/^source: .*$/m, 'source: { type: kobo, server: "https://kf.kobotoolbox.org", assetUid: abc }'),
    );
    const sdp = fakeSdp();

    const code = await run(
      ['node', 'harambee', '--config', koboConfig, 'sync', '--name', 'Nov', '--write-back'],
      io,
      { ...env, KOBO_TOKEN: 'kobo-token' },
      { fetchImpl: sdp.fetchImpl },
    );

    expect(code).toBe(0);
    expect(outLines.at(-1)).toBe('Kobo: 1 approved, 0 on hold, 2 not approved.');
    const patches = sdp.requests.filter((r) => r.method === 'PATCH');
    expect(patches.map((r) => r.authorization)).toEqual(['Token kobo-token', 'Token kobo-token']);
  });

  it('asks for a pushed batch', async () => {
    await cli('prepare', '--name', 'Nov');
    errLines = [];
    const code = await run(['node', 'harambee', '--config', configPath, 'sync', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    expect(code).toBe(1);
    expect(errLines).toEqual(['error: batch "Nov" has not been pushed yet']);
  });
});

describe('harambee report and sample', () => {
  const paid = async () => {
    await cli('prepare', '--name', 'Nov');
    await run(['node', 'harambee', '--config', configPath, 'push', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    await run(['node', 'harambee', '--config', configPath, 'sync', '--name', 'Nov'], io, env, {
      fetchImpl: fakeSdp().fetchImpl,
    });
    outLines = [];
    errLines = [];
  };

  it('prints a report with the totals', async () => {
    await paid();
    expect(await cli('report', '--name', 'Nov')).toBe(0);
    const text = outLines.join('\n');
    expect(text).toContain('# Reconciliation: Nov');
    expect(text).toContain('| Paid | 1 | 30.00 |');
    expect(text).toContain('| Staged, not yet started | 0 | 0.00 |');
    expect(text).toContain('| Pending | 1 | 25.00 |');
  });

  it('prints csv, or writes to a file', async () => {
    await paid();
    expect(await cli('report', '--name', 'Nov', '--format', 'csv')).toBe(0);
    expect(outLines.join('\n')).toMatch(/^submission_id,status,amount,reason,detail\n1,paid,30.00,,\n4,pending,25.00,,\n/);

    outLines = [];
    const file = join(dir, 'nov-report.md');
    expect(await cli('report', '--name', 'Nov', '--output', file)).toBe(0);
    expect(outLines).toEqual([`Wrote ${file}`, expect.stringMatching(/^SHA-256: [0-9a-f]{64}$/)]);
    expect(readFileSync(file, 'utf8')).toContain('# Reconciliation: Nov');

    const hash = outLines[1]!.replace('SHA-256: ', '');
    outLines = [];
    expect(await run(['node', 'harambee', 'report', '--verify', file, '--checksum', hash], io, {})).toBe(0);
    expect(outLines).toEqual(['yes']);

    writeFileSync(file, readFileSync(file, 'utf8').replace('30.00', '35.00'));
    outLines = [];
    expect(await run(['node', 'harambee', 'report', '--verify', file, '--checksum', hash], io, {})).toBe(0);
    expect(outLines).toEqual(['no']);
  });

  it('refuses incomplete verify flags or a missing file', async () => {
    const file = join(dir, 'nov-report.md');
    expect(await cli('report', '--verify', file)).toBe(1);
    expect(errLines).toEqual(['error: give both --verify <file> and --checksum <hash>']);

    errLines = [];
    expect(await cli('report', '--verify', file, '--checksum', 'a'.repeat(64))).toBe(1);
    expect(errLines).toEqual([`error: cannot read ${file}`]);
  });

  it('refuses an unknown format or batch', async () => {
    await paid();
    expect(await cli('report', '--name', 'Nov', '--format', 'xml')).toBe(1);
    expect(errLines).toEqual(['error: the format must be markdown or csv']);
    errLines = [];
    expect(await cli('report', '--name', 'Nope')).toBe(1);
    expect(errLines).toEqual(['error: no batch named "Nope"']);
  });

  it('picks paid people for monitoring', async () => {
    await paid();
    expect(await cli('sample', '--name', 'Nov', '--seed', 'dec-5', '--size', '1')).toBe(0);
    expect(outLines).toEqual([
      'Sampled 1 of 1 paid people with seed "dec-5".',
      `List: ${join(dir, 'out', 'Nov.sample.csv')}`,
    ]);
    expect(readFileSync(join(dir, 'out', 'Nov.sample.csv'), 'utf8')).toBe('submission_id,amount\n1,30.00\n');
  });

  it('wants a seed, a size or percent, and sensible numbers', async () => {
    await paid();
    expect(await cli('sample', '--name', 'Nov', '--size', '1')).toBe(1);
    expect(errLines.join('\n')).toMatch(/required option '-s, --seed <text>'/);

    errLines = [];
    expect(await cli('sample', '--name', 'Nov', '--seed', 'x')).toBe(1);
    expect(errLines).toEqual(['error: give either size or percent']);

    errLines = [];
    expect(await cli('sample', '--name', 'Nov', '--seed', 'x', '--size', 'many')).toBe(1);
    expect(errLines).toEqual(['error: "many" is not a number']);
  });
});
