import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import type { CueEdit, SaveEditResult } from '../../lib/cue-edit';
import { prepareDubCues, speechText } from '../../lib/dub';
import { createDubDriver, type DubSynth, type DubUtterance } from '../../lib/dub-driver';
import { t } from '../../lib/i18n';
import { createOverlayController, type EditScope } from '../../lib/overlay';
import { createEpisodeFollower } from '../../lib/overlay-follow';
import {
  createClipPlayer,
  createSpeechifySynth,
  speechifyVoiceId,
  speechifyVoices,
  type SpeechifyTtsMsg,
  type SpeechifyTtsReply,
} from '../../lib/speechify';
import { formatVideoCensus, videoCensus } from '../../lib/video-target';
import {
  type CaptionStylePutMsg,
  type DubOptions,
  isOverlayDubMsg,
  isOverlayMsg,
  isOverlayStyleMsg,
  isOverlayToggleMsg,
  type DubDiagMsg,
  type DubVoiceToldMsg,
  type DubStatus,
  type OverlayCuesMsg,
  type OverlayEditMsg,
  type OverlayDiagMsg,
  type OverlayLookupMsg,
  type OverlayMsg,
  type OverlayReply,
} from '../../lib/overlay-protocol';

/** How often the page URL is checked for a change of video (sites that change video without a reload). */
const FOLLOW_MS = 500;
/** EXPERIMENT: Speechify lines fetched ahead of the playhead. */
const PREFETCH_LINES = 6;

/**
 * Events after which cues waiting for a video try again at once, rather than at the next tick: a video got metadata or
 * started playing (media events do not bubble, so they are caught in the capture phase), or the page became visible.
 */
const WAIT_MEDIA_EVENTS = ['loadedmetadata', 'loadeddata', 'playing', 'resize'] as const;

/**
 * Translation overlay content script (A-06). Not listed in the manifest and no host permission is requested:
 * after the user clicks the extension action, the service worker injects it with the `activeTab` grant:
 *
 *   await chrome.scripting.executeScript({ target: { tabId }, files: ['content-scripts/overlay.js'] });
 *   await chrome.tabs.sendMessage(tabId, { type: 'overlay-cues', cues, region, cueLeadSeconds });
 *
 * Injecting twice is harmless (the second run does nothing). Message shapes: `lib/overlay-protocol.ts`.
 *
 * Cues that find no video to draw on (none shown, in view and with metadata yet) are kept, and the reply says
 * `pending`: the follower waits for a video, bounded (lib/overlay-follow.ts), and reports how the wait ended as a
 * diagnostic line (`overlay-diag`).
 *
 * Once it has shown cues, it follows the page URL (lib/overlay-follow.ts): another video hides them and shows that
 * video's saved translation, if any. A full page reload ends the script; clicking the action shows them again.
 *
 * Auto-show (B-07, lib/autoshow.ts): on an origin the user granted, the service worker also registers this script to
 * run on every page load. So on start it asks for the page's saved translation itself (`follower.start`) and draws
 * nothing, and fetches nothing, when there is none. When injected by a click, the cues sent right after win.
 *
 * The user can edit the line on screen (B-06: `E` or a click). The edit goes to the service worker, which saves it
 * into the episode (`overlay-edit`); content scripts do not write the store themselves, so every episode write stays
 * in one place. The page URL and episode are taken when the edit field opens (`editScope`): an edit left open when
 * the overlay goes away (another video, a scan, the page hidden by `pagehide`) is saved, and goes to the episode its
 * line came from, not to the one the page has moved to. Only Esc throws it away.
 *
 * Fullscreen (B-08, lib/overlay-host.ts): when the site's player goes fullscreen, the overlay moves inside it (only the
 * fullscreen element is rendered then) and back out on exit. Nothing to wire here: the overlay does it itself.
 *
 * Dubbing (B-11, lib/dub-driver.ts): reads the overlay's lines aloud with the page's speechSynthesis. Turned on and off
 * by `overlay-dub` (popup toggle or the `toggle-dub` shortcut, through the service worker); `overlay-cues` carries the
 * stored choice too, so auto-show and a video change keep it. It reads whether the translation is shown or hidden.
 *
 * Shortcuts (lib/commands.ts): Chrome owns the keys (manifest `commands`) and the service worker sends `overlay-toggle`
 * here; this script listens to no toggle key, so a key the user rebinds never toggles twice. `E` (edit) stays a page
 * key: it acts on the line under the user's eyes.
 *
 * Caption style (C-11, lib/caption-layout.ts): `overlay-cues` carries the site's style. `overlay-style` (popup button or
 * the `caption-style` shortcut, through the service worker) turns the style mode on or off; what the user changes there
 * goes back to the service worker (`caption-style-put`), which stores it for the site.
 *
 * Scans (lib/page-scan.ts marks the scanned video with `data-hardsub-scan`): while a video carries the mark, as in a
 * "Quét lại" of an episode already shown, the overlay draws nothing (the tab capture would record it inside the OCR
 * crop) and the dubbing reads nothing. Both come back when the mark goes (scan ended or stopped).
 */
export default defineContentScript({
  registration: 'runtime',
  main(ctx) {
    const g = globalThis as { __hardsubOverlay?: boolean };
    if (g.__hardsubOverlay) return;
    g.__hardsubOverlay = true;

    // Both run only after a user action, so `follower` (declared below) exists by then.
    const editScope = (): EditScope => {
      const scope: EditScope = { url: location.href };
      const key = follower.episodeKey;
      if (key) scope.episodeKey = key;
      return scope;
    };
    const onEdit = async (edit: CueEdit, scope: EditScope = editScope()): Promise<boolean> => {
      const msg: OverlayEditMsg = { to: 'bg', type: 'overlay-edit', url: scope.url, edit };
      if (scope.episodeKey) msg.episodeKey = scope.episodeKey;
      const reply = (await browser.runtime.sendMessage(msg)) as SaveEditResult | undefined;
      if (!reply?.ok) {
        console.warn('overlay: the edited line was not saved', reply);
        return false;
      }
      // Into the cues kept for a redraw only while they are still that episode's.
      if (follower.episodeKey === scope.episodeKey) follower.edited(edit);
      return true;
    };
    // Caption style (C-11): changes go to the service worker, which stores them for this site.
    const onStyle = (style: CaptionStylePutMsg['style']) => {
      const msg: CaptionStylePutMsg = { to: 'bg', type: 'caption-style-put', url: location.href, style };
      void Promise.resolve(browser.runtime.sendMessage(msg)).catch((e) =>
        console.warn('overlay: the caption style was not saved', e),
      );
    };
    const controller = createOverlayController(document, {
      onEdit,
      editScope,
      editHint: t('overlayEditHint'),
      onStyle,
      styleText: (key) => t(key),
      // A scan started or ended (the overlay already hid or showed itself): stop or resume the voice now, not at the
      // next animation frame. `dub` is declared below; this runs only once an overlay exists.
      onScanning: () => dub.sync(),
    });

    const pageSynth = (globalThis as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
    // EXPERIMENT (lib/speechify.ts): the browser's voices plus Speechify's, fetched through the service worker.
    const synth = createSpeechifySynth({
      base: pageSynth as unknown as DubSynth | undefined,
      browserUtterance: (text) => new SpeechSynthesisUtterance(text) as unknown as DubUtterance,
      fetchAudio: async (text, voice) => {
        const msg: SpeechifyTtsMsg = { to: 'bg', type: 'speechify-tts', text, voice };
        return (
          ((await browser.runtime.sendMessage(msg)) as SpeechifyTtsReply | undefined) ?? {
            ok: false,
            error: 'no reply',
          }
        );
      },
      player: createClipPlayer(),
      log: (line) => console.debug(line),
      onError(reason) {
        // EXPERIMENT: say why on the overlay, at most once every 10 s.
        const now = Date.now();
        if (now - lastSpeechifyError < 10_000) return;
        lastSpeechifyError = now;
        controller.overlay?.notice(
          t(
            'speechifyError',
            reason === 'not-allowed'
              ? t('speechifyBlocked')
              : reason === 'rate-limited'
                ? t('speechifyRateLimited')
                : reason,
          ),
          8000,
        );
      },
    });
    let lastSpeechifyError = 0;
    /** The Speechify voice id the user chose for dubbing, from the last options applied. */
    let speechifyChoice: string | undefined;
    const activation = (navigator as { userActivation?: { isActive: boolean; hasBeenActive: boolean } }).userActivation;
    const dub = createDubDriver({
      synth,
      // A plain object: the Speechify synth makes the real SpeechSynthesisUtterance for browser voices only.
      createUtterance: (text) => ({ text, lang: '', rate: 1, voice: null, onstart: null, onend: null, onerror: null }),
      source() {
        const o = controller.overlay;
        // While the page is scanned (a rescan with the translation up), nothing is read: the video runs at 8x and is
        // muted by the scan. With no source the driver stops the voice and gives back the volume it ducked; it
        // never touches `muted`, so the scan's mute stays. When the scan ends the source comes back by itself.
        if (!o || !o.video.isConnected || o.scanning) return null;
        return { video: o.video, cues: o.cues, lead: o.cueLeadSeconds, editing: o.editing, key: follower.episodeKey };
      },
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (id) => cancelAnimationFrame(id),
      setTimeout: (cb, ms) => window.setTimeout(cb, ms),
      clearTimeout: (id) => window.clearTimeout(id),
      now: () => performance.now(),
      // Without the API (not Chrome), assume a gesture: a volume change is then taken as the user's.
      userActive: () => activation?.isActive ?? true,
      hasBeenActive: () => activation?.hasBeenActive ?? true,
      onActivation(cb) {
        // Activation is granted before these events are dispatched, so speaking from here is allowed.
        const types = ['pointerdown', 'keydown'] as const;
        const fn = (e: Event) => {
          if (e.isTrusted) cb();
        };
        for (const type of types) window.addEventListener(type, fn, true);
        return () => {
          for (const type of types) window.removeEventListener(type, fn, true);
        };
      },
      report(line) {
        const msg: DubDiagMsg = { to: 'bg', type: 'dub-diag', line };
        void Promise.resolve(browser.runtime.sendMessage(msg)).catch(() => {});
      },
      notice(kind) {
        if (kind === 'no-voice') controller.overlay?.notice(t('dubNoticeNoVoice'), 8000);
        else controller.overlay?.notice(kind ? t('dubNoticeBlocked') : null, 0);
      },
      voiceMissing(choice, using) {
        // Told only once the overlay shows it; the worker remembers it so other pages stay quiet (C-06).
        const o = controller.overlay;
        if (!o) return false;
        o.notice(t('dubNoticeVoiceMissing', choice, using.name), 8000);
        const msg: DubVoiceToldMsg = { to: 'bg', type: 'dub-voice-told', voice: choice };
        void Promise.resolve(browser.runtime.sendMessage(msg)).catch(() => {});
        return true;
      },
    });
    /** Apply dubbing options and tell the user on the overlay what happened. */
    const setDub = async (opts: DubOptions, quiet = false): Promise<DubStatus> => {
      const was = dub.on;
      speechifyChoice = speechifyVoiceId(speechifyVoices().find((v) => v.name === opts.voice));
      const status = await dub.configure(opts);
      const o = controller.overlay;
      if (status.reason === 'no-voice') o?.notice(t('dubNoticeNoVoice'), 8000);
      else if (status.reason === 'no-synth') o?.notice(t('dubNoticeNoSynth'), 8000);
      else if (!quiet && status.on !== was) o?.notice(status.on ? t('dubNoticeOn') : t('dubNoticeOff'), 2000);
      return status;
    };
    /** The overlay's `handle`, also applying the dubbing choice that comes with the cues. */
    const handle = (msg: OverlayMsg): OverlayReply => {
      const reply = controller.handle(msg);
      if (msg.type === 'overlay-cues' && msg.dub) void setDub(msg.dub, true);
      dub.sync();
      return reply;
    };
    const follower = createEpisodeFollower({
      currentUrl: () => location.href,
      lookup: async (url) => {
        const msg: OverlayLookupMsg = { to: 'bg', type: 'overlay-lookup', url };
        return ((await browser.runtime.sendMessage(msg)) as OverlayCuesMsg | null | undefined) ?? null;
      },
      handle,
      overlayLost: () => !!controller.overlay && !controller.overlay.video.isConnected,
      overlayHidden: () => controller.videoReplaced(),
      now: () => Date.now(),
      visible: () => document.visibilityState === 'visible',
      census: () => formatVideoCensus(videoCensus(document)),
      watch(retry) {
        const fn = () => retry();
        for (const type of WAIT_MEDIA_EVENTS) document.addEventListener(type, fn, true);
        document.addEventListener('visibilitychange', fn);
        return () => {
          for (const type of WAIT_MEDIA_EVENTS) document.removeEventListener(type, fn, true);
          document.removeEventListener('visibilitychange', fn);
        };
      },
      report(line) {
        const msg: OverlayDiagMsg = { to: 'bg', type: 'overlay-diag', line };
        void Promise.resolve(browser.runtime.sendMessage(msg)).catch(() => {});
      },
    });
    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: unknown) => void) => {
      if (isOverlayStyleMsg(msg)) {
        sendResponse(controller.styleMode(msg));
        dub.sync();
        return;
      }
      if (isOverlayToggleMsg(msg)) {
        // The `toggle-overlay` shortcut, through the service worker. The page listens to no toggle key itself.
        sendResponse(controller.toggle());
        return;
      }
      if (isOverlayDubMsg(msg)) {
        void setDub(msg.dub).then(sendResponse);
        return true;
      }
      if (!isOverlayMsg(msg)) return;
      if (msg.type === 'overlay-cues') return void sendResponse(follower.show(msg));
      follower.removed();
      sendResponse(handle(msg));
    };
    browser.runtime.onMessage.addListener(onMessage);
    // ctx.setInterval stops by itself when the extension is reloaded.
    ctx.setInterval(() => void follower.tick(), FOLLOW_MS);
    // EXPERIMENT: fetch the next Speechify lines ahead of the playhead (a call takes 0.6 to 2 s).
    ctx.setInterval(() => {
      const o = controller.overlay;
      if (!dub.on || !speechifyChoice || !o || o.scanning) return;
      const now = o.video.currentTime + o.cueLeadSeconds;
      const next = prepareDubCues(o.cues)
        .filter((c) => c.end > now)
        .slice(0, PREFETCH_LINES)
        .map((c) => speechText(c.text!));
      synth.prefetch(next, speechifyChoice);
    }, 1000);
    void follower.start();
    // The tab is closing or navigating away: a line still being typed is saved, as Enter would. The message leaves
    // before the page goes; the reply may never come, which only matters for the redraw this page will not do.
    const onPageHide = () => void controller.overlay?.commitEdit();
    window.addEventListener('pagehide', onPageHide);
    // The extension was reloaded or updated: this copy can no longer talk to it, so clean up fully.
    ctx.onInvalidated(() => {
      browser.runtime.onMessage.removeListener(onMessage);
      window.removeEventListener('pagehide', onPageHide);
      follower.removed();
      dub.destroy();
      controller.dispose();
      g.__hardsubOverlay = false;
    });
  },
});
