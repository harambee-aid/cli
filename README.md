# Harambee CLI

> [Versión en español](docs/es/README.md)

Takes beneficiary registrations from KoboToolbox or a CSV file, checks them, works out
who gets how much, and **stages** a disbursement in the
[Stellar Disbursement Platform](https://stellar.org/sdp) (SDP). Then it brings payment
results back and builds the report donors ask for.

Harambee never pays anyone. It stops once the SDP holds a `READY` disbursement. A person
with approval rights in the SDP starts it, and starting is what begins payments.

It is built on [`@harambee-aid/core`](https://github.com/harambee-aid/core) and
[`@harambee-aid/connectors`](https://github.com/harambee-aid/connectors).

## Install

```sh
pnpm add -g @harambee-aid/cli
```

Needs Node 22.13 or newer. This installs the `harambee` command.

## How a round of payments goes

```
registrations ──prepare──▶ files to review ──push──▶ staged in the SDP
                                                          │  someone in the SDP starts it
report ◀──sync── payment results ◀────────────────────────┘
   └──sample──▶ people to check on
```

| Command | What it does |
|---|---|
| `harambee prepare --name <batch>` | Reads the registrations, checks them, prices them, and writes two files for you to review. Add `--since YYYY-MM-DD` to include only submissions from that UTC date onward. Add `--dry-run` to see what would happen without writing files or touching the ledger |
| `harambee status` | Lists all batches and their progress: name, stage, number of people, total amount, and payment counts |
| `harambee push --name <batch>` | Stages the prepared batch in the SDP. Pays nothing. Add `--delete-instructions` to remove the instructions file after successful upload |
| `harambee sync --name <batch>` | Pulls payment results from the SDP. `--write-back` also marks the submissions in Kobo |
| `harambee report --name <batch>` | Prints a reconciliation report. `--format csv` and `--output <file>` are available |
| `harambee sample --name <batch> --seed <text> --percent 10` | Picks paid people to check on, the same ones every time for the same seed |
| `harambee discard --name <batch>` | Throws away a prepared batch that was never pushed, so you can fix something and prepare again |

Every command reads `harambee.yml` in the current folder. Use `--config <path>` for another,
or set `HARAMBEE_CONFIG` to change the default for a whole shell.

## JSON output

Add `--json` to `prepare` to get structured output instead of English text:

```sh
harambee prepare --name Nov --json
# {"name":"Nov","read":4,"beforeSince":0,"alreadyStaged":0,"staged":2,"total":"50.00","rejected":{},"instructionsPath":"...","reviewPath":"..."}
```

With `--json`, errors after argument parsing are printed as JSON to standard error with a non-zero exit code. Other commands still print their successful results as text:

```sh
harambee prepare --name Nov --json
# stderr: {"error":"a batch named \"Nov\" already exists"}
# exit code: 1
```

## Try it without an SDP

The [mock SDP](https://github.com/harambee-aid/mock-sdp) stands in for the real one, and
the `examples` folder has six sample registrations.

In one terminal, start the mock:

```sh
git clone https://github.com/harambee-aid/mock-sdp
cd mock-sdp && pnpm install && pnpm build
PORT=8000 MOCK_SDP_API_KEY=SDP_demo pnpm start
```

In another, from a clone of this repo:

```sh
export SDP_API_KEY=SDP_demo
harambee --config examples/harambee.demo.yml prepare --name demo
harambee --config examples/harambee.demo.yml push --name demo
```

`prepare` reads the six registrations and stages four people. It leaves out a repeat of
Amina and a phone number that is not a number. `push` stages them in the mock. Nothing
is paid yet. Now play the part of the SDP approver and the payment network:

```sh
ID=$(curl -s -H "Authorization: Bearer SDP_demo" localhost:8000/disbursements | jq -r '.data[0].id')
curl -s -X PATCH localhost:8000/disbursements/$ID/status \
  -H "Authorization: Bearer SDP_demo" -H "Content-Type: application/json" -d '{"status":"STARTED"}'
curl -s -X POST localhost:8000/__mock/settle \
  -H "Authorization: Bearer SDP_demo" -H "Content-Type: application/json" -d '{}'
```

Then bring the results back:

```sh
harambee --config examples/harambee.demo.yml sync --name demo
harambee --config examples/harambee.demo.yml report --name demo
harambee --config examples/harambee.demo.yml sample --name demo --seed first-draw --size 2
```

## Setting it up for real

Create `harambee.yml`. [`harambee.example.yml`](harambee.example.yml) is a complete,
commented starting point.

| Section | What it holds |
|---|---|
| `source` | `kobo` (server and asset uid) or `csv` (a file path, and optionally `idColumn` and `delimiter`) |
| `sdp` | The SDP address, the asset and wallet ids, how people register (`PHONE_NUMBER` or `EMAIL`) and the verification field |
| `mapping` | Which form field holds the name, phone, email, national id, household size and verification value |
| `defaultCountry` | A two letter code such as `KE`, used to read phone numbers written without a country code |
| `amount` | A `flat` amount, or `per_household` with a base and a rate per member, an optional `cap`, and `precision` |
| `state`, `out` | Where the ledger and the review files go. They default to `harambee.sqlite` and `harambee-out` |

Secrets come from the environment, never the config file. The environment can also name
the config file:

| Variable | Needed when |
|---|---|
| `SDP_API_KEY` | Always. An SDP API key starts with `SDP_` |
| `KOBO_TOKEN` | The source is Kobo |
| `HARAMBEE_CONFIG` | Optional. The config file to read when `--config` is not given. An explicit `--config` wins |

Amounts are written as quoted text, like `"25.00"`, so no number ever passes through a
float. A question inside a Kobo group is written with its full path, like
`contact/phone`, and a repeat group is reached with an index, like `members[0]/name`.

The SDP is multi-tenant and picks the tenant from the subdomain, so `baseUrl` looks like
`http://acme.stellar.local:8000`.

## What `prepare` checks

Each registration has to pass the same checks the SDP applies, so a bad row is caught
here and not at upload time: a valid phone number or email, a verification value that
fits its type, and an amount the platform accepts. It then drops repeats, keeping the
oldest registration. Two registrations are the same person when they share the contact
or a national id.

Repeats are caught across batches too. Someone who registers again under a new
submission after being staged is left out, and the review file says which batch they are
in.

## Files, and who should see them

| File | Holds personal data | Notes |
|---|---|---|
| `<out>/<batch>.instructions.csv` | Yes: phone or email, birth date or PIN | What `push` uploads. Use `--delete-instructions` to remove it after successful upload |
| `<out>/<batch>.review.csv` | No | One row per registration with its status and the reason it was left out |
| `<state>` (`harambee.sqlite`) | Hashed contacts and national ids | The hashes keep casual eyes out but cannot stop someone who can guess phone numbers, so protect it like the registrations |
| `<out>/<batch>.sample.csv` | No | Submission ids only. Staff look the contacts up in their own records |
| `report` output | No | Safe to send to a donor as it is |

On Unix, new instructions and ledger files use owner-only permissions. Check that any
existing files and directories are also private. On Windows, place them in a directory
whose access permissions restrict them to authorized users.

## Why it is safe to run twice

- A submission that has been staged is locked to its batch. It cannot be staged again.
- `push` checks that the instruction file is the one `prepare` wrote. If it was edited, it
  sends nothing.
- A batch can be pushed once. If the upload fails after the SDP disbursement exists, the
  ledger remembers it, and the next `push` resumes without creating a second one.
- `discard` only works on a batch the SDP has never seen.

## Known limits

The pipeline has been run end to end against a real SDP 7.1.0 on testnet. What was and was
not checked is in [docs/real-sdp.md](docs/real-sdp.md).

- **One payment per registration.** A person staged in one batch is not staged again, so
  recurring rounds to the same people are not supported yet.
- **Repeats are matched exactly.** Same contact or same national id. A person who
  registers again with a different phone and no national id is not caught.
- **A push cut off at the wrong moment.** If it stops after the SDP creates the
  disbursement and before the ledger records it, the next `push` reports that the SDP
  already has that name. Remove the disbursement in the SDP and push again.
- **Kobo write-back is limited by Kobo.** Only the validation status can be set: paid is
  Approved, failed is On Hold, and left out is Not Approved.

## Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The end to end tests drive the real command line against a running mock SDP. They are
skipped unless `MOCK_SDP_DIR` points at a built copy of it:

```sh
git clone https://github.com/harambee-aid/mock-sdp ../mock-sdp
(cd ../mock-sdp && pnpm install && pnpm build)
pnpm test:e2e
```

See the [contributing guide](https://github.com/harambee-aid/.github/blob/main/CONTRIBUTING.md).

## Contributing and safety

Pull requests touching `.github/`, `.vscode/`, lockfiles, package scripts, or binaries need a maintainer's review. The safety check blocks risky changes for review; passing it does not replace reading the changes.

## License

Apache-2.0
