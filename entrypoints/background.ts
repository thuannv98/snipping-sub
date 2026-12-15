import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import type { OffscreenMsg, PopupMsg, Reply, VideoTimeMsg } from '../lib/messages';

/**
 * Chạy trong trang video. Tìm thẻ video nằm dưới vùng phụ đề đã khoanh (fx, fy là toạ độ tâm vùng,
 * tính theo tỉ lệ của khung nhìn). Một trang có thể chứa nhiều thẻ video, ví dụ video kế tiếp được
 * tải sẵn nhưng ẩn, nên không thể chỉ lấy thẻ to nhất.
 * Với start = false thì chỉ chấm điểm và mô tả, không đụng vào video.
 */
function pageScan(rate: number, seconds: number, fx: number, fy: number, start: boolean): { score: number; info: string } {
  const w = window as any;
  const isTop = window.top === window;
  const px = fx * innerWidth;
  const py = fy * innerHeight;
  const cands = [...document.querySelectorAll('video')]
    .map((v) => {
      const r = v.getBoundingClientRect();
      const cs = getComputedStyle(v);
      const shown = r.width > 50 && r.height > 50 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.01;
      const inView = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const contains = isTop && px >= r.left && px <= r.right && py >= r.top && py <= r.bottom;
      return { v, r, shown, inView, contains, playing: !v.paused };
    })
    .filter((c) => c.shown && c.inView > 0 && c.v.readyState >= 1);
  const total = document.querySelectorAll('video').length;
  if (!cands.length) return { score: 0, info: `${total} thẻ video, không thẻ nào đang hiển thị` };
  // Thẻ nằm trên cùng tại điểm đó được ưu tiên. Video tải sẵn thường đứng ở giây 0, nên thẻ đã chạy quá 1 giây cũng được cộng điểm.
  const stack = isTop ? document.elementsFromPoint(px, py) : [];
  const scoreOf = (c: (typeof cands)[number]) => {
    const depth = stack.indexOf(c.v);
    return (c.contains ? 1e9 : 0) + (c.playing ? 4e8 : 0) + (c.v.currentTime > 1 ? 2e8 : 0) + (depth >= 0 ? 1e8 / (depth + 1) : 0) + c.inView;
  };
  cands.sort((a, b) => scoreOf(b) - scoreOf(a));
  const best = cands[0]!;
  const v = best.v;
  const describe = (c: (typeof cands)[number]) =>
    `${Math.round(c.r.width)}x${Math.round(c.r.height)} tại (${Math.round(c.r.left)}, ${Math.round(c.r.top)}), ${c.contains ? 'dưới vùng phụ đề' : 'ngoài vùng phụ đề'}, ${c.playing ? 'đang phát' : 'tạm dừng'}, giây ${c.v.currentTime.toFixed(1)}/${Number.isFinite(c.v.duration) ? c.v.duration.toFixed(0) : '?'}, lớp ${stack.indexOf(c.v)}`;
  const info = `${total} thẻ video, ${cands.length} thẻ đang hiển thị${isTop ? '' : ' (trong iframe)'}. Chọn: ${describe(best)}.${cands.length > 1 ? ` Các thẻ khác: ${cands.slice(1, 4).map(describe).join(' | ')}` : ''}`;
  if (!start) return { score: scoreOf(best), info };

  w.__hardsubScan?.stop();
  const send = (t: number, r: number, done: boolean, note?: string) => (globalThis as any).chrome.runtime.sendMessage({ to: 'bg', type: 'vt', t, rate: r, req: rate, done, note }).catch(() => {});
  // Thử lần lượt từng thẻ theo điểm. Thẻ nào không chịu chạy sau 1,5 giây thì trả về như cũ và thử thẻ kế.
  const drive = (idx: number): void => {
    const el = cands[idx]!.v;
    const startAt = el.currentTime;
    const endAt = Math.min(startAt + seconds, Number.isFinite(el.duration) ? el.duration - 0.2 : Infinity);
    const wasMuted = el.muted;
    const wasPaused = el.paused;
    const began = performance.now();
    let last = startAt;
    let moving = false;
    // Số liệu để biết vì sao video không chạy nhanh như yêu cầu.
    let ticks = 0;
    let resets = 0;
    let waits = 0;
    let bufSum = 0;
    let lastT = startAt;
    let lastWall = performance.now();
    let why = 'người dùng bấm dừng';
    const waitAt: string[] = [];
    const onWaiting = () => {
      waits++;
      if (waitAt.length < 12) waitAt.push(el.currentTime.toFixed(0));
    };
    // Tốc độ đang đặt. Hạ xuống khi phần video đã tải về phía trước sắp cạn, để trình phát không bị khựng.
    let cur = rate;
    let slowTicks = 0;
    // Theo dõi từng khung hình thật sự được vẽ lên màn hình. Nếu hai khung liền nhau cách nhau quá xa
    // theo đồng hồ video thì đoạn ở giữa chưa hề hiện ra, tức là OCR không có cơ hội đọc nó.
    const holes: string[] = [];
    let holeSeconds = 0;
    let shown = 0;
    let prevMedia = -1;
    let alive = true;
    const onFrame = (_now: number, meta: { mediaTime: number }) => {
      if (!alive) return;
      shown++;
      const gap = meta.mediaTime - prevMedia;
      if (prevMedia >= 0 && gap > Math.max(1, cur * 0.2)) {
        holeSeconds += gap;
        if (holes.length < 12) holes.push(`${prevMedia.toFixed(1)}-${meta.mediaTime.toFixed(1)}`);
      }
      prevMedia = meta.mediaTime;
      (el as any).requestVideoFrameCallback(onFrame);
    };
    if ('requestVideoFrameCallback' in el) (el as any).requestVideoFrameCallback(onFrame);
    el.addEventListener('waiting', onWaiting);
    // Đánh dấu để đoạn mã chạy trong thế giới của trang tìm đúng thẻ này và khoá tốc độ.
    el.setAttribute('data-hardsub-scan', '1');
    const note = () => {
      const wall = (performance.now() - began) / 1000;
      return `dừng vì ${why}; yêu cầu ${rate}x, chạy thật ${((last - startAt) / Math.max(0.1, wall)).toFixed(1)}x; trang tự đặt lại tốc độ ${resets}/${ticks} nhịp; video phải chờ tải ${waits} lần; vùng đệm phía trước trung bình ${(bufSum / Math.max(1, ticks)).toFixed(1)} giây${waitAt.length ? ` (chờ tải ở giây ${waitAt.join(', ')})` : ''}; tự giảm tốc vì vùng đệm mỏng ${slowTicks}/${ticks} nhịp; số khung hình trình phát đã vẽ: ${shown}; đoạn video không được vẽ lên màn hình: ${holes.length ? `${holes.join(', ')} (tổng ${holeSeconds.toFixed(0)} giây)` : 'không có'}`;
    };
    const restore = (toStart: boolean) => {
      clearInterval(timer);
      alive = false;
      el.removeEventListener('waiting', onWaiting);
      el.removeAttribute('data-hardsub-scan');
      el.dispatchEvent(new CustomEvent('hardsub-unpin'));
      el.pause();
      el.playbackRate = 1;
      el.muted = wasMuted;
      if (toStart) el.currentTime = startAt;
      w.__hardsubScan = null;
    };
    el.muted = true;
    el.playbackRate = rate;
    void el.play().catch(() => {});
    const timer = setInterval(() => {
      // Một số trang tự đặt lại tốc độ hoặc tự tạm dừng: ép lại mỗi nhịp.
      ticks++;
      if (el.playbackRate !== cur) {
        resets++;
        el.playbackRate = cur;
      }
      if (el.paused && !el.ended) void el.play().catch(() => {});
      let ahead = 0;
      for (let i = 0; i < el.buffered.length; i++) {
        if (el.buffered.start(i) <= el.currentTime && el.buffered.end(i) >= el.currentTime) ahead = el.buffered.end(i) - el.currentTime;
      }
      bufSum += ahead;
      // Giữ ít nhất 1,5 giây thật của phần đã tải ở phía trước. Nếu phần đã tải đã phủ tới đích thì chạy hết tốc độ.
      const want = el.currentTime + ahead >= endAt - 0.3 ? rate : Math.max(1, Math.min(rate, Math.floor((ahead / 1.5) * 2) / 2));
      if (want < rate) slowTicks++;
      if (want !== cur) {
        cur = want;
        el.playbackRate = cur;
      }
      if (!moving) {
        if (el.currentTime - startAt > 0.05) moving = true;
        else if (performance.now() - began > 1500) {
          // Thẻ này đứng yên: nhiều khả năng là video tải sẵn hoặc đang bị ẩn.
          restore(false);
          if (wasPaused === false) void el.play().catch(() => {});
          if (idx + 1 < cands.length) drive(idx + 1);
          return;
        } else return; // chưa báo đồng hồ khi video chưa nhúc nhích
      }
      // Video lặp lại từ đầu, hoặc đã tới đích.
      const wrapped = el.currentTime + 1 < last;
      const done = wrapped || el.currentTime >= endAt || el.ended;
      if (done) why = wrapped ? `đồng hồ của video nhảy lùi từ giây ${last.toFixed(1)} về giây ${el.currentTime.toFixed(1)} (trang đã nạp lại hoặc lặp lại video)` : el.ended ? 'video đã hết' : 'đã quét đủ số giây yêu cầu';
      const nowWall = performance.now();
      const realRate = nowWall > lastWall ? Math.max(0, (el.currentTime - lastT) / ((nowWall - lastWall) / 1000)) : rate;
      lastT = el.currentTime;
      lastWall = nowWall;
      last = Math.max(last, el.currentTime);
      void send(last, Math.min(cur, realRate), done, done ? note() : undefined);
      if (done) restore(true);
    }, 50);
    w.__hardsubScan = {
      stop: () => {
        void send(last, 0, true, note());
        restore(true);
      },
    };
  };
  drive(0);
  return { score: scoreOf(best), info };
}

/**
 * Chạy trong thế giới JavaScript của chính trang video. Nhiều trình phát tự đặt tốc độ về 1x mỗi khi nó bị đổi.
 * Đoạn này đặt tốc độ bằng lệnh gốc của trình duyệt, rồi che thuộc tính playbackRate trên thẻ đó
 * để các lệnh đổi tốc độ của trang bị bỏ qua cho tới khi quét xong.
 */
function pagePin(rate: number): string {
  const v = document.querySelector('video[data-hardsub-scan]') as HTMLVideoElement | null;
  if (!v) return 'không thấy thẻ đã đánh dấu';
  const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
  if (!d?.set || !d.get) return 'không lấy được lệnh gốc';
  d.set.call(v, rate);
  Object.defineProperty(v, 'playbackRate', { configurable: true, get: () => d.get!.call(v), set: () => {} });
  v.addEventListener(
    'hardsub-unpin',
    () => {
      delete (v as any).playbackRate;
      d.set!.call(v, 1);
    },
    { once: true },
  );
  return 'đã khoá tốc độ';
}

function pageScanStop(): void {
  (window as any).__hardsubScan?.stop();
}


const OFFSCREEN_URL = 'offscreen.html';

async function ensureOffscreen(): Promise<void> {
  const contexts = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as any] });
  if (contexts.length > 0) return;
  await browser.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA' as any],
    justification: 'Giữ stream của tab để đọc phụ đề bằng OCR.',
  });
}

function toOffscreen(msg: OffscreenMsg): Promise<Reply> {
  return browser.runtime.sendMessage(msg) as Promise<Reply>;
}

async function handle(msg: PopupMsg): Promise<Reply> {
  await ensureOffscreen();
  if (msg.type === 'start' || msg.type === 'scan-start') {
    // Dừng phiên cũ trước: một tab chỉ có một phiên chụp tại một thời điểm.
    await toOffscreen({ to: 'offscreen', type: 'stop' });
    // Stream ID dùng một lần và hết hạn sau vài giây, nên lấy xong là chuyển ngay.
    const streamId = await browser.tabCapture.getMediaStreamId({ targetTabId: msg.tabId });
    const started = await toOffscreen({ to: 'offscreen', type: msg.type, streamId, settings: msg.settings });
    if (msg.type === 'start' || !started.ok) return started;

    // Quét trước: stream đã mở, giờ mới cho trang video tua. Làm ở đây thay vì trong popup,
    // vì popup có thể bị đóng trong lúc chờ OCR khởi động.
    const r = msg.settings.region;
    const fx = (r.x + r.w / 2) / 100;
    const fy = (r.y + r.h / 2) / 100;
    let error = '';
    let diag = '';
    try {
      // Bước 1: hỏi mọi khung trang xem khung nào có video nằm dưới vùng phụ đề.
      const probes = await browser.scripting.executeScript({ target: { tabId: msg.tabId, allFrames: true }, func: pageScan, args: [msg.rate, msg.seconds, fx, fy, false] });
      const best = probes.filter((p) => (p.result?.score ?? 0) > 0).sort((a, b) => b.result!.score - a.result!.score)[0];
      if (!best) {
        error = `Không tìm thấy video đang hiển thị trong trang (${probes.map((p) => p.result?.info ?? 'không đọc được').join(' | ')}).`;
      } else {
        // Bước 2: chỉ điều khiển video trong đúng khung đó.
        const run = await browser.scripting.executeScript({ target: { tabId: msg.tabId, frameIds: [best.frameId] }, func: pageScan, args: [msg.rate, msg.seconds, fx, fy, true] });
        diag = run[0]?.result?.info ?? '';
        const pin = await browser.scripting.executeScript({ target: { tabId: msg.tabId, frameIds: [best.frameId] }, world: 'MAIN', func: pagePin, args: [msg.rate] }).catch((e) => [{ result: `không khoá được: ${e instanceof Error ? e.message : String(e)}` }]);
        diag += ` Khoá tốc độ: ${pin[0]?.result}.`;
        await browser.storage.session.set({ scanTabId: msg.tabId, scanFrameId: best.frameId });
      }
    } catch (e) {
      error = `Không chạy được mã trong trang video: ${e instanceof Error ? e.message : String(e)}`;
    }
    await browser.storage.local.set({ scanDiag: error || diag });
    if (error) {
      await toOffscreen({ to: 'offscreen', type: 'scan-abort', error });
      return { ok: false, error };
    }
    return started;
  }
  if (msg.type === 'scan-stop') {
    const st = (await browser.storage.session.get(['scanTabId', 'scanFrameId'])) as { scanTabId?: number; scanFrameId?: number };
    if (st.scanTabId !== undefined) await browser.scripting.executeScript({ target: { tabId: st.scanTabId, frameIds: [st.scanFrameId ?? 0] }, func: pageScanStop }).catch(() => {});
    return toOffscreen({ to: 'offscreen', type: 'scan-stop' });
  }
  const { to: _to, ...action } = msg;
  return toOffscreen({ to: 'offscreen', ...action } as OffscreenMsg);
}

export default defineBackground(() => {
  browser.runtime.onMessage.addListener((msg: PopupMsg | VideoTimeMsg, _sender, sendResponse) => {
    if (msg?.to !== 'bg') return;
    if (msg.type === 'vt') {
      // Đồng hồ của video từ trang: chuyển tiếp cho offscreen, không cần trả lời.
      void browser.runtime.sendMessage({ ...msg, to: 'offscreen' }).catch(() => {});
      return;
    }
    handle(msg)
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    return true; // trả lời bất đồng bộ
  });
});
