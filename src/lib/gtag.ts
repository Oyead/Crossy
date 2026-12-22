export const GA_MEASUREMENT_ID = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;

declare global {
  interface Window {
    dataLayer?: unknown[][];
    gtag?: (...args: unknown[]) => void;
  }
}

export function initializeGA() {
  if (typeof window === "undefined" || !GA_MEASUREMENT_ID || window.gtag) return;

  window.dataLayer = window.dataLayer || [];
  window.gtag = (...args: unknown[]) => {
    window.dataLayer?.push(args);
  };
  window.gtag("js", new Date());
  window.gtag("config", GA_MEASUREMENT_ID, { send_page_view: false });
}

export function pageview(url: string) {
  if (typeof window === "undefined" || !GA_MEASUREMENT_ID) return;

  initializeGA();
  window.gtag?.("config", GA_MEASUREMENT_ID, { page_path: url });
}

export function trackEvent(name: string, params: Record<string, unknown> = {}) {
  if (typeof window === "undefined" || !GA_MEASUREMENT_ID) return;

  initializeGA();
  window.gtag?.("event", name, params);
}
