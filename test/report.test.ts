import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepare } from '../src/commands/prepare.js';
import { report, ReportError } from '../src/commands/report.js';
import type { Config } from '../src/config.js';
import { State } from '../src/state.js';
import { listSource, now, registrations, testConfig } from './helpers.js';

let state: State;
let config: Config;

// s1 and s4 are staged, s2 and s3 were rejected
beforeEach(async () => {
  state = State.open(':memory:');
  config = testConfig(mkdtempSync(join(tmpdir(), 'harambee-report-')));
  await prepare({ config, source: listSource(registrations), state, now }, 'Nov');
});

afterEach(() => {
  state.close();
});

const deps = () => ({ state, config });

describe('report', () => {
  it('shows a batch that has only been staged', () => {
    const md = report(deps(), 'Nov');
    expect(md).toContain('# Reconciliation: Nov');
    expect(md).toContain('| Requested | 2 | 55.00 |');
    expect(md).toContain('| Staged, not yet started | 2 | 55.00 |');
    expect(md).toContain('| Paid | 0 | 0.00 |');
  });

  it('splits the money by what the payments did', () => {
    state.recordPaymentStatus('s1', 'PAID');
    state.recordPaymentStatus('s4', 'FAILED');
    const md = report(deps(), 'Nov');
    expect(md).toContain('| Paid | 1 | 30.00 |');
    expect(md).toContain('| Failed | 1 | 25.00 |');
    expect(md).toContain('| Staged, not yet started | 0 | 0.00 |');
  });

  it('lists why people were left out', () => {
    const md = report(deps(), 'Nov');
    expect(md).toContain('| Invalid phone number | 1 |');
    expect(md).toContain('| s2 | Duplicate registration | same phone as s1 |');
  });

  it('can write the rows as csv', () => {
    state.recordPaymentStatus('s1', 'PAID');
    const rows = parse(report(deps(), 'Nov', { format: 'csv' }), { columns: true }) as Record<string, string>[];
    expect(rows.map((r) => `${r['submission_id']}:${r['status']}:${r['amount']}`)).toEqual([
      's1:paid:30.00',
      's4:staged:25.00',
      's2:rejected:',
      's3:rejected:',
    ]);
  });

  it('holds no names, phone numbers or birth dates', () => {
    state.recordPaymentStatus('s1', 'PAID');
    for (const format of ['markdown', 'csv'] as const) {
      const text = report(deps(), 'Nov', { format });
      for (const secret of ['Person', '254712345678', '0712', '1990-04-12', 'call me']) {
        expect(text).not.toContain(secret);
      }
    }
  });

  it('refuses a batch that does not exist', () => {
    expect(() => report(deps(), 'Nope')).toThrow(/no batch named "Nope"/);
  });

  it('refuses a rejection code it does not know', () => {
    state.saveBatch(
      { name: 'Odd', createdAt: now, transfers: [], rejections: [{ submissionId: 'x', code: 'weird' }] },
      'h',
    );
    expect(() => report(deps(), 'Odd')).toThrow(ReportError);
  });
});

describe('report - json format', () => {
  it('returns parseable json with the batch name', () => {
    const json = JSON.parse(report(deps(), 'Nov', { format: 'json' })) as { name: string };
    expect(json.name).toBe('Nov');
  });

  it('holds no names or contacts in json output', () => {
    const text = report(deps(), 'Nov', { format: 'json' });
    for (const secret of ['Person', '254712345678', '1990-04-12']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('report - html format', () => {
  it('returns an html document with the batch name', () => {
    const html = report(deps(), 'Nov', { format: 'html' });
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Nov');
  });

  it('holds no names or contacts in html output', () => {
    const html = report(deps(), 'Nov', { format: 'html' });
    for (const secret of ['Person', '254712345678', '1990-04-12']) {
      expect(html).not.toContain(secret);
    }
  });

  it('translates the html report when a locale is given', () => {
    const html = report(deps(), 'Nov', { format: 'html', locale: 'sw' });
    expect(html).toContain('Upatanisho');
    expect(html).toContain('lang="sw"');
  });
});

describe('report - locale option', () => {
  it('translates the markdown report when a locale is given', () => {
    const md = report(deps(), 'Nov', { locale: 'fr' });
    expect(md).toContain('Réconciliation');
  });

});
