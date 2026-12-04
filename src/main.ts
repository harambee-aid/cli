import {
  InstructionsError,
  KoboWriteback,
  KoboWriteError,
  SdpClient,
  SdpError,
  SourceError,
} from '@harambee-aid/connectors';
import { SUPPORTED_LOCALES, type ReportLocale } from '@harambee-aid/core';
import { readFileSync, writeFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { discard } from './commands/discard.js';
import { prepare, PrepareError } from './commands/prepare.js';
import { push, PushError } from './commands/push.js';
import { report, ReportError, type ReportFormat, type ReportOptions } from './commands/report.js';
import { sample, SampleError } from './commands/sample.js';
import { sync, SyncError } from './commands/sync.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { createSource } from './factory.js';
import { State, StateError } from './state.js';

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export interface Deps {
  fetchImpl?: typeof fetch;
}

const consoleIo: Io = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

const KNOWN_ERRORS = [
  ConfigError,
  SourceError,
  SdpError,
  InstructionsError,
  KoboWriteError,
  PrepareError,
  PushError,
  SyncError,
  ReportError,
  SampleError,
  StateError,
];

type Env = Record<string, string | undefined>;

function sdpClient(config: Config, deps: Deps): SdpClient {
  return new SdpClient({
    baseUrl: config.sdp.baseUrl,
    apiKey: config.secrets.sdpApiKey,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
}

function koboWriteback(config: Config, deps: Deps): KoboWriteback | undefined {
  const { source, secrets } = config;
  if (source.type !== 'kobo' || !secrets.koboToken) return undefined;
  return new KoboWriteback({
    server: source.server,
    assetUid: source.assetUid,
    token: secrets.koboToken,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
}

// the package.json sits one folder above both src and dist
const { version } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

// the platform explains a rejected file in extras, one message for each
// problem, keyed like "line 3 - phone". show the first few of them
const MAX_DETAILS = 20;

function sdpDetails(err: unknown): string[] {
  if (!(err instanceof SdpError) || !err.extras) return [];
  const all = Object.entries(err.extras).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  const lines = all.slice(0, MAX_DETAILS).map(([key, message]) => `  ${key}: ${message}`);
  if (all.length > MAX_DETAILS) lines.push(`  and ${all.length - MAX_DETAILS} more`);
  return lines;
}

export async function run(
  argv: readonly string[],
  io: Io = consoleIo,
  env: Env = process.env,
  deps: Deps = {},
): Promise<number> {
  const program = new Command()
    .name('harambee')
    .version(version, '-v, --version', 'print the version')
    .description('Stage beneficiary registrations as a disbursement in the Stellar Disbursement Platform')
    .option('-c, --config <path>', 'config file', 'harambee.yml')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.out(text.trimEnd()),
      writeErr: (text) => io.err(text.trimEnd()),
    });

  const withState = async <T>(fn: (config: Config, state: State) => Promise<T> | T): Promise<T> => {
    const config = loadConfig(program.opts<{ config: string }>().config, env);
    const state = State.open(config.state);
    try {
      return await fn(config, state);
    } finally {
      state.close();
    }
  };

  program
    .command('prepare')
    .description('read the registrations, check them and write the files to review')
    .requiredOption('-n, --name <name>', 'name for this batch, also used as the disbursement name')
    .action((opts: { name: string }) =>
      withState(async (config, state) => {
        const r = await prepare({ config, source: createSource(config), state }, opts.name);
        io.out(`Read ${r.read} submissions, ${r.alreadyStaged} already staged in earlier batches.`);
        io.out(`Staged ${r.staged} transfers totalling ${r.total}.`);
        const rejected = Object.entries(r.rejected);
        const total = rejected.reduce((sum, [, n]) => sum + n, 0);
        if (total > 0) io.out(`Rejected ${total}: ${rejected.map(([c, n]) => `${c} ${n}`).join(', ')}.`);
        io.out(`Instructions: ${r.instructionsPath}`);
        io.out(`Review: ${r.reviewPath}`);
        io.out(`Next: check the review file, then run: harambee push --name ${r.name}`);
      }),
    );

  program
    .command('push')
    .description('stage a prepared batch in the SDP. nothing is paid until someone starts it there')
    .requiredOption('-n, --name <name>', 'the batch to push')
    .action((opts: { name: string }) =>
      withState(async (config, state) => {
        const r = await push({ config, state, sdp: sdpClient(config, deps) }, opts.name);
        io.out(
          r.resumed
            ? `Resumed the earlier push of "${r.name}" (disbursement ${r.disbursementId}).`
            : `Created disbursement "${r.name}" in the SDP (${r.disbursementId}).`,
        );
        io.out(`Uploaded ${r.payments} payments totalling ${r.total}. Status: ${r.status}.`);
        io.out('Nothing has been paid. Start the disbursement in the SDP when you are ready to pay.');
      }),
    );

  program
    .command('sync')
    .description('pull payment results from the SDP into the ledger')
    .requiredOption('-n, --name <name>', 'the batch to sync')
    .option('--write-back', 'mark the submissions in KoboToolbox: paid approved, failed on hold, rejected not approved')
    .action((opts: { name: string; writeBack?: boolean }) =>
      withState(async (config, state) => {
        const kobo = koboWriteback(config, deps);
        const r = await sync(
          {
            state,
            sdp: sdpClient(config, deps),
            ...(kobo ? { kobo } : {}),
            ...(opts.writeBack ? { writeBack: true } : {}),
          },
          opts.name,
        );
        const c = r.counts;
        io.out(`Synced "${r.name}" (disbursement ${r.disbursementId}).`);
        io.out(`Paid ${c.PAID}, failed ${c.FAILED}, pending ${c.PENDING}, canceled ${c.CANCELED}.`);
        if (r.missing > 0) io.out(`${r.missing} payments are not visible in the SDP yet.`);
        if (r.koboMarked) {
          const k = r.koboMarked;
          io.out(`Kobo: ${k.approved} approved, ${k.onHold} on hold, ${k.notApproved} not approved.`);
        }
      }),
    );

  const REPORT_FORMATS: readonly string[] = ['markdown', 'csv', 'json', 'html'];

  program
    .command('report')
    .description('print a reconciliation report for donors. it holds no names or contacts')
    .requiredOption('-n, --name <name>', 'the batch to report on')
    .option('-f, --format <format>', 'markdown, csv, json, or html', 'markdown')
    .option('-l, --locale <code>', `translate the report: ${SUPPORTED_LOCALES.join(', ')}`)
    .option('-o, --output <file>', 'write the report to a file instead of printing it')
    .action((opts: { name: string; format: string; locale?: string; output?: string }) =>
      withState((config, state) => {
        if (!REPORT_FORMATS.includes(opts.format)) {
          throw new ReportError(`the format must be one of: ${REPORT_FORMATS.join(', ')}`);
        }
        if (opts.locale !== undefined && !(SUPPORTED_LOCALES as readonly string[]).includes(opts.locale)) {
          throw new ReportError(
            `unknown locale "${opts.locale}". supported: ${SUPPORTED_LOCALES.join(', ')}`,
          );
        }
        const reportOpts: ReportOptions = { format: opts.format as ReportFormat };
        if (opts.locale) reportOpts.locale = opts.locale as ReportLocale;
        const text = report({ config, state }, opts.name, reportOpts);
        if (opts.output) {
          writeFileSync(opts.output, text);
          io.out(`Wrote ${opts.output}`);
        } else {
          io.out(text.trimEnd());
        }
      }),
    );

  program
    .command('sample')
    .description('pick paid people to check on, the same way every time for the same seed')
    .requiredOption('-n, --name <name>', 'the batch to sample')
    .requiredOption('-s, --seed <text>', 'a seed chosen after payments finished, recorded so anyone can re-run it')
    .option('--size <count>', 'how many people')
    .option('--percent <percent>', 'what percent of the paid people, rounded up')
    .option('--by <field>', 'group by this mapped field and sample from each group independently')
    .option('--exclude-previous', 'skip people who appeared in any earlier sample from this batch')
    .action((opts: { name: string; seed: string; size?: string; percent?: string; by?: string; excludePrevious?: boolean }) =>
      withState((config, state) => {
        const number = (text: string | undefined): number | undefined => {
          if (text === undefined) return undefined;
          const n = Number(text);
          if (!Number.isFinite(n)) throw new SampleError(`"${text}" is not a number`);
          return n;
        };
        if (opts.by !== undefined && opts.by !== config.mapping.group) {
          throw new SampleError(
            `"${opts.by}" is not the configured group field. the config has mapping.group set to "${config.mapping.group ?? '(none)'}"`,
          );
        }
        const size = number(opts.size);
        const percent = number(opts.percent);
        const r = sample(
          { config, state },
          opts.name,
          {
            seed: opts.seed,
            ...(size !== undefined ? { size } : {}),
            ...(percent !== undefined ? { percent } : {}),
            ...(opts.by !== undefined ? { by: opts.by } : {}),
            ...(opts.excludePrevious ? { excludePrevious: true } : {}),
          },
        );
        io.out(`Sampled ${r.sampled} of ${r.paid} paid people with seed "${opts.seed}".`);
        if (r.stratified) io.out(`Grouped by: ${opts.by}`);
        io.out(`List: ${r.path}`);
      }),
    );

  program
    .command('discard')
    .description('throw away a prepared batch that was never pushed, so its people can be prepared again')
    .requiredOption('-n, --name <name>', 'the batch to discard')
    .action((opts: { name: string }) =>
      withState((config, state) => {
        const r = discard({ config, state }, opts.name);
        io.out(`Discarded "${r.name}". ${r.released} people can be prepared again.`);
      }),
    );

  try {
    await program.parseAsync(argv as string[]);
    return 0;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode;
    if (KNOWN_ERRORS.some((E) => err instanceof E)) {
      io.err(`error: ${(err as Error).message}`);
      for (const line of sdpDetails(err)) io.err(line);
      return 1;
    }
    io.err(`unexpected error: ${(err as Error).message}`);
    return 1;
  }
}
