import { readFileSync } from 'node:fs';
import type { AmountConfig, CountryCode, FieldMapping, ValidationRules } from '@harambee-aid/core';
import { isSupportedCountry } from 'libphonenumber-js';
import { parse } from 'yaml';
import { z } from 'zod';

const contactTypes = ['PHONE_NUMBER', 'EMAIL'] as const;
const verificationFields = ['DATE_OF_BIRTH', 'YEAR_MONTH', 'PIN', 'NATIONAL_ID_NUMBER'] as const;

const koboSource = z
  .object({
    type: z.literal('kobo'),
    server: z.url(),
    assetUid: z.string().min(1),
  })
  .strict();

const csvSource = z
  .object({
    type: z.literal('csv'),
    path: z.string().min(1),
    idColumn: z.string().min(1).optional(),
    delimiter: z.string().length(1).optional(),
  })
  .strict();

const field = z.string().min(1).optional();

const mapping = z
  .object({
    name: field,
    phone: field,
    email: field,
    nationalId: field,
    householdSize: field,
    verification: field,
    group: field,
  })
  .strict();

// amounts are decimal text so no number ever passes through a float
const money = (name: string) =>
  z.string({ error: `${name} must be quoted text, for example "25.00"` });

const amount = z
  .object({
    rule: z.discriminatedUnion('type', [
      z.object({ type: z.literal('flat'), amount: money('amount') }).strict(),
      z
        .object({
          type: z.literal('per_household'),
          base: money('base').optional(),
          perMember: money('perMember'),
        })
        .strict(),
    ]),
    cap: money('cap').optional(),
    precision: z.number().int().min(0).max(7).optional(),
  })
  .strict();

const fileSchema = z
  .object({
    source: z.discriminatedUnion('type', [koboSource, csvSource]),
    sdp: z
      .object({
        baseUrl: z.url(),
        assetId: z.string().min(1),
        walletId: z.string().min(1),
        registrationContactType: z.enum(contactTypes).default('PHONE_NUMBER'),
        verificationField: z.enum(verificationFields).optional(),
      })
      .strict(),
    mapping,
    defaultCountry: z
      .string()
      .refine((c) => isSupportedCountry(c), { error: 'must be a two letter country code such as KE' })
      .optional(),
    amount,
    state: z.string().min(1).default('harambee.sqlite'),
    out: z.string().min(1).default('harambee-out'),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const need = (path: string[], message: string): void => {
      ctx.addIssue({ code: 'custom', path, message });
    };

    if (cfg.sdp.registrationContactType === 'PHONE_NUMBER' && !cfg.mapping.phone) {
      need(['mapping', 'phone'], 'is needed because the program registers by phone number');
    }
    if (cfg.sdp.registrationContactType === 'EMAIL' && !cfg.mapping.email) {
      need(['mapping', 'email'], 'is needed because the program registers by email');
    }

    const verification = cfg.sdp.verificationField;
    if (verification && !cfg.mapping.verification) {
      const usesId = verification === 'NATIONAL_ID_NUMBER' && cfg.mapping.nationalId;
      if (!usesId) {
        need(['mapping', 'verification'], `is needed because sdp.verificationField is ${verification}`);
      }
    }

    if (cfg.amount.rule.type === 'per_household' && !cfg.mapping.householdSize) {
      need(['mapping', 'householdSize'], 'is needed because the amount rule is per_household');
    }
  });

export type FileConfig = z.infer<typeof fileSchema>;

export interface Secrets {
  sdpApiKey: string;
  koboToken?: string;
}

export type Config = FileConfig & { secrets: Secrets };

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Env = Record<string, string | undefined>;

export function parseConfig(yamlText: string, env: Env = process.env): Config {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (err) {
    throw new ConfigError(`config is not valid yaml: ${(err as Error).message}`);
  }

  const result = fileSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map(
      (i) => `${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new ConfigError(`invalid config\n${lines.join('\n')}`);
  }

  const file = result.data;
  const missing: string[] = [];

  const sdpApiKey = env['SDP_API_KEY']?.trim();
  if (!sdpApiKey) missing.push('SDP_API_KEY');

  const koboToken = env['KOBO_TOKEN']?.trim();
  if (file.source.type === 'kobo' && !koboToken) missing.push('KOBO_TOKEN');

  if (missing.length > 0 || !sdpApiKey) {
    throw new ConfigError(`missing environment variables: ${missing.join(', ')}`);
  }

  const secrets: Secrets = koboToken ? { sdpApiKey, koboToken } : { sdpApiKey };
  return { ...file, secrets };
}

export function loadConfig(path: string, env: Env = process.env): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`cannot read config at ${path}: ${(err as Error).message}`);
  }
  return parseConfig(text, env);
}

const MAPPING_KEYS = [
  'name',
  'phone',
  'email',
  'nationalId',
  'householdSize',
  'verification',
] as const;

// the core package wants options with no undefined values in them
export function fieldMapping(config: Config): FieldMapping {
  const out: FieldMapping = {};
  for (const key of MAPPING_KEYS) {
    const value = config.mapping[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function validationRules(config: Config, now?: Date): ValidationRules {
  const rules: ValidationRules = { contact: config.sdp.registrationContactType };
  if (config.defaultCountry) rules.defaultCountry = config.defaultCountry as CountryCode;
  if (config.sdp.verificationField) rules.verification = config.sdp.verificationField;
  if (now) rules.now = now;
  return rules;
}

export function amountConfig(config: Config): AmountConfig {
  const { rule, cap, precision } = config.amount;
  const out: AmountConfig =
    rule.type === 'flat'
      ? { rule: { type: 'flat', amount: rule.amount } }
      : { rule: { type: 'per_household', perMember: rule.perMember } };
  if (rule.type === 'per_household' && rule.base !== undefined && out.rule.type === 'per_household') {
    out.rule.base = rule.base;
  }
  if (cap !== undefined) out.cap = cap;
  if (precision !== undefined) out.precision = precision;
  return out;
}
