/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        'editor-bg': 'var(--vscode-editor-background, #0a0a0a)',
        'editor-fg': 'var(--vscode-editor-foreground, #f5f5f5)',
      },
    },
  },
  plugins: [],
};
