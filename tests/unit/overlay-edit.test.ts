// @vitest-environment happy-dom
import '../support/overlay-test-hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { applyCueEdit, type CueEdit } from '../../lib/cue-edit';
import { createOverlay, createOverlayController, OVERLAY_HOST_ATTR, type Overlay } from '../../lib/overlay';
import type { Cue, RegionFrac } from '../../lib/types';

const REGION: RegionFrac = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };

/** An imported SRT: no source text, two cues for the same time, and one more sharing only the start. */
const IMPORTED: Cue[] = [
  { start: 1, end: 4, source: '', text: 'người thứ nhất' },
  { start: 1, end: 3, source: '', text: 'ngắn hơn' },
  { start: 1, end: 4, source: '', text: 'người thứ hai' },
  { start: 5, end: 6, source: '', text: 'sau đó' },
];

let overlay: Overlay | null = null;
afterEach(() => {
  overlay?.destroy();
  overlay = null;
  document.body.innerHTML = '';
});

const enter = (input: HTMLInputElement) =>
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, composed: true }));

function mount(cues: Cue[], at: number, sent: CueEdit[], ok: () => boolean = () => true) {
  document.body.innerHTML = '<video id=v></video>';
  const video = document.getElementById('v') as HTMLVideoElement;
  video.currentTime = at;
  overlay = createOverlay(video, { cues, region: REGION, cueLeadSeconds: 0 }, { onEdit: (e) => (sent.push(e), ok()) });
  const host = document.querySelector(`[${OVERLAY_HOST_ATTR}]`) as HTMLElement;
  const box = () => host.shadowRoot!.querySelector('.box') as HTMLElement;
  const input = () => host.shadowRoot!.querySelector('input.edit') as HTMLInputElement;
  return { video, box, input, text: () => box().textContent };
}

describe('lines that share their time (imported files)', () => {
  it('stacks every line on screen, earliest start on top, in the order of the file within a start', () => {
    const m = mount(IMPORTED, 2, []);
    expect(m.text()).toBe('người thứ nhất\nngắn hơn\nngười thứ hai');
    const spans = [...m.box().querySelectorAll('.line')] as HTMLElement[];
    // Each drawn line (a cue's text may wrap into several) is tagged with the cue it comes from, top to bottom.
    const segs = spans.map((s) => s.dataset.seg);
    expect([...new Set(segs)]).toEqual(['0', '1', '2']);
    expect(segs).toEqual([...segs].sort());
  });

  it('edits the second of two cues with the same start, end and source, and names it by its stored index', async () => {
    const sent: CueEdit[] = [];
    const m = mount(IMPORTED, 2, sent);
    expect(overlay!.edit(2)).toBe(true);
    expect(m.input().value).toBe('người thứ hai');
    m.input().value = 'đã sửa';
    enter(m.input());
    expect(overlay!.editing).toBe(false);
    expect(m.text()).toBe('người thứ nhất\nngắn hơn\nđã sửa');
    await Promise.resolve();
    expect(sent).toEqual([{ start: 1, end: 4, source: '', text: 'đã sửa', index: 2 }]);
    // The stored episode (file order) gets the edit on that line, and the twin keeps its text.
    const stored = applyCueEdit(IMPORTED, sent[0]!)!;
    expect(stored.map((c) => c.text)).toEqual(['người thứ nhất', 'ngắn hơn', 'đã sửa', 'sau đó']);
  });

  it('a click on a stacked line edits that line; E edits the top one', async () => {
    const sent: CueEdit[] = [];
    const m = mount(IMPORTED, 2, sent);
    const second = m.box().querySelector('.line[data-seg="1"]') as HTMLElement;
    second.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(m.input().value).toBe('ngắn hơn');
    m.input().dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, composed: true }),
    );
    expect(overlay!.editing).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true }));
    expect(m.input().value).toBe('người thứ nhất');
  });

  it('the stored index survives the overlay sorting the list', async () => {
    const sent: CueEdit[] = [];
    // File order differs from start order.
    const cues: Cue[] = [
      { start: 5, end: 6, source: '', text: 'sau' },
      { start: 1, end: 3, source: '', text: 'trước A' },
      { start: 1, end: 3, source: '', text: 'trước B' },
    ];
    const m = mount(cues, 2, sent);
    expect(m.text()).toBe('trước A\ntrước B');
    overlay!.edit(1);
    m.input().value = 'B mới';
    enter(m.input());
    await Promise.resolve();
    expect(sent[0]!.index).toBe(2);
    expect(applyCueEdit(cues, sent[0]!)!.map((c) => c.text)).toEqual(['sau', 'trước A', 'B mới']);
  });

  it('a refused save puts back that line only', async () => {
    const sent: CueEdit[] = [];
    const m = mount(IMPORTED, 2, sent, () => false);
    overlay!.edit(2);
    m.input().value = 'không lưu';
    enter(m.input());
    expect(m.text()).toBe('người thứ nhất\nngắn hơn\nkhông lưu');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(m.text()).toBe('người thứ nhất\nngắn hơn\nngười thứ hai');
  });

  it('a single line (scanned episode) is drawn and edited as before, its index included', async () => {
    const sent: CueEdit[] = [];
    const cues: Cue[] = [
      { start: 0, end: 1, source: 'a', text: 'một' },
      { start: 1, end: 2, source: 'b', text: 'hai' },
    ];
    const m = mount(cues, 1, sent);
    expect(m.text()).toBe('hai');
    expect(overlay!.edit(5)).toBe(true); // past the last line: the last (only) one
    m.input().value = 'HAI';
    enter(m.input());
    await Promise.resolve();
    expect(sent).toEqual([{ start: 1, end: 2, source: 'b', text: 'HAI', index: 1 }]);
  });
});

/** The same list as the service worker would send it again: new objects (structured clone), same content. */
const resent = (cues: Cue[]) => cues.map((c) => ({ ...c }));

describe('new cues arriving while the edit field is open', () => {
  it('Enter still sends the edit, with the stored index, and draws it', async () => {
    const sent: CueEdit[] = [];
    const m = mount(IMPORTED, 2, sent);
    expect(overlay!.edit(2)).toBe(true);
    m.input().value = 'đã sửa';
    // A "Dịch tiếp" run ends, or "Hiện bản dịch" is clicked again: the whole list comes again, as new objects.
    overlay!.update({ cues: resent(IMPORTED) });
    expect(overlay!.editing).toBe(true);
    enter(m.input());
    await Promise.resolve();
    expect(sent).toEqual([{ start: 1, end: 4, source: '', text: 'đã sửa', index: 2 }]);
    expect(m.text()).toBe('người thứ nhất\nngắn hơn\nđã sửa');
  });

  it('follows the line to its new index when the list sent changed order', async () => {
    const sent: CueEdit[] = [];
    const cues: Cue[] = [
      { start: 0, end: 1, source: 'a', text: 'một' },
      { start: 1, end: 2, source: 'b', text: 'hai' },
    ];
    const m = mount(cues, 1.5, sent);
    overlay!.edit();
    m.input().value = 'HAI';
    // A line was added in front (a "Dịch tiếp" that read more of the video).
    overlay!.update({ cues: [{ start: 3, end: 4, source: 'c', text: 'ba' }, ...resent(cues)] });
    enter(m.input());
    await Promise.resolve();
    expect(sent).toEqual([{ start: 1, end: 2, source: 'b', text: 'HAI', index: 2 }]);
    expect(m.text()).toBe('HAI');
  });

  it('a line gone from the new list is still sent, with its old index and times, for the service worker to find', async () => {
    const sent: CueEdit[] = [];
    const cues: Cue[] = [
      { start: 0, end: 1, source: 'a', text: 'một' },
      { start: 1, end: 2, source: 'b', text: 'hai' },
    ];
    const m = mount(cues, 1.5, sent);
    overlay!.edit();
    m.input().value = 'HAI';
    overlay!.update({ cues: [{ start: 0, end: 1, source: 'a', text: 'một' }] });
    enter(m.input());
    await Promise.resolve();
    expect(sent).toEqual([{ start: 1, end: 2, source: 'b', text: 'HAI', index: 1 }]);
  });
});

describe('the overlay moving to another video while the edit field is open', () => {
  /** Two videos with a box and metadata (happy-dom lays nothing out), `a` shown, `b` hidden until `swap`. */
  function page() {
    document.body.innerHTML = '<video id=a></video><video id=b></video>';
    const a = document.getElementById('a') as HTMLVideoElement;
    const b = document.getElementById('b') as HTMLVideoElement;
    const shown = new Set([a]);
    for (const v of [a, b]) {
      Object.defineProperty(v, 'readyState', { get: () => 4 });
      v.style.opacity = '1';
      v.getBoundingClientRect = () =>
        (shown.has(v)
          ? { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360, x: 0, y: 0 }
          : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }) as DOMRect;
      v.currentTime = 2;
    }
    (document as { elementsFromPoint?: unknown }).elementsFromPoint = () => [];
    const swap = () => {
      shown.delete(a);
      shown.add(b);
    };
    return { a, b, swap };
  }

  it('saves the line being typed, as Enter would, and draws it on the new overlay', async () => {
    const { a, b, swap } = page();
    const sent: CueEdit[] = [];
    const controller = createOverlayController(document, { onEdit: (e) => (sent.push(e), true) });
    const msg = { type: 'overlay-cues' as const, cues: IMPORTED, region: REGION, cueLeadSeconds: 0 };
    expect(controller.handle(msg)).toEqual({ ok: true });
    expect(controller.overlay!.video).toBe(a);
    expect(controller.overlay!.edit(2)).toBe(true);
    const host = () => document.querySelector(`[${OVERLAY_HOST_ATTR}]`) as HTMLElement;
    (host().shadowRoot!.querySelector('input.edit') as HTMLInputElement).value = 'đang gõ';
    swap();
    expect(controller.videoReplaced()).toBe(true);
    expect(controller.handle({ ...msg, cues: resent(IMPORTED) })).toEqual({ ok: true });
    expect(controller.overlay!.video).toBe(b);
    await Promise.resolve();
    expect(sent).toEqual([{ start: 1, end: 4, source: '', text: 'đang gõ', index: 2 }]);
    expect(controller.overlay!.cues.map((c) => c.text)).toEqual(['người thứ nhất', 'ngắn hơn', 'đang gõ', 'sau đó']);
    controller.dispose();
  });
});

describe('an edit left open when the field closes some other way than Esc', () => {
  function mountScoped(sent: Array<[CueEdit, unknown]>) {
    document.body.innerHTML = '<video id=v></video>';
    const video = document.getElementById('v') as HTMLVideoElement;
    video.currentTime = 2;
    let scope = { url: 'https://example.com/play?vid=1', episodeKey: 'ep-1' };
    overlay = createOverlay(
      video,
      { cues: IMPORTED, region: REGION, cueLeadSeconds: 0 },
      { onEdit: (e, s) => (sent.push([e, s]), true), editScope: () => scope },
    );
    const host = document.querySelector(`[${OVERLAY_HOST_ATTR}]`) as HTMLElement;
    const input = () => host.shadowRoot!.querySelector('input.edit') as HTMLInputElement | null;
    return {
      video,
      input,
      type(text: string) {
        expect(overlay!.edit(2)).toBe(true);
        input()!.value = text;
      },
      /** The page moves on to another video after the field opened. */
      moveOn() {
        scope = { url: 'https://example.com/play?vid=2', episodeKey: 'ep-2' };
      },
    };
  }
  const EDIT: CueEdit = { start: 1, end: 4, source: '', text: 'gõ dở', index: 2 };
  const SCOPE = { url: 'https://example.com/play?vid=1', episodeKey: 'ep-1' };

  it('the overlay is destroyed: saved with the scope taken when the field opened', async () => {
    const sent: Array<[CueEdit, unknown]> = [];
    const m = mountScoped(sent);
    m.type('gõ dở');
    m.moveOn();
    overlay!.destroy();
    overlay = null;
    await Promise.resolve();
    expect(sent).toEqual([[EDIT, SCOPE]]);
  });

  it('a scan starts: saved, the field is gone for good, and the video is not played', async () => {
    const sent: Array<[CueEdit, unknown]> = [];
    const m = mountScoped(sent);
    m.type('gõ dở');
    m.video.setAttribute('data-hardsub-scan', '1');
    await new Promise((r) => setTimeout(r, 0)); // the marker observer runs
    expect(overlay!.editing).toBe(false);
    expect(sent).toEqual([[EDIT, SCOPE]]);
    m.video.removeAttribute('data-hardsub-scan');
    await new Promise((r) => setTimeout(r, 0));
    expect(m.input()).toBeNull();
  });

  it('the translation is hidden or the style mode opens: saved', async () => {
    const sent: Array<[CueEdit, unknown]> = [];
    const m = mountScoped(sent);
    m.type('gõ dở');
    overlay!.toggle(false);
    overlay!.toggle(true);
    m.type('gõ lại');
    overlay!.styleMode(true);
    await Promise.resolve();
    expect(sent.map(([e]) => e.text)).toEqual(['gõ dở', 'gõ lại']);
  });

  it('commitEdit (pagehide) saves; Esc does not', async () => {
    const sent: Array<[CueEdit, unknown]> = [];
    const m = mountScoped(sent);
    m.type('gõ dở');
    m.input()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, composed: true }),
    );
    expect(overlay!.editing).toBe(false);
    expect(overlay!.commitEdit()).toBeNull();
    m.type('gõ dở');
    expect(overlay!.commitEdit()).toEqual(EDIT);
    overlay!.destroy();
    overlay = null;
    await Promise.resolve();
    expect(sent).toEqual([[EDIT, SCOPE]]);
  });
});
