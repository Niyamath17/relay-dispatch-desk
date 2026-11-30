import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // The UI calls /api/*; Vite forwards it to the Express server, so no CORS setup is needed.
    proxy: { '/api': `http://localhost:${process.env.API_PORT ?? 4000}` },
  },
});
