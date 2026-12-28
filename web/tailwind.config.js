/** @type {import('tailwindcss').Config} */
export default {
  darkMode: 'class',
  content: ['./src/**/*.{astro,html,svelte,ts,tsx,js}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Plus Jakarta Sans', 'system-ui', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'monospace'],
      },
      colors: {
        clerx: {
          50: '#f8fafc',
          100: '#f1f5f9',
          200: '#e2e8f0',
          300: '#cbd5e1',
          400: '#94a3b8',
          500: '#64748b',
          600: '#475569',
          700: '#334155',
          800: '#1e293b',
          900: '#0f172a',
          950: '#020617',
        },
        brand: {
          dark: '#0f172a',
          light: '#22d3ee',
          subtle: '#f1f5f9',
          border: '#cbd5e1',
        },
        success: {
          500: '#059669',
          subtle: '#ecfdf5',
          border: '#a7f3d0',
        },
        warning: {
          500: '#d97706',
          subtle: '#fffbeb',
          border: '#fcd34d',
        },
        // CSS variable mappings for design system
        'clerx-surface': 'var(--clerx-surface)',
        'clerx-surface-hover': 'var(--clerx-surface-hover)',
        'clerx-border': 'var(--clerx-border)',
        'clerx-text': 'var(--clerx-text)',
        'clerx-text-muted': 'var(--clerx-text-muted)',
      },
      animation: {
        'fade-in-up': 'fadeInUp 0.7s ease-out forwards',
        'fade-in': 'fadeIn 0.5s ease-out forwards',
        float: 'float 6s ease-in-out infinite',
      },
      keyframes: {
        fadeInUp: {
          '0%': { opacity: '0', transform: 'translateY(24px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-12px)' },
        },
      },
      backdropBlur: {
        xs: '2px',
      },
      boxShadow: {
        'clerx-shadow': '0 10px 30px -10px rgba(15, 23, 42, 0.08)',
        'clerx-shadow-hover': '0 20px 40px -15px rgba(15, 23, 42, 0.12)',
      },
    },
  },
  plugins: [],
}
