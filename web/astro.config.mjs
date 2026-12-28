import { envField, defineConfig } from 'astro/config';
import node from '@astrojs/node';
import svelte from '@astrojs/svelte';

export default defineConfig({
  env: {
    schema: {
      DATA_SERVICE_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      CLERX_DASHBOARD_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      CLERX_DASHBOARD_TOKEN: envField.string({ context: 'server', access: 'secret', sensitive: true, optional: true }),
    },
  },
  output: 'server',
  adapter: node({ mode: 'standalone' }),
  integrations: [svelte()],
  vite: {
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [{ name: 'chart-renderer', test: /[\\/]node_modules[\\/]zrender[\\/]/ }],
          },
        },
      },
    },
  },
});
