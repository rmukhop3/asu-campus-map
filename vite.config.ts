import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { voidPlugin } from 'void';

export default defineConfig({
  plugins: [voidPlugin()],
  environments: {
    // Two HTML pages; scoped to the browser build so the Worker build keeps its own entry.
    client: {
      build: {
        rollupOptions: {
          input: {
            main: resolve(import.meta.dirname, 'index.html'),
            campus3d: resolve(import.meta.dirname, 'campus-3d.html'),
          },
        },
      },
    },
  },
});
