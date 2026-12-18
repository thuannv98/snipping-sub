import { execSync } from 'node:child_process';

/**
 * The overlay and region picker tests load the built content scripts (`.output/chrome-mv3/content-scripts/*.js`),
 * the exact files the extension injects, so build the extension first. The build takes about a second.
 */
export default function globalSetup(): void {
  execSync('npx wxt build', { stdio: 'ignore' });
}
