import { readFileSync } from 'node:fs';
import jsonc, { type ParseError } from 'jsonc-parser';

// jsonc-parser ships a UMD build for Node, so its functions come off the default export.
const { parse, printParseErrorCode } = jsonc;

// The parts of wrangler.jsonc the deploy and Access scripts read.
export type WranglerConfig = {
  name?: string;
  account_id?: string;
  workers_dev?: boolean;
  routes?: Array<string | { pattern: string; custom_domain?: boolean }>;
  vars?: Record<string, string>;
};

export const readWranglerConfig = (path = 'wrangler.jsonc'): WranglerConfig => {
  const errors: ParseError[] = [];
  const config = parse(readFileSync(path, 'utf8'), errors, { allowTrailingComma: true }) as WranglerConfig | undefined;
  if (errors.length || !config) {
    const details = errors.map((error) => `${printParseErrorCode(error.error)} at offset ${error.offset}`).join(', ');
    throw new Error(`Could not parse ${path}: ${details || 'empty file'}`);
  }
  return config;
};

export const isAccessEnabled = (config: WranglerConfig) => config.vars?.ACCESS_ENABLED === 'true';

// Hostnames of the routes marked "custom_domain": true: the hosts Cloudflare Access protects.
export const customDomainHosts = (config: WranglerConfig): string[] =>
  (config.routes ?? [])
    .filter((route): route is { pattern: string; custom_domain: true } => typeof route === 'object' && route.custom_domain === true)
    .map((route) => route.pattern.replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
