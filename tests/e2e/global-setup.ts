import { execSync } from 'node:child_process';

/**
 * The overlay tests load the built content script (`.output/chrome-mv3/content-scripts/overlay.js`), the exact file
 * the service worker injects, so build the extension first. The build takes about a second.
 */
export default function globalSetup(): void {
  execSync('npx wxt build', { stdio: 'ignore' });
}
