import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The buyer "proof" snapshot and the public pilot-status page were sales
// material inside a clinic product. This keeps them from coming back.

const root = resolve(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

const appSources = execFileSync('git', ['ls-files', 'src', 'server'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter(path => /\.(tsx?|css)$/.test(path) && !/\.test\.|\.verify\.|^server\/(test|scripts)\//.test(path))
  .filter(path => existsSync(resolve(root, path)));

describe('pilot and buyer-proof screens stay removed', () => {
  it('has no public pilot page or route', () => {
    expect(existsSync(resolve(root, 'src/pages/PilotStatusShare.tsx'))).toBe(false);
    expect(existsSync(resolve(root, 'server/modules/platform/pilot.public.routes.ts'))).toBe(false);
    expect(read('src/app/App.tsx')).not.toContain('/pilot/:token');
    expect(read('server/modules/platform/pilot.routes.ts')).not.toContain('pilot-status-links');
  });

  it('has no buyer-proof screen, endpoint or entry point', () => {
    const offenders = appSources.filter(path => /buyer-?proof|compliance\/proof|PHI-safe (executive )?proof|Pilot Readiness|pilot evidence|sidebar-proof|today-proof/i.test(read(path)));
    expect(offenders).toEqual([]);
  });

  it('names operating modes by what they do, not by sales stage', () => {
    // The stored values stay demo / pilot / production; operators see these names.
    const console = read('src/pages/PlatformConsole.tsx');
    expect(console).toContain("demo: 'Test only', pilot: 'Live, supervised', production: 'Live, unattended'");
    expect(console).not.toMatch(/>\{(current|t\.tenant\.mode)\}</);
  });

  it('shows no pilot wording to users', () => {
    const offenders = appSources
      .filter(path => path.startsWith('src/'))
      .flatMap(path => read(path).split('\n')
        // User-facing text only: JSX text or a quoted sentence, not identifiers, imports or comments.
        .filter(line => !/^\s*(import|\/\/|\*|\{\/\*)/.test(line))
        // Judge each JSX text run and string on its own; identifiers and stored values ('pilot') are not wording.
        .filter(line => (line.match(/'[^']*'|"[^"]*"|`[^`]*`|>[^<>{}=]+</g) ?? [])
          .some(text => !text.includes('/v1/') && /\bpilot\b/i.test(text) && /\s/.test(text.slice(1, -1).trim())))
        .map(line => `${path}: ${line.trim().slice(0, 100)}`));
    expect(offenders).toEqual([]);
  });
});
