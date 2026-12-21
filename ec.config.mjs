import { defineEcConfig } from 'astro-expressive-code';

export default defineEcConfig({
  themes: ['github-light', 'github-dark-default'],
  useDarkModeMediaQuery: false,
  themeCssRoot: 'html',
  themeCssSelector: (theme) =>
    theme.type === 'dark' ? '[data-theme="dark"]' : '[data-theme="light"]',
  styleOverrides: {
    borderRadius: '6px',
    borderWidth: '1px',
    borderColor: 'var(--border-hairline)',
    focusBorder: 'var(--accent)',
    codeBackground: ({ theme }) =>
      theme.type === 'dark'
        ? 'var(--bg-elevated, #1b2432)'
        : 'var(--bg-elevated, #ffffff)',
    codeFontFamily: 'var(--font-mono)',
    codeFontSize: '0.875rem',
    codeLineHeight: '1.65',
    uiFontFamily: 'var(--font-sans)',
    uiFontSize: '0.875rem',
    frames: {
      shadowColor: 'transparent',
      frameBoxShadowCssValue: 'none',
      editorTabBarBackground: 'var(--bg-surface)',
      editorTabBarBorderBottomColor: 'var(--border-hairline)',
      editorActiveTabBackground: 'var(--bg-elevated)',
      editorActiveTabForeground: 'var(--text-primary)',
      editorActiveTabIndicatorTopColor: 'var(--accent)',
      editorActiveTabIndicatorBottomColor: 'var(--bg-elevated)',
      terminalTitlebarBackground: 'var(--bg-surface)',
      terminalTitlebarBorderBottomColor: 'var(--border-hairline)',
      terminalTitlebarForeground: 'var(--text-muted)',
      terminalBackground: 'var(--bg-elevated)',
      tooltipSuccessBackground: '#157347',
      tooltipSuccessForeground: '#ffffff',
    },
  },
});
