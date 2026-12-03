/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        background: "rgb(var(--orbit-bg) / <alpha-value>)",
        surface: {
          DEFAULT: "rgb(var(--orbit-surface) / <alpha-value>)",
          elevated: "rgb(var(--orbit-surface-elevated) / <alpha-value>)",
          hover: "rgb(var(--orbit-surface-hover) / <alpha-value>)",
          active: "rgb(var(--orbit-surface-active) / <alpha-value>)",
          muted: "rgb(var(--orbit-surface-muted) / <alpha-value>)",
          inset: "rgb(var(--orbit-surface-inset) / <alpha-value>)",
        },
        border: {
          subtle: "var(--orbit-border-subtle)",
          light: "var(--orbit-border-light)",
        },
        fg: {
          DEFAULT: "rgb(var(--orbit-fg) / <alpha-value>)",
          secondary: "rgb(var(--orbit-fg-secondary) / <alpha-value>)",
          muted: "rgb(var(--orbit-fg-muted) / <alpha-value>)",
          subtle: "rgb(var(--orbit-fg-subtle) / <alpha-value>)",
        },
        fill: {
          subtle: "var(--orbit-fill-subtle)",
          hover: "var(--orbit-fill-hover)",
          strong: "var(--orbit-fill-strong)",
        },
        accent: {
          s3: "#f59e0b",      // Amber
          sftp: "#38bdf8",    // Sky blue
          brand: "#6366f1",   // Indigo
        }
      },
      fontFamily: {
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          '"SF Pro Text"',
          '"Segoe UI"',
          "Roboto",
          "sans-serif"
        ],
        mono: [
          '"SF Mono"',
          '"JetBrains Mono"',
          "Menlo",
          "Monaco",
          "Consolas",
          "monospace"
        ]
      }
    },
  },
  plugins: [],
}
