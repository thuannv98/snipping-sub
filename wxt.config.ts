import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: 'Dịch phụ đề hardsub',
    description: 'Quét phụ đề in cứng trên video bằng OCR, dịch cả tập sang tiếng Việt.',
    // User-facing strings live in public/_locales/vi/messages.json; read them with t() from lib/i18n.ts.
    default_locale: 'vi',
    permissions: ['tabCapture', 'offscreen', 'activeTab', 'storage', 'scripting'],
    // The OCR model is downloaded from Hugging Face on first run (about 6 MB).
    host_permissions: [
      'https://huggingface.co/*',
      'https://*.huggingface.co/*',
      'https://*.hf.co/*',
      // The translation bench page (M0.2) calls the LLM provider APIs directly.
      'https://generativelanguage.googleapis.com/*',
      'https://api.anthropic.com/*',
      'https://api.openai.com/*',
    ],
    // For a custom base URL on the bench page: permission is requested when Run is clicked.
    optional_host_permissions: ['https://*/*'],
    content_security_policy: {
      // onnxruntime-web needs to compile WASM.
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    action: { default_title: 'Dịch phụ đề hardsub' },
    // Start picking the subtitle region on the active tab. Invoking a command grants activeTab for that tab.
    commands: {
      'pick-region': {
        suggested_key: { default: 'Alt+Shift+R' },
        description: '__MSG_commandPickRegion__',
      },
    },
  },
});
