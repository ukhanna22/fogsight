/** Service worker registration and install helpers. */
export function isStandalone(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

export function isIOS(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * Registers the service worker (production builds only). `onUpdateReady` is
 * called when a new version has been downloaded; calling the provided `apply`
 * activates it and reloads the page. The app only offers this while parked.
 */
export function registerServiceWorker(onUpdateReady: (apply: () => void) => void): void {
  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  let applying = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (applying) location.reload();
  });
  const go = async () => {
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      const apply = () => {
        applying = true;
        reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
      };
      const check = () => {
        if (reg.waiting && navigator.serviceWorker.controller) onUpdateReady(apply);
      };
      check();
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => {
          if (w.state === 'installed') check();
        });
      });
      setInterval(() => reg.update().catch(() => undefined), 30 * 60 * 1000);
    } catch {
      /* offline support unavailable; the app still works online */
    }
  };
  if (document.readyState === 'complete') void go();
  else window.addEventListener('load', () => void go());
}
