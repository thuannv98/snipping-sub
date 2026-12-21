import { describe, expect, it } from 'vitest';
import {
  anchorOf,
  fontOf,
  isHardToRead,
  layoutCaption,
  placeBlock,
  regionInFrame,
  sanitizeCaptionStyle,
  videoFrameRect,
  wrapText,
  type CaptionLayout,
  type TextMeasure,
} from '../../lib/caption-layout';
import { createStore, DEFAULT_CAPTION_STYLE, MemoryStorage } from '../../lib/store';
import type { CaptionStyle } from '../../lib/types';

/** Fake measurement: every character is 0.5 em wide, the em read from the CSS font shorthand. */
const measure: TextMeasure = (text, font) => {
  const px = Number(/ ([\d.]+)px /.exec(font)?.[1]);
  return text.length * px * 0.5;
};

const style = (patch: Partial<CaptionStyle> = {}): CaptionStyle => ({ ...DEFAULT_CAPTION_STYLE, ...patch });

/** A layout as fractions of its frame, to compare frames of different sizes. */
function relative(l: CaptionLayout, w: number, h: number) {
  return {
    box: [l.box.left / w, l.box.top / h, l.box.width / w, l.box.height / h],
    lines: l.lines.map((x) => [x.text, x.x / w, x.y / h, x.width / w, x.height / h]),
    font: l.fontPx / h,
  };
}

function expectClose(a: unknown, b: unknown, eps = 1e-6): void {
  if (typeof a === 'number' && typeof b === 'number') return void expect(Math.abs(a - b)).toBeLessThan(eps);
  if (Array.isArray(a) && Array.isArray(b)) {
    expect(a.length).toBe(b.length);
    return a.forEach((x, i) => expectClose(x, b[i], eps));
  }
  if (a && typeof a === 'object' && b && typeof b === 'object') {
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    for (const k of Object.keys(a)) expectClose((a as any)[k], (b as any)[k], eps);
    return;
  }
  expect(a).toEqual(b);
}

const LONG = 'Ngươi nghĩ rằng ta sẽ để yên cho chuyện này trôi qua sao, khi cả nhà họ Lâm đều đang nhìn vào ta';

describe('layoutCaption', () => {
  it('gives the same proportional layout at 640x360 and 1920x1080', () => {
    for (const s of [
      style({ position: { x: 0.5, y: 0.9 } }),
      style({ position: { x: 0.3, y: 0.4 }, maxWidth: 0.5, align: 'left', outline: 0.08, bold: true }),
      style({ position: { x: 0.8, y: 0.2 }, maxWidth: 0.4, align: 'right', fontSize: 0.06 }),
      style(), // next to the region
    ]) {
      const small = layoutCaption({ style: s, frame: { width: 640, height: 360 }, text: LONG, measure });
      const big = layoutCaption({ style: s, frame: { width: 1920, height: 1080 }, text: LONG, measure });
      expect(small.lines.length).toBeGreaterThan(0);
      // The placement next to the region rounds to whole pixels, so allow a pixel at the small size.
      expectClose(relative(small, 640, 360), relative(big, 1920, 1080), s.position ? 1e-9 : 1 / 360);
    }
  });

  it('wraps a long line within the maximum width, and keeps every word', () => {
    const s = style({ position: { x: 0.5, y: 0.95 }, maxWidth: 0.6 });
    const l = layoutCaption({ style: s, frame: { width: 1280, height: 720 }, text: LONG, measure });
    expect(l.lines.length).toBeGreaterThan(1);
    expect(l.box.width).toBeLessThanOrEqual(0.6 * 1280 + 1e-9);
    for (const line of l.lines) {
      expect(line.width).toBeLessThanOrEqual(l.box.width - 2 * l.padX + 1e-9);
      expect(line.x).toBeGreaterThanOrEqual(l.box.left);
      expect(line.x + line.width).toBeLessThanOrEqual(l.box.left + l.box.width + 1e-9);
      expect(line.text).toBe(line.text.trim());
      expect(LONG.slice(line.start, line.end)).toBe(line.text);
    }
    expect(l.lines.map((x) => x.text).join(' ')).toBe(LONG);
    // Lines stack downwards without overlap, inside the box.
    for (let i = 1; i < l.lines.length; i++)
      expect(l.lines[i]!.y).toBeCloseTo(l.lines[i - 1]!.y + l.lines[i - 1]!.height);
    const last = l.lines.at(-1)!;
    expect(last.y + last.height).toBeLessThanOrEqual(l.box.top + l.box.height + 1e-9);
    // A short line is not stretched to the maximum width.
    const short = layoutCaption({ style: s, frame: { width: 1280, height: 720 }, text: 'Được.', measure });
    expect(short.lines).toHaveLength(1);
    expect(short.box.width).toBeLessThan(0.2 * 1280);
  });

  it('never lets the text overflow the frame, whatever the position', () => {
    const frame = { width: 800, height: 450 };
    for (const position of [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 0.02, y: 0.5 },
      { x: 0.98, y: 0.05 },
      { x: 0.5, y: 0.01 },
    ])
      for (const maxWidth of [0.3, 0.9, 1])
        for (const text of [LONG, 'Ừ.', 'Mộtchữrấtdàikhôngcókhoảngtrắngnàocảđểcắtthànhnhiềudòngkhácnhau']) {
          const l = layoutCaption({ style: style({ position, maxWidth, outline: 0.1 }), frame, text, measure });
          const what = `${JSON.stringify(position)} ${maxWidth} ${text.slice(0, 8)}`;
          expect(l.box.left, what).toBeGreaterThanOrEqual(0);
          expect(l.box.top, what).toBeGreaterThanOrEqual(0);
          expect(l.box.left + l.box.width, what).toBeLessThanOrEqual(frame.width + 1e-9);
          expect(l.box.top + l.box.height, what).toBeLessThanOrEqual(frame.height + 1e-9);
          for (const line of l.lines) {
            expect(line.x, what).toBeGreaterThanOrEqual(0);
            expect(line.x + line.width, what).toBeLessThanOrEqual(frame.width + 1e-9);
          }
        }
  });

  it('anchors the block by its centre-bottom, and aligns lines inside it', () => {
    const frame = { width: 1000, height: 500 };
    const s = style({ position: { x: 0.4, y: 0.7 }, maxWidth: 0.5 });
    const l = layoutCaption({ style: s, frame, text: LONG, measure });
    expect(l.box.left + l.box.width / 2).toBeCloseTo(400);
    expect(l.box.top + l.box.height).toBeCloseTo(350);
    expectClose(anchorOf(l.box, frame), s.position);
    const left = layoutCaption({ style: { ...s, align: 'left' }, frame, text: LONG, measure });
    const right = layoutCaption({ style: { ...s, align: 'right' }, frame, text: LONG, measure });
    const last = (x: CaptionLayout) => x.lines.at(-1)!;
    expect(last(left).x).toBeCloseTo(left.box.left + left.padX);
    expect(last(right).x + last(right).width).toBeCloseTo(right.box.left + right.box.width - right.padX);
    expect(last(left).x).toBeLessThan(last(l).x);
    expect(last(l).x).toBeLessThan(last(right).x);
  });

  it('without a position, sits just above the subtitle region like before', () => {
    const frame = { width: 1000, height: 500 };
    const region = { x: 0.1, y: 0.8, w: 0.8, h: 0.12 };
    const l = layoutCaption({ style: style(), frame, text: 'Câu một', measure, region });
    expect(l.box.top + l.box.height).toBeLessThanOrEqual(region.y * frame.height);
    expect(l.box.left + l.box.width / 2).toBeCloseTo(500, 0);
    // No room above a region at the top: below it.
    const top = { x: 0.1, y: 0.0, w: 0.8, h: 0.1 };
    const b = placeBlock({}, frame, { width: 100, height: 40 }, top);
    expect(b.top).toBeGreaterThanOrEqual(0.1 * frame.height);
  });

  it('scales the font with the frame height and the notice scale', () => {
    const l = layoutCaption({ style: style(), frame: { width: 640, height: 360 }, text: 'a', measure });
    expect(l.fontPx).toBeCloseTo(0.045 * 360);
    const n = layoutCaption({ style: style(), frame: { width: 640, height: 360 }, text: 'a', measure, scale: 0.5 });
    expect(n.fontPx).toBeCloseTo(0.0225 * 360);
    expect(l.font).toBe(fontOf(style(), l.fontPx));
    expect(fontOf(style({ bold: true, font: 'serif' }), 20)).toMatch(/^700 20px Georgia/);
  });
});

describe('wrapText', () => {
  const w = (s: string) => s.length;
  it('breaks at newlines and spaces, and inside a word only when it must', () => {
    expect(wrapText('ab cd ef', 5, w).map((l) => l.text)).toEqual(['ab cd', 'ef']);
    expect(wrapText('ab\ncd', 10, w).map((l) => l.text)).toEqual(['ab', 'cd']);
    expect(wrapText('abcdefg', 3, w).map((l) => l.text)).toEqual(['abc', 'def', 'g']);
    expect(wrapText('  ab   cd ', 4, w).map((l) => [l.text, l.start, l.end])).toEqual([
      ['ab', 2, 4],
      ['cd', 7, 9],
    ]);
  });
});

describe('videoFrameRect and regionInFrame', () => {
  it('finds the picture inside a letterboxed element', () => {
    const box = { left: 10, top: 20, width: 1000, height: 400 };
    expect(videoFrameRect(box, 1920, 1080)).toEqual({
      left: 154.44444444444446,
      top: 20,
      width: 711.1111111111111,
      height: 400,
    });
    expect(videoFrameRect(box, 1920, 1080, 'fill')).toEqual(box);
    expect(videoFrameRect(box, 0, 0)).toEqual(box);
    const f = videoFrameRect(box, 1000, 1000);
    const r = regionInFrame(box, f, { x: 0.3, y: 0.8, w: 0.4, h: 0.1 });
    expect(r.x * f.width + f.left).toBeCloseTo(box.left + 0.3 * box.width);
    expect(r.y).toBeCloseTo(0.8);
    expect(r.w * f.width).toBeCloseTo(0.4 * box.width);
  });
});

describe('videoFrameRect with a DOMRect', () => {
  it('copies it field by field: its fields are prototype getters, which a spread drops (YouTube, object-fit cover)', () => {
    // What getBoundingClientRect returns: the fields live on the prototype, not on the object.
    class FakeDomRect {
      get left() {
        return 16;
      }
      get top() {
        return 68;
      }
      get width() {
        return 880;
      }
      get height() {
        return 660;
      }
    }
    const dom = new FakeDomRect() as unknown as { left: number; top: number; width: number; height: number };
    expect({ ...dom }).toEqual({}); // why the old `{ ...box }` broke
    const whole = { left: 16, top: 68, width: 880, height: 660 };
    expect(videoFrameRect(dom, 320, 240, 'cover')).toEqual(whole);
    expect(videoFrameRect(dom, 0, 0)).toEqual(whole);
    // The contain path computes its own rectangle, so it was never affected.
    expect(videoFrameRect(dom, 880, 660, 'contain')).toEqual(whole);
  });
});

describe('caption style storage', () => {
  it('cleans up what is stored and falls back to the default', () => {
    const s = sanitizeCaptionStyle(
      { fontSize: 5, color: 'red', font: 'comic', align: 'right', position: { x: 1.5, y: -1 }, bold: true },
      DEFAULT_CAPTION_STYLE,
    );
    expect(s.fontSize).toBe(0.12);
    expect(s.color).toBe(DEFAULT_CAPTION_STYLE.color);
    expect(s.font).toBe(DEFAULT_CAPTION_STYLE.font);
    expect(s.align).toBe('right');
    expect(s.bold).toBe(true);
    expect(s.position).toEqual({ x: 1, y: 0 });
    expect(sanitizeCaptionStyle(null, DEFAULT_CAPTION_STYLE)).toEqual(DEFAULT_CAPTION_STYLE);
  });

  it('stores per site, and null goes back to the default', async () => {
    const store = createStore(new MemoryStorage());
    expect(await store.getCaptionStyle('https://www.douyin.com/video/1')).toEqual(DEFAULT_CAPTION_STYLE);
    const mine = style({ position: { x: 0.5, y: 0.5 }, color: '#FFEE00' });
    expect(await store.putCaptionStyle('https://www.douyin.com/video/1', mine)).toEqual({ ...mine, color: '#ffee00' });
    expect((await store.getCaptionStyle('https://www.douyin.com/video/2')).position).toEqual({ x: 0.5, y: 0.5 });
    expect(await store.getCaptionStyle('https://www.youtube.com/')).toEqual(DEFAULT_CAPTION_STYLE);
    expect(await store.putCaptionStyle('https://www.douyin.com/', null)).toEqual(DEFAULT_CAPTION_STYLE);
    expect(await store.getCaptionStyle('https://www.douyin.com/video/1')).toEqual(DEFAULT_CAPTION_STYLE);
  });

  it('flags a style with neither box nor outline', () => {
    expect(isHardToRead(style())).toBe(false);
    expect(isHardToRead(style({ backgroundOpacity: 0 }))).toBe(true);
    expect(isHardToRead(style({ backgroundOpacity: 0, outline: 0.05 }))).toBe(false);
  });
});
