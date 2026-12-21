import { acceptSyntheticEventsForTests } from '../../lib/overlay';

/**
 * Unit test hooks for the overlay (lib/overlay.ts), imported for their effect. The overlay's shadow root is closed and
 * it ignores events not made by the user; these tests read its DOM through `host.shadowRoot` and drive it with
 * `dispatchEvent`, so: every shadow root is made open, and synthetic events are accepted.
 */
const attach = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init: ShadowRootInit) {
  return attach.call(this, { ...init, mode: 'open' });
};
acceptSyntheticEventsForTests();
