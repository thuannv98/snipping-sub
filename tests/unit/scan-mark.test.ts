import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SCAN_MARK_ATTR } from '../../lib/overlay';

/**
 * The scan marker is spelled twice: `SCAN_MARK_ATTR` in lib/overlay.ts, and literals in lib/page-scan.ts, whose page
 * functions are injected into the page as source text and so cannot import it. This reads page-scan.ts as text and
 * fails if the two drift apart.
 */
describe('scan marker name', () => {
  const src = readFileSync(new URL('../../lib/page-scan.ts', import.meta.url), 'utf8');

  it('page-scan.ts sets, removes and looks up the same attribute the overlay watches', () => {
    expect(src).toContain(`setAttribute('${SCAN_MARK_ATTR}', '1')`);
    expect(src).toContain(`removeAttribute('${SCAN_MARK_ATTR}')`);
    expect(src).toContain(`video[${SCAN_MARK_ATTR}]`);
  });

  it('page-scan.ts uses no other data-hardsub-* attribute name that could be a renamed marker', () => {
    const names = new Set(src.match(/data-hardsub-[a-z0-9-]+/g) ?? []);
    expect([...names]).toEqual([SCAN_MARK_ATTR]);
  });
});
