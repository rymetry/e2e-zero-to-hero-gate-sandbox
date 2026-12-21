import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseYamlSafe } from './yaml-safe.mjs';

describe('parseYamlSafe', () => {
  it('parses the repository pnpm-lock.yaml with expected v9 structure', () => {
    const lockfilePath = resolve(process.cwd(), 'pnpm-lock.yaml');
    const raw = readFileSync(lockfilePath, 'utf8');
    const parsed = parseYamlSafe(raw) as Record<string, unknown>;

    expect(parsed.lockfileVersion).toBe('9.0');
    expect(parsed.settings).toEqual({
      autoInstallPeers: true,
      excludeLinksFromLockfile: false,
    });

    const importers = parsed.importers as Record<
      string,
      {
        dependencies?: Record<string, { specifier: string; version: string }>;
        devDependencies?: Record<
          string,
          { specifier: string; version: string }
        >;
      }
    >;
    expect(Object.keys(importers)).toEqual(['.']);
    expect(importers['.'].dependencies?.astro.specifier).toMatch(/^\^\d+\./);

    const packages = parsed.packages as Record<
      string,
      { resolution?: { integrity?: string } }
    >;
    expect(Object.keys(packages).length).toBeGreaterThan(0);
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
    );
    for (const name of ['@mizchi/mutator', 'e2e']) {
      const pin = manifest.devDependencies[name];
      expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
      const entry = importers['.'].devDependencies?.[name];
      expect(entry?.specifier).toBe(pin);
      expect(entry?.version.split('(')[0]).toBe(pin);
      expect(packages[`${name}@${pin}`]?.resolution?.integrity).toMatch(
        /^sha512-/,
      );
    }
  });

  it('rejects malformed YAML syntax', () => {
    expect(() => parseYamlSafe('a: [1, 2\n')).toThrow(
      /SyntaxError|ScannerError|ParserError/i,
    );
  });

  it('rejects YAML aliases to prevent alias expansion attacks', () => {
    const aliasYaml = ['base: &anchor', '  key: value', 'copy: *anchor'].join(
      '\n',
    );
    expect(() => parseYamlSafe(aliasYaml)).toThrow(/BadAlias|alias/i);
  });

  it('rejects non-string input', () => {
    expect(() => parseYamlSafe(null as unknown as string)).toThrow(TypeError);
  });
});
