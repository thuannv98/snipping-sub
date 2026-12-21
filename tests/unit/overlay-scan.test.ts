// @vitest-environment happy-dom
import '../support/overlay-test-hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { createOverlay, OVERLAY_HOST_ATTR, pageIsScanning, SCAN_MARK_ATTR, type Overlay } from '../../lib/overlay';
import type { Cue, RegionFrac } from '../../lib/types';

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
const CUES: Cue[] = [
  { start: 0, end: 5, source: 'a', text: 'dòng một' },
  { start: 5, end: 10, source: 'b', text: 'dòng hai' },
];

/** Lets the MutationObserver callbacks run. */
const microtasks = () => new Promise<void>((r) => setTimeout(r, 0));

function setup(cues: Cue[] = CUES) {
  document.body.innerHTML = '<video id=v></video><video id=other></video>';
  const video = document.getElementById('v') as HTMLVideoElement;
  const scans: boolean[] = [];
  const o = createOverlay(video, { cues, region: REGION, cueLeadSeconds: 0 }, { onScanning: (s) => scans.push(s) });
  const host = () => document.querySelector(`[${OVERLAY_HOST_ATTR}]`) as HTMLElement;
  const text = () =>
    host().style.display === 'none' ? '' : (host().shadowRoot!.querySelector('.box')!.textContent ?? '');
  return { video, o, host, text, scans };
}

let overlay: Overlay | null = null;
afterEach(() => {
  overlay?.destroy();
  overlay = null;
  document.body.innerHTML = '';
});

describe('overlay during a page scan', () => {
  it('pageIsScanning looks for the mark lib/page-scan.ts puts on a video', () => {
    document.body.innerHTML = '<video></video><div data-hardsub-scan></div>';
    expect(pageIsScanning(document)).toBe(false);
    document.querySelector('video')!.setAttribute(SCAN_MARK_ATTR, '1');
    expect(pageIsScanning(document)).toBe(true);
  });

  it('hides as soon as a video is marked, on any video of the page, and comes back when the mark goes', async () => {
    const s = setup();
    overlay = s.o;
    expect(s.text()).toBe('dòng một');
    // Another video than the overlay's: the capture records the whole tab, so the overlay hides too.
    document.getElementById('other')!.setAttribute(SCAN_MARK_ATTR, '1');
    await microtasks();
    expect(s.o.scanning).toBe(true);
    expect(s.text()).toBe('');
    expect(s.scans).toEqual([true]);
    // Nothing comes back with a cue change, a notice or the toggle while scanning.
    s.video.currentTime = 6;
    s.video.dispatchEvent(new Event('seeked'));
    s.o.notice('thông báo', 0);
    s.o.toggle(true);
    expect(s.text()).toBe('');
    expect(s.o.edit()).toBe(false);
    s.o.notice(null);
    document.getElementById('other')!.removeAttribute(SCAN_MARK_ATTR);
    await microtasks();
    expect(s.o.scanning).toBe(false);
    expect(s.scans).toEqual([true, false]);
    // The line at the time the scan left the video.
    expect(s.text()).toBe('dòng hai');
  });

  it('starts hidden when created during a scan', async () => {
    document.body.innerHTML = '<video id=v data-hardsub-scan=1></video>';
    const video = document.getElementById('v') as HTMLVideoElement;
    overlay = createOverlay(video, { cues: CUES, region: REGION, cueLeadSeconds: 0 });
    const host = document.querySelector(`[${OVERLAY_HOST_ATTR}]`) as HTMLElement;
    expect(overlay.scanning).toBe(true);
    expect(host.style.display).toBe('none');
    video.removeAttribute(SCAN_MARK_ATTR);
    await microtasks();
    expect(host.style.display).toBe('block');
  });

  it('closes an open edit field when the scan starts (saved as Enter would), and it does not come back', async () => {
    const s = setup();
    overlay = s.o;
    expect(s.o.edit()).toBe(true);
    s.video.setAttribute(SCAN_MARK_ATTR, '1');
    await microtasks();
    expect(s.host().style.display).toBe('none');
    expect(s.o.editing).toBe(false);
    s.video.removeAttribute(SCAN_MARK_ATTR);
    await microtasks();
    expect(s.host().style.display).toBe('block');
    expect(s.host().shadowRoot!.querySelector('input.edit')).toBeNull();
  });

  it('hides the caption style sample while scanning', async () => {
    const s = setup([]);
    overlay = s.o;
    expect(s.o.styleMode(true)).toBe(true);
    expect(s.host().style.display).toBe('block');
    s.video.setAttribute(SCAN_MARK_ATTR, '1');
    await microtasks();
    expect(s.host().style.display).toBe('none');
    expect(s.o.styling).toBe(true);
    s.video.removeAttribute(SCAN_MARK_ATTR);
    await microtasks();
    expect(s.host().style.display).toBe('block');
  });
});
