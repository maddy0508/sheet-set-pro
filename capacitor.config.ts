import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'au.com.mitchellsmetalroofing.sheetsetpro',
  appName: 'Sheet Set Pro',
  webDir: 'dist',
  // The WebView gets a secure origin, which the service worker and the offline cache require.
  server: { androidScheme: 'https', iosScheme: 'https' },
  android: { allowMixedContent: false },
};

export default config;
