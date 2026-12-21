import { resolve } from 'node:path';
import { defaultClientConditions } from 'vite';
import { defineConfig } from 'wxt';

export default defineConfig({
  hooks: {
    // Ship the license files in the package: the minified bundle drops the libraries' license comments.
    'build:publicAssets': (wxt, files) => {
      for (const f of ['LICENSE', 'THIRD-PARTY-LICENSES.md'])
        files.push({ absoluteSrc: resolve(wxt.config.root, f), relativeDest: f });
    },
  },
  vite: () => ({
    resolve: {
      // Use onnxruntime-web's "extern wasm" entry (ort.min.mjs). Its default entry also emits a hashed copy of the
      // 29 MB WASM into assets/ for when ort.env.wasm.wasmPaths is unset; ours is always set to /ort/ (offscreen
      // main.ts), so that copy was dead weight. See scripts/copy-ort.mjs for the files ORT really loads.
      conditions: ['onnxruntime-web-use-extern-wasm', ...defaultClientConditions],
    },
  }),
  manifest: {
    // User-facing strings live in public/_locales/vi/messages.json; read them with t() from lib/i18n.ts.
    name: '__MSG_extName__',
    description: '__MSG_extDescription__',
    default_locale: 'vi',
    permissions: ['tabCapture', 'offscreen', 'activeTab', 'storage', 'scripting'],
    // The OCR model is downloaded from Hugging Face on first run (about 6 MB).
    host_permissions: [
      'https://huggingface.co/*',
      'https://*.huggingface.co/*',
      'https://*.hf.co/*',
      // The translation providers. The service worker's translate step and the key test (popup, welcome page) call
      // them with the user's key (lib/llm.ts); the bench page uses the same calls, so it needs nothing extra.
      'https://generativelanguage.googleapis.com/*',
      'https://api.anthropic.com/*',
      'https://api.openai.com/*',
      // EXPERIMENT: Speechify voices for dubbing (lib/speechify.ts).
      'https://api.speechify.ai/*',
    ],
    // Never granted at install. Asked for one origin at a time: a custom OpenAI-compatible base URL (popup settings,
    // bench page), and a site where the user turns on auto-show (lib/autoshow.ts).
    optional_host_permissions: ['https://*/*'],
    content_security_policy: {
      // onnxruntime-web needs to compile WASM.
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    action: { default_title: '__MSG_extName__' },
    // Keyboard shortcuts, routed in lib/commands.ts. Invoking a command grants activeTab for that tab. The user changes
    // the keys at chrome://extensions/shortcuts. Chrome takes at most 4 suggested keys: `_execute_action` has none.
    // Not Alt+Shift+T: Chrome itself uses it (focus the toolbar) on Windows and Linux.
    commands: {
      // Show or hide the translation on the active tab; with none there, show its saved translation.
      'toggle-overlay': {
        suggested_key: { default: 'Alt+Shift+V' },
        description: '__MSG_commandToggleOverlay__',
      },
      // Open the popup. Chrome handles it; no key suggested (see above).
      _execute_action: {
        description: '__MSG_commandOpenPopup__',
      },
      // Start picking the subtitle region on the active tab.
      'pick-region': {
        suggested_key: { default: 'Alt+Shift+R' },
        description: '__MSG_commandPickRegion__',
      },
      // Turn dubbing (B-11) on or off on the active tab.
      'toggle-dub': {
        suggested_key: { default: 'Alt+Shift+D' },
        description: '__MSG_commandToggleDub__',
      },
      // Turn the caption style mode (C-11) on or off on the active tab.
      'caption-style': {
        suggested_key: { default: 'Alt+Shift+C' },
        description: '__MSG_commandCaptionStyle__',
      },
    },
  },
});
