import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Dummy values so the Zod env schema validates without a real .env or DB.
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      DATABASE_URL: "mysql://test:test@localhost:3306/test",
      DATABASE_HOST: "localhost",
      DATABASE_PORT: "3306",
      DATABASE_USER: "test",
      DATABASE_PASSWORD: "test",
      DATABASE_NAME: "test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      PANEL_API_BASE_URL: "https://panel.test",
      PANEL_URL: "http://localhost:5173",
      PUBLIC_URL: "https://hooks.example.com",
      SHOPIFY_API_KEY: "platform-api-key",
      SHOPIFY_API_SECRET: "platform-app-secret-123",
      CORS_ORIGIN: "http://localhost:5173",
      GOOGLE_CLIENT_ID: "google-client-id.apps.googleusercontent.com",
      GOOGLE_CLIENT_SECRET: "google-client-secret",
    },
  },
});
