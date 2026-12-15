import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: {
    name: 'Hardsub spike (M0.3)',
    description: 'Bản thử: chụp tab, crop vùng phụ đề, OCR tiếng Trung, đo độ trễ.',
    permissions: ['tabCapture', 'offscreen', 'activeTab', 'storage', 'scripting'],
    // Model OCR được tải từ Hugging Face ở lần chạy đầu (khoảng 6 MB).
    host_permissions: [
      'https://huggingface.co/*',
      'https://*.huggingface.co/*',
      'https://*.hf.co/*',
      // Trang thử dịch (M0.2) gọi thẳng API của nhà cung cấp LLM.
      'https://generativelanguage.googleapis.com/*',
      'https://api.anthropic.com/*',
      'https://api.openai.com/*',
    ],
    // Cho base URL tự nhập ở trang thử dịch: xin quyền lúc bấm Chạy.
    optional_host_permissions: ['https://*/*'],
    content_security_policy: {
      // onnxruntime-web cần biên dịch WASM.
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
    action: { default_title: 'Hardsub spike' },
  },
});
