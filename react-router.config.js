import process from "node:process";
import { vercelPreset } from "@vercel/react-router/vite";

// Shopify CLI terminates HTTPS before forwarding to the local Vite server.
// Trust only this dev session's host, never a wildcard covering other tunnels.
const appUrl =
  process.env.NODE_ENV === "development" && process.env.SHOPIFY_APP_URL
    ? new URL(process.env.SHOPIFY_APP_URL)
    : null;

export default {
  ssr: true,
  allowedActionOrigins:
    appUrl?.protocol === "https:" &&
    (appUrl.hostname === "localhost" ||
      /^[a-z0-9-]+\.trycloudflare\.com$/.test(appUrl.hostname))
      ? [appUrl.host]
      : [],
  presets: [vercelPreset()],
};
