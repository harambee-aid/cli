import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SdpError, type NewDisbursement } from '@harambee-aid/connectors';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepare } from '../src/commands/prepare.js';
import { push, PushError, type Staging } from '../src/commands/push.js';
import type { Config } from '../src/config.js';
import { State } from '../src/state.js';
import { listSource, now, registrations, testConfig } from './helpers.js';

let out: string;
let state: State;
let config: Config;

beforeEach(async () => {
  out = mkdtempSync(join(tmpdir(), 'harambee-push-'));
  state = State.open(':memory:');
  config = testConfig(out);
  await prepare({ config, source: listSource(registrations), state, now }, 'Nov');
});

afterEach(() => {
  state.close();
});

function fakeSdp(overrides: Partial<Staging> = {}) {
  const calls = {
    create: [] as NewDisbursement[],
    upload: [] as { id: string; csv: string; fileName: string | undefined }[],
  };
  const sdp: Staging = {
    async createDisbursement(input) {
      calls.create.push(input);
      return { id: 'd-1', name: input.name, status: 'DRAFT' };
    },
    async uploadInstructions(id, csv, fileName) {
      calls.upload.push({ id, csv, fileName });
    },
    async getDisbursement(id) {
      return { id, name: 'Nov', status: 'READY' };
    },
    ...overrides,
  };
  return { sdp, calls };
}

const go = (sdp: Staging, name = 'Nov') => push({ config, state, sdp, now }, name);

describe('push', () => {
  it('creates the disbursement and uploads exactly the prepared file', async () => {
    const { sdp, calls } = fakeSdp();
    const r = await go(sdp);

    expect(calls.create).toEqual([
      {
        name: 'Nov',
        assetId: 'a1',
        walletId: 'w1',
        contactType: 'PHONE_NUMBER',
        verificationField: 'DATE_OF_BIRTH',
      },
    ]);
    expect(calls.upload).toEqual([
      {
        id: 'd-1',
        csv: readFileSync(join(out, 'Nov.instructions.csv'), 'utf8'),
        fileName: 'Nov.csv',
      },
    ]);
    expect(r).toEqual({
      name: 'Nov',
      disbursementId: 'd-1',
      status: 'READY',
      payments: 2,
      total: '55.00',
      resumed: false,
      instructionsDeleted: false,
      warnings: [],
    });
  });

  it('records the push in the ledger', async () => {
    await go(fakeSdp().sdp);
    expect(state.getBatch('Nov')).toMatchObject({
      disbursementId: 'd-1',
      pushedAt: '2026-12-01T10:00:00.000Z',
    });
  });

  it('records the upload and warns when the follow-up status request fails', async () => {
    const { sdp } = fakeSdp({
      async getDisbursement() { throw new SdpError('unavailable', 503); },
    });
    const result = await push({ config, state, sdp, now, deleteInstructions: true }, 'Nov');
    expect(result).toMatchObject({ status: 'unknown', instructionsDeleted: true });
    expect(result.warnings).toEqual([expect.stringContaining('instructions were uploaded')]);
    expect(state.getBatch('Nov')?.pushedAt).not.toBeNull();
    expect(existsSync(join(out, 'Nov.instructions.csv'))).toBe(false);
  });

  it('warns when the uploaded instructions cannot be deleted', async () => {
    const { sdp } = fakeSdp({
      async uploadInstructions() { unlinkSync(join(out, 'Nov.instructions.csv')); },
    });
    const result = await push({ config, state, sdp, now, deleteInstructions: true }, 'Nov');
    expect(result.instructionsDeleted).toBe(false);
    expect(result.warnings).toEqual([expect.stringContaining('could not be deleted')]);
    expect(state.getBatch('Nov')?.pushedAt).not.toBeNull();
  });

  it('keeps the instructions when upload fails', async () => {
    const { sdp } = fakeSdp({
      async uploadInstructions() { throw new SdpError('unavailable', 503); },
    });
    await expect(push({ config, state, sdp, now, deleteInstructions: true }, 'Nov')).rejects.toThrow('unavailable');
    expect(existsSync(join(out, 'Nov.instructions.csv'))).toBe(true);
    expect(state.getBatch('Nov')?.pushedAt).toBeNull();
  });

  it('refuses to push a batch twice', async () => {
    const { sdp, calls } = fakeSdp();
    await go(sdp);
    await expect(go(sdp)).rejects.toThrow(/already pushed as disbursement d-1/);
    expect(calls.create).toHaveLength(1);
  });

  it('refuses a batch that does not exist', async () => {
    const { sdp, calls } = fakeSdp();
    await expect(go(sdp, 'Nope')).rejects.toThrow(/no batch named "Nope"/);
    expect(calls.create).toHaveLength(0);
  });

  it('sends nothing when the prepared file is missing or was edited', async () => {
    const { sdp, calls } = fakeSdp();
    const path = join(out, 'Nov.instructions.csv');

    writeFileSync(path, readFileSync(path, 'utf8').replace('30.00', '3000.00'));
    await expect(go(sdp)).rejects.toThrow(/has changed since it was prepared/);

    const missing = join(out, 'Nov.instructions.csv');
    writeFileSync(missing, '');
    await expect(go(sdp)).rejects.toThrow(PushError);

    expect(calls.create).toHaveLength(0);
    expect(calls.upload).toHaveLength(0);
    expect(state.getBatch('Nov')?.disbursementId).toBeNull();
  });

  it('explains a name the SDP already has, and records nothing', async () => {
    const { sdp } = fakeSdp({
      async createDisbursement() {
        throw new SdpError('disbursement already exists', 409);
      },
    });
    await expect(go(sdp)).rejects.toThrow(/already has a disbursement named "Nov"/);
    expect(state.getBatch('Nov')?.disbursementId).toBeNull();
  });

  it('lets other create failures through untouched', async () => {
    const { sdp } = fakeSdp({
      async createDisbursement() {
        throw new SdpError('the SDP rejected the API key', 401);
      },
    });
    await expect(go(sdp)).rejects.toThrow(/rejected the API key/);
    expect(state.getBatch('Nov')?.disbursementId).toBeNull();
  });
});

describe('push after a failed upload', () => {
  it('keeps the disbursement it created and resumes without making another', async () => {
    const calls = fakeSdp().calls;
    let failUpload = true;
    const sdp: Staging = {
      async createDisbursement(input) {
        calls.create.push(input);
        return { id: 'd-1', name: input.name, status: 'DRAFT' };
      },
      async uploadInstructions(id, csv, fileName) {
        if (failUpload) throw new SdpError('could not process file', 400);
        calls.upload.push({ id, csv, fileName });
      },
      async getDisbursement(id) {
        return { id, name: 'Nov', status: 'READY' };
      },
    };

    await expect(go(sdp)).rejects.toThrow(/could not process file/);
    expect(state.getBatch('Nov')).toMatchObject({ disbursementId: 'd-1', pushedAt: null });

    failUpload = false;
    const r = await go(sdp);
    expect(r).toMatchObject({ disbursementId: 'd-1', resumed: true, status: 'READY' });
    expect(calls.create).toHaveLength(1);
    expect(calls.upload).toHaveLength(1);
    expect(state.getBatch('Nov')?.pushedAt).not.toBeNull();
  });

  it('cannot be discarded once the sdp has a disbursement for it', async () => {
    const { sdp } = fakeSdp({
      async uploadInstructions() {
        throw new SdpError('boom', 500);
      },
    });
    await expect(go(sdp)).rejects.toThrow();
    expect(() => state.discardBatch('Nov')).toThrow(/cannot be discarded here/);
    expect(existsSync(join(out, 'Nov.instructions.csv'))).toBe(true);
  });
});
