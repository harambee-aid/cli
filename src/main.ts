import {
  InstructionsError,
  KoboWriteback,
  KoboWriteError,
  SdpClient,
  SdpError,
  SourceError,
} from '@harambee-aid/connectors';
import { readFileSync, writeFileSync } from 'node:fs';
import { Command, CommanderError } from 'commander';
import { discard } from './commands/discard.js';
import { prepare, PrepareError } from './commands/prepare.js';
import { push, PushError } from './commands/push.js';
import { report, reportChecksum, ReportError, verifyReport, type ReportFormat } from './commands/report.js';
import { sample, SampleError } from './commands/sample.js';
import { failedLines, sync, SyncError } from './commands/sync.js';
import { status } from './commands/status.js';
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

function parseSince(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new PrepareError('--since must be a date in YYYY-MM-DD format');
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new PrepareError('--since must be a real date in YYYY-MM-DD format');
  }
  return date;
}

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
    .option('--json', 'output prepare results and errors as JSON')
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.out(text.trimEnd()),
      writeErr: (text) => io.err(text.trimEnd()),
    });

  const withState = async <T>(fn: (config: Config, state: State) => Promise<T> | T, preview = false): Promise<T> => {
    const config = loadConfig(program.opts<{ config: string }>().config, env);
    const state = preview ? State.openForPreview(config.state) : State.open(config.state);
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
    .option('--since <date>', 'consider submissions on or after YYYY-MM-DD (UTC)')
    .option('--dry-run', 'show what would be staged without writing files or touching the ledger')
    .action((opts: { name: string; since?: string; dryRun?: boolean }) =>
      withState(async (config, state) => {
        const since = opts.since === undefined ? undefined : parseSince(opts.since);
        const r = await prepare(
          {
            config, source: createSource(config), state,
            ...(since === undefined ? {} : { since }),
            ...(opts.dryRun === undefined ? {} : { dryRun: opts.dryRun }),
          },
          opts.name,
        );
        const globalOpts = program.opts<{ json?: boolean }>();
        if (globalOpts.json) {
          io.out(JSON.stringify(r));
        } else {
          const sinceSummary = opts.since === undefined ? '' : `, ${r.beforeSince} before --since`;
          const dryLabel = opts.dryRun ? ' (dry run)' : '';
          io.out(
            `Read ${r.read} submissions${sinceSummary}, ${r.alreadyStaged} already staged in earlier batches.${dryLabel}`,
          );
          io.out(`Staged ${r.staged} transfers totalling ${r.total}.${dryLabel}`);
          const rejected = Object.entries(r.rejected);
          const total = rejected.reduce((sum, [, n]) => sum + n, 0);
          if (total > 0) io.out(`Rejected ${total}: ${rejected.map(([c, n]) => `${c} ${n}`).join(', ')}.${dryLabel}`);
          if (!opts.dryRun) {
            io.out(`Instructions: ${r.instructionsPath}`);
            io.out(`Review: ${r.reviewPath}`);
            io.out(`Next: check the review file, then run: harambee push --name ${r.name}`);
          }
        }
      }, opts.dryRun === true),
    );

  program
    .command('status')
    .description('list all batches and their progress')
    .action(() =>
      withState(async (config, state) => {
        const batches = status(state, config.amount.precision ?? 2);
        if (batches.length === 0) {
          io.out('No batches have been prepared yet.');
          return;
        }
        for (const b of batches) {
          io.out(`${b.name}: ${b.stage}, ${b.people} people, ${b.total} total, paid ${b.paid}, failed ${b.failed}, pending ${b.pending}, canceled ${b.canceled}`);
        }
      }),
    );

  program
    .command('push')
    .description('stage a prepared batch in the SDP. nothing is paid until someone starts it there')
    .requiredOption('-n, --name <name>', 'the batch to push')
    .option('--delete-instructions', 'remove the instructions file after successful upload')
    .action((opts: { name: string; deleteInstructions?: boolean }) =>
      withState(async (config, state) => {
        const r = await push(
          {
            config,
            state,
            sdp: sdpClient(config, deps),
            ...(opts.deleteInstructions === undefined ? {} : { deleteInstructions: opts.deleteInstructions }),
          },
          opts.name,
        );
        io.out(
          r.resumed
            ? `Resumed the earlier push of "${r.name}" (disbursement ${r.disbursementId}).`
            : `Created disbursement "${r.name}" in the SDP (${r.disbursementId}).`,
        );
        io.out(`Uploaded ${r.payments} payments totalling ${r.total}. Status: ${r.status}.`);
        if (r.instructionsDeleted) {
          io.out(`Deleted ${opts.name}.instructions.csv`);
        }
        for (const warning of r.warnings) io.err(`warning: ${warning}`);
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
        for (const line of failedLines(r.failed)) io.out(line);
        if (r.missing > 0) io.out(`${r.missing} payments are not visible in the SDP yet.`);
        if (r.koboMarked) {
          const k = r.koboMarked;
          io.out(`Kobo: ${k.approved} approved, ${k.onHold} on hold, ${k.notApproved} not approved.`);
        }
      }),
    );

  program
    .command('report')
    .description('print a reconciliation report for donors. it holds no names or contacts')
    .option('-n, --name <name>', 'the batch to report on')
    .option('-f, --format <format>', 'markdown or csv', 'markdown')
    .option('-o, --output <file>', 'write the report to a file instead of printing it')
    .option('--verify <file>', 'check a report file against a SHA-256 checksum')
    .option('--checksum <hash>', 'the expected SHA-256 checksum for --verify')
    .action((opts: { name?: string; format: string; output?: string; verify?: string; checksum?: string }) => {
      if (opts.verify !== undefined || opts.checksum !== undefined) {
        if (!opts.verify || !opts.checksum) {
          throw new ReportError('give both --verify <file> and --checksum <hash>');
        }
        io.out(verifyReport(opts.verify, opts.checksum) ? 'yes' : 'no');
        return;
      }
      if (!opts.name) {
        throw new ReportError('give a batch --name, or --verify <file> --checksum <hash>');
      }
      const batchName = opts.name;
      return withState((config, state) => {
        if (opts.format !== 'markdown' && opts.format !== 'csv') {
          throw new ReportError('the format must be markdown or csv');
        }
        const text = report({ config, state }, batchName, opts.format as ReportFormat);
        if (opts.output) {
          writeFileSync(opts.output, text);
          io.out(`Wrote ${opts.output}`);
          io.out(`SHA-256: ${reportChecksum(text)}`);
        } else {
          io.out(text.trimEnd());
        }
      });
    });

  program
    .command('sample')
    .description('pick paid people to check on, the same way every time for the same seed')
    .requiredOption('-n, --name <name>', 'the batch to sample')
    .requiredOption('-s, --seed <text>', 'a seed chosen after payments finished, recorded so anyone can re-run it')
    .option('--size <count>', 'how many people')
    .option('--percent <percent>', 'what percent of the paid people, rounded up')
    .action((opts: { name: string; seed: string; size?: string; percent?: string }) =>
      withState((config, state) => {
        const number = (text: string | undefined): number | undefined => {
          if (text === undefined) return undefined;
          const n = Number(text);
          if (!Number.isFinite(n)) throw new SampleError(`"${text}" is not a number`);
          return n;
        };
        const size = number(opts.size);
        const percent = number(opts.percent);
        const r = sample(
          { config, state },
          opts.name,
          {
            seed: opts.seed,
            ...(size !== undefined ? { size } : {}),
            ...(percent !== undefined ? { percent } : {}),
          },
        );
        io.out(`Sampled ${r.sampled} of ${r.paid} paid people with seed "${opts.seed}".`);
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
    const globalOpts = program.opts<{ json?: boolean }>();
    if (KNOWN_ERRORS.some((E) => err instanceof E)) {
      if (globalOpts.json) {
        io.err(JSON.stringify({ error: (err as Error).message }));
      } else {
        io.err(`error: ${(err as Error).message}`);
        for (const line of sdpDetails(err)) io.err(line);
      }
      return 1;
    }
    if (globalOpts.json) {
      io.err(JSON.stringify({ error: `unexpected error: ${(err as Error).message}` }));
    } else {
      io.err(`unexpected error: ${(err as Error).message}`);
    }
    return 1;
  }
}
