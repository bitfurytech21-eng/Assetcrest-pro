import { useEffect } from 'react';

/**
 * Loads the official tawk.to widget on public pages and inside the customer portal.
 * Configure VITE_TAWK_PROPERTY_ID and VITE_TAWK_WIDGET_ID in the deployment environment.
 */
export default function TawkToChat() {
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const w = window as unknown as {
      Tawk_API?: Record<string, unknown>;
      Tawk_LoadStart?: Date;
      __assetcrestTawkLoggerPatched?: boolean;
    };

    // Tawk.to's third-party widget logs routine transport reconnect telemetry via
    // `console.error("[Tawk/Logger]: Error report sent", true)`. Demote those
    // provider telemetry pings to debug so they do not surface as application errors.
    if (!w.__assetcrestTawkLoggerPatched && typeof console !== 'undefined' && typeof console.error === 'function') {
      w.__assetcrestTawkLoggerPatched = true;
      const originalConsoleError = console.error.bind(console);
      console.error = (...args: unknown[]) => {
        if (typeof args[0] === 'string' && args[0].startsWith('[Tawk/Logger]:')) {
          if (typeof console.debug === 'function') {
            console.debug(...args);
          }
          return;
        }
        originalConsoleError(...args);
      };
    }

    // Public embed IDs supplied for the official AssetCrest Tawk.to property.
    // Environment variables may override these defaults for staging or a replacement widget.
    const propertyId = (import.meta.env.VITE_TAWK_PROPERTY_ID || '6b08ea3c7b5efd3cb09191e5').trim();
    const widgetId = (import.meta.env.VITE_TAWK_WIDGET_ID || '1k8dd5vd3').trim();

    if (!propertyId || !widgetId) return;

    w.Tawk_API = w.Tawk_API || {};
    w.Tawk_LoadStart = w.Tawk_LoadStart || new Date();

    const scriptId = 'assetcrest-tawkto-widget';
    if (document.getElementById(scriptId)) return;

    const script = document.createElement('script');
    script.id = scriptId;
    script.async = true;
    script.src = `https://embed.tawk.to/${encodeURIComponent(propertyId)}/${encodeURIComponent(widgetId)}`;
    script.charset = 'UTF-8';
    script.setAttribute('crossorigin', '*');
    script.onerror = () => {
      script.remove();
    };
    document.body.appendChild(script);

    return () => {
      // Keep the provider widget alive during client-side route changes.
    };
  }, []);

  return null;
}
