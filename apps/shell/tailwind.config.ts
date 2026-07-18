import type { Config } from "tailwindcss";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      fontFamily: {
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "Helvetica Neue",
          "Inter",
          "system-ui",
          "sans-serif",
        ],
        mono: ["SFMono-Regular", "JetBrains Mono", "ui-monospace", "monospace"],
      },
      colors: {
        holo: {
          cyan: "#7af6ff",
          ring: "#80f3ff",
          bg: "rgba(8,12,18,0.78)",
        },
      },
      keyframes: {
        breathe: {
          "0%,100%": { opacity: "0.85" },
          "50%": { opacity: "1" },
        },
        pulse: {
          "0%,100%": { opacity: "1" },
          "50%": { opacity: "0.4" },
        },
      },
      animation: {
        breathe: "breathe 3.5s ease-in-out infinite",
        pulse: "pulse 1.5s ease-in-out infinite",
      },
    },
  },
  plugins: [],
} satisfies Config;
