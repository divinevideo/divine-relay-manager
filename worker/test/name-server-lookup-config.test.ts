// The age-review search's username lookup (#446) calls the Divine name server
// only where BOTH a NAME_SERVER service binding and NIP05_DOMAIN are configured.
//
// Production must have both. The lookup cannot use a plain fetch to
// https://divine.video/...: a Worker's fetch to its own zone goes to the zone's
// origin, skipping the name-server Worker routed there, so the binding is the
// only path that reaches it.
//
// Staging and local must have neither. Staging accounts are issued by a
// different Keycast and must not be resolved against the production name
// server, and local development must never call production. That promise
// otherwise rests on a config comment, so an edit that adds either one to those
// files fails here.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

type Parsed = { vars: Record<string, string>; services: Array<Record<string, string>> };

// Reads uncommented [vars] entries and [[services]] blocks. A key under any
// other table is that table's field, not a var the worker sees.
function parse(tomlPath: string): Parsed {
  const lines = readFileSync(join(HERE, '..', tomlPath), 'utf8').split('\n');
  const parsed: Parsed = { vars: {}, services: [] };
  let table = '';
  for (const raw of lines) {
    const line = raw.trim();
    const header = /^(\[{1,2})\s*([A-Za-z0-9_.-]+)\s*\]{1,2}/.exec(line);
    if (header) {
      table = header[2];
      if (header[1] === '[[' && table === 'services') parsed.services.push({});
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line);
    if (!kv) continue;
    if (table === 'vars') parsed.vars[kv[1]] = kv[2];
    else if (table === 'services') parsed.services[parsed.services.length - 1][kv[1]] = kv[2];
  }
  return parsed;
}

const nameServerBinding = (p: Parsed) => p.services.find(s => s.binding === 'NAME_SERVER');

// Every line that is not a whole-line comment. The staging and local check is
// deliberately a text scan, not the table parser above: no TOML parser is a
// dependency, and a binding can be written in forms that parser does not read
// (an inline `services = [...]` array, an `[env.<name>]` table). A trailing
// comment that mentions one of these names also fails, which errs safe.
function uncommented(tomlPath: string): string {
  return readFileSync(join(HERE, '..', tomlPath), 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('#'))
    .join('\n');
}

describe('username lookup configuration', () => {
  it('production binds the name server and sets NIP05_DOMAIN', () => {
    const prod = parse('wrangler.prod.toml');
    expect(nameServerBinding(prod)).toEqual({ binding: 'NAME_SERVER', service: 'divine-name-server' });
    expect(prod.vars.NIP05_DOMAIN).toBe('divine.video');
  });

  it.each(['wrangler.staging.toml', 'wrangler.local.toml'])('%s leaves the lookup off, in any TOML form', (file) => {
    const text = uncommented(file);
    expect(text).not.toMatch(/\bNAME_SERVER\b/);
    expect(text).not.toMatch(/divine-name-server/);
    expect(text).not.toMatch(/\bNIP05_DOMAIN\b/);
  });
});
