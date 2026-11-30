// Palette and four-layer typography inspired by Anarcadia/chuanban-antigravity-theme-patch (MIT License).
(() => {
  const THEME_CSS = `
    @font-face {
      font-family: 'Anthropic Serif';
      src: local('AnthropicSerifWebWeb-TextRegular'), local('AnthropicSerifWebWeb-TextLight'), local('Anthropic Serif Web'), local('Anthropic Serif Web Text Light'), local('Anthropic Serif Web Display Light'), local('Anthropic Serif'), local('Anthropic Serif Text'), local('Anthropic Serif Text Regular'), local('AnthropicSerifText-Regular');
      font-weight: 300 599;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'Anthropic Serif';
      src: local('AnthropicSerifWebWeb-TextSemibold'), local('AnthropicSerifWebWeb-TextBold'), local('Anthropic Serif Bold'), local('Anthropic Serif Web Bold'), local('Anthropic Serif Text Bold'), local('AnthropicSerifText-Bold'), local('Anthropic Serif Web Display Light'), local('AnthropicSerifWebWeb-TextRegular'), local('AnthropicSerifWebWeb-TextLight'), local('Anthropic Serif Web Text Light');
      font-weight: 600 900;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'Anthropic Mono';
      src: local('AnthropicMonoWebWeb-Regular'), local('Anthropic Mono Web Regular'), local('Anthropic Mono Web'), local('Anthropic Mono');
      font-weight: 400 700;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'AgSarasaUI';
      src: local('Sarasa-UI-SC-Light'), local('Sarasa UI SC Light'), local('Sarasa-UI-SC-Regular'), local('Sarasa UI SC');
      font-weight: 100 299;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'AgSarasaUI';
      src: local('Sarasa-UI-SC-Regular'), local('Sarasa UI SC');
      font-weight: 300 499;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'AgSarasaUI';
      src: local('Sarasa-UI-SC-Italic'), local('Sarasa UI SC Italic'), local('Sarasa-UI-SC-Regular'), local('Sarasa UI SC');
      font-weight: 300 499;
      font-style: italic;
      font-display: swap;
    }
    @font-face {
      font-family: 'AgSarasaUI';
      src: local('Sarasa-UI-SC-SemiBold'), local('Sarasa UI SC SemiBold'), local('Sarasa-UI-SC-Bold'), local('Sarasa UI SC Bold');
      font-weight: 500 639;
      font-style: normal;
      font-display: swap;
    }
    @font-face {
      font-family: 'AgSarasaUI';
      src: local('Sarasa-UI-SC-Bold'), local('Sarasa UI SC Bold');
      font-weight: 640 900;
      font-style: normal;
      font-display: swap;
    }

    /* ==========================================================================
     * 1. Four-Layer Typography (active when preset is set & customFont is empty)
     * ========================================================================== */
    html[data-agy-theme-preset]:not([data-agy-custom-font]),
    html[data-agy-theme-preset]:not([data-agy-custom-font]) body,
    html[data-agy-theme-preset]:not([data-agy-custom-font]) body[data-agy-theme],
    html[data-agy-theme-preset]:not([data-agy-custom-font]) body[data-agy-font],
    html[data-agy-theme-preset]:not([data-agy-custom-font]) body[data-agy-font="google-sans"],
    html[data-agy-theme-preset]:not([data-agy-custom-font]) body :where(.font-sans) {
      --font-sans: 'Google Sans Flex', 'Google Sans', 'AgSarasaUI', 'Sarasa UI SC', 'PingFang SC', 'Hiragino Sans GB', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif !important;
      --vscode-font-family: var(--font-sans) !important;
      --editor-font-family: 'Anthropic Mono', 'Anthropic Mono Web', 'anthropic-mono', 'Sarasa Mono Slab SC', ui-monospace, 'Cascadia Mono', SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, monospace !important;
      --font-mono: var(--editor-font-family) !important;
      --default-font-family: var(--font-sans) !important;
      --default-mono-font-family: var(--font-mono) !important;
      --font-family: var(--font-sans) !important;
      --sdk-font-family: var(--font-sans) !important;
      --sdk-font-family-mono: var(--font-mono) !important;
    }

    /* Windows DirectWrite direct font stack (avoids LocalFontFaceSource TTC stalls & Light-300 drop) */
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]),
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) body,
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) body[data-agy-theme],
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) body[data-agy-font],
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) body :where(.font-sans) {
      --font-sans: 'Google Sans Flex', 'Google Sans', 'Sarasa UI SC', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif !important;
      --editor-font-family: 'Anthropic Mono', 'Anthropic Mono Web', 'anthropic-mono', 'Sarasa Mono Slab SC', ui-monospace, 'Cascadia Mono', Consolas, 'Microsoft YaHei UI', monospace !important;
      --font-mono: var(--editor-font-family) !important;
    }

    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]):not([data-agy-custom-weight]) body:not([data-agy-font="inter"]),
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]):not([data-agy-custom-weight]) body:not([data-agy-font="inter"]) :where(.font-sans:not([data-markdown-root]):not([data-markdown-root] *)) {
      --font-weight-normal: 400;
      font-weight: var(--font-weight-normal, 400);
    }

    html[data-agy-theme-preset]:not([data-agy-custom-font]) :is(html, body, button, select, nav, header, aside) {
      font-family: var(--font-sans) !important;
      -webkit-font-smoothing: antialiased;
    }

    /* Layer 2: Chat Prose & Markdown -> Anthropic Serif + Sarasa Mono Slab SC */
    html[data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      [data-markdown-root],
      [data-testid="user-message-content"],
      [data-testid="user-message-bubble"],
      .agy-user-bubble,
      .prose,
      .markdown,
      article
    ),
    html[data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      [data-markdown-root],
      [data-testid="user-message-content"],
      [data-testid="user-message-bubble"],
      .agy-user-bubble,
      .prose,
      .markdown,
      article
    ) :is(p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th) {
      --font-weight-light: 300;
      --font-weight-normal: 400;
      --font-weight-medium: 500;
      --font-weight-semibold: 600;
      --font-weight-bold: 700;
      --agy-gsf-bold-wght: 600;
      --agy-gsf-fvs: normal;
      font-family: 'Anthropic Serif', 'Anthropic Serif Web Display Light', 'Anthropic Serif Web', 'Anthropic Serif Web Text Light', 'anthropic-serif', 'Tiempos Text', 'Sarasa Mono Slab SC', 'Sarasa Gothic SC', 'PingFang SC', Georgia, Cambria, 'Times New Roman', serif;
      font-weight: 400;
      font-variation-settings: normal;
      font-variant-ligatures: normal;
      font-variant-numeric: lining-nums;
      letter-spacing: -0.003em;
    }

    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      [data-markdown-root],
      [data-testid="user-message-content"],
      [data-testid="user-message-bubble"],
      .agy-user-bubble,
      .prose,
      .markdown,
      article
    ),
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      [data-markdown-root],
      [data-testid="user-message-content"],
      [data-testid="user-message-bubble"],
      .agy-user-bubble,
      .prose,
      .markdown,
      article
    ) :is(p, li, blockquote, h1, h2, h3, h4, h5, h6, td, th) {
      font-family: 'Anthropic Serif', 'Anthropic Serif Web Display Light', 'Anthropic Serif Web', 'Anthropic Serif Web Text Light', 'anthropic-serif', 'Tiempos Text', 'Sarasa Mono Slab SC', Georgia, Cambria, 'Times New Roman', 'Microsoft YaHei UI', serif;
    }

    /* Windows DirectWrite variable-font wght axis driver for AnthropicSerif TTF */
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      [data-markdown-root],
      [data-testid="user-message-content"],
      [data-testid="user-message-bubble"],
      .agy-user-bubble,
      .prose,
      .markdown,
      article
    ),
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      [data-markdown-root],
      [data-testid="user-message-content"],
      [data-testid="user-message-bubble"],
      .agy-user-bubble,
      .prose,
      .markdown,
      article
    ) :is(p, li, blockquote, td, i, em, .italic) {
      font-variation-settings: 'wght' 400, 'opsz' 16 !important;
    }

    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is([data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, .prose, .markdown, article) .font-medium,
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is([data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, .prose, .markdown, article) .font-medium :is(p, li, blockquote, td, i, em, .italic) {
      font-weight: 500 !important;
      font-variation-settings: 'wght' 500, 'opsz' 16 !important;
    }

    html[data-agy-theme-preset]:not([data-agy-custom-font]) :is([data-markdown-root], [data-testid="user-message-content"], [data-testid="user-message-bubble"], .agy-user-bubble, .prose, .markdown, article) :is(strong, b, h1, h2, h3, h4, h5, h6, th, .font-semibold, .font-bold) {
      font-weight: 600 !important;
      font-variation-settings: normal;
    }

    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is([data-markdown-root], [data-testid="user-message-content"], [data-testid="user-message-bubble"], .agy-user-bubble, .prose, .markdown, article) :is(strong, b, h1, h2, h3, h4, h5, h6, th, .font-semibold, .font-bold),
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is([data-markdown-root], [data-testid="user-message-content"], [data-testid="user-message-bubble"], .agy-user-bubble, .prose, .markdown, article) :is(strong, b, h1, h2, h3, h4, h5, h6, th, .font-semibold, .font-bold) :is(p, li, blockquote, td, i, em, .italic) {
      font-weight: 600 !important;
      font-variation-settings: 'wght' 600, 'opsz' 16 !important;
    }

    html[data-agy-theme-preset]:not([data-agy-custom-font]):not([data-agy-compact]) :is([data-markdown-root], .prose, .markdown) :is(p, li, blockquote) {
      line-height: 1.62;
    }

    html[data-agy-theme-preset][data-agy-compact]:not([data-agy-custom-font]) [data-testid="agent-response"] :is([data-markdown-root], [data-markdown-root] p, [data-markdown-root] li, [data-markdown-root] blockquote) {
      line-height: 1.5;
    }

    /* Layer 3: Code, Terminal, Diff & File Pills -> Anthropic Mono + Sarasa Mono Slab SC */
    html[data-agy-theme-preset]:not([data-agy-custom-font]) :is(
      code, pre, kbd, samp, .font-mono, [class*="language-"], .monaco-editor, .xterm,
      pre .select-text,
      [class*="group/file-title"], [class*="group/file-title"] .select-text,
      [class*="file-title"], [class*="file-path"], [data-path], [data-file-path],
      [data-uri^="file:"], [data-uri^="vscode-"],
      a.inline-pill[href^="file:"], a.inline-pill[href^="vscode-"],
      :is([data-uri^="file:"], [data-uri^="vscode-"], a.inline-pill[href^="file:"], a.inline-pill[href^="vscode-"]) .select-text,
      :is([data-markdown-root], .prose, .markdown) :is(code, pre, kbd, samp, .font-mono)
    ),
    html[data-agy-os="win32"][data-agy-theme-preset]:not([data-agy-custom-font]) :is(code, pre, kbd, samp, .font-mono, .monaco-editor, .xterm) :is(span, i, em, .italic, strong, b, .font-semibold, .font-bold) {
      font-family: var(--font-mono) !important;
      font-variation-settings: normal !important;
      letter-spacing: normal;
    }

    html[data-agy-theme-preset]:not([data-agy-custom-font]) .inline-pill:not([data-uri^="file:"]):not([data-uri^="vscode-"]):not([href^="file:"]):not([href^="vscode-"]),
    html[data-agy-theme-preset]:not([data-agy-custom-font]) .inline-pill:not([data-uri^="file:"]):not([data-uri^="vscode-"]):not([href^="file:"]):not([href^="vscode-"]) .select-text {
      font-family: var(--font-sans) !important;
      font-variation-settings: normal !important;
      letter-spacing: normal;
    }

    /* Layer 4: Composer Input -> Sarasa Mono Slab SC + Anthropic Mono */
    html[data-agy-theme-preset]:not([data-agy-custom-font]) :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer) :is(
      [data-lexical-editor="true"],
      [data-lexical-editor="true"] :is(p, span, div),
      [data-lexical-editor="true"] ~ p.pointer-events-none,
      div:has(> [data-lexical-editor="true"]) > p.pointer-events-none,
      div[contenteditable="true"],
      textarea
    ) {
      font-family: 'Sarasa Mono Slab SC', 'Anthropic Mono', 'Anthropic Mono Web', ui-monospace, 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', monospace !important;
      font-variation-settings: normal !important;
      letter-spacing: normal !important;
    }

    /* ==========================================================================
     * 2. Shared Surface & Single-Layer Wax-Seal Composer Geometry
     * ========================================================================== */
    html[data-agy-theme-preset] body {
      color: var(--foreground) !important;
    }

    html[data-agy-theme-preset] body:not([data-has-browser-hole="true"]):not([data-has-drawer-browser-hole="true"]):not([data-has-three-layer-browser-hole="true"]) {
      background-color: var(--background) !important;
    }

    html[data-agy-theme-preset] .bg-sidebar:not([data-has-browser-hole="true"]):not([data-has-drawer-browser-hole="true"]):not([data-has-three-layer-browser-hole="true"]):not(.agy-titlebar):not(.surface-opaque):not(.browser-hole-ancestor),
    html[data-agy-theme-preset] [data-testid="conversation-list-sidebar"] {
      background-color: var(--sidebar) !important;
    }

    html[data-agy-theme-preset] :is(.surface-glass, .agy-fastpick.surface-glass, .quick-input-widget.surface-glass, .agy-user-bubble) {
      backdrop-filter: none !important;
      -webkit-backdrop-filter: none !important;
    }

    html[data-agy-theme-preset] .agy-inset-shell {
      --card-edge: var(--card-border) !important;
      --sash-line: var(--card-border) !important;
    }

    html[data-agy-theme-preset] .agy-sheet[data-sheet-inset] [data-main-content-body]:not([data-has-browser-hole="true"])::after,
    html[data-agy-theme-preset] .agy-inset-shell [data-side-panel-body]:not([data-has-browser-hole="true"])::after {
      box-shadow: inset 0 0 0 1px var(--card-edge) !important;
    }

    /* Single-layer merged 2px wax-seal composer */
    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer, .surface-composer.bg-card-border) {
      --ag-composer-bw: 2px;
      padding: 0 !important;
      background-color: var(--ag-composer-card-bg) !important;
      border: 2px solid var(--ag-seal-chat-border) !important;
      box-shadow: var(--ag-seal-chat-shadow) !important;
      outline: none !important;
      transition: border-color 180ms cubic-bezier(0.16, 1, 0.3, 1), box-shadow 200ms cubic-bezier(0.16, 1, 0.3, 1) !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer, .surface-composer.bg-card-border):hover:not(:focus-within) {
      border-color: var(--ag-seal-chat-hover-border) !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer, .surface-composer.bg-card-border):focus-within {
      border: 2px solid var(--ag-seal-chat-focus-border) !important;
      box-shadow: var(--ag-seal-chat-focus-shadow) !important;
    }

    html[data-agy-theme-preset] body[data-agy-theme] .surface-composer > .surface-composer-card,
    html[data-agy-theme-preset] .surface-composer-card.bg-card,
    html[data-agy-theme-preset] [id="antigravity.agentSidePanelInputBox"] .surface-composer-card,
    html[data-agy-theme-preset] [id="antigravity.agentSidePanelInputBox"] > div.bg-card,
    html[data-agy-theme-preset] .surface-composer:focus-within > .surface-composer-card,
    html[data-agy-theme-preset] .surface-composer-card:focus-within,
    html[data-agy-theme-preset] [id="antigravity.agentSidePanelInputBox"]:focus-within .surface-composer-card {
      background-color: var(--ag-composer-card-bg) !important;
      border: 0 solid transparent !important;
      box-shadow: none !important;
      outline: none !important;
      border-radius: calc(var(--nux-composer-frame-radius, 21px) - var(--ag-composer-bw, 2px)) !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer) > div:not(.surface-composer-card):not([aria-hidden="true"]):not(.voice-glow-ring):not(:empty):not([hidden]):not(.agy-quota-halo-root):not(.agy-beam-canvas) ~ .surface-composer-card {
      border-top-left-radius: 0 !important;
      border-top-right-radius: 0 !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer) > div:nth-child(1 of div:not(.surface-composer-card):not([aria-hidden="true"]):not(.voice-glow-ring):not(:empty):not([hidden]):not(.agy-quota-halo-root):not(.agy-beam-canvas)) {
      background-color: var(--ag-composer-tray-bg) !important;
      border-bottom: 1px solid var(--ag-composer-tray-divider) !important;
      border-radius: calc(var(--nux-composer-frame-radius, 21px) - var(--ag-composer-bw, 2px)) calc(var(--nux-composer-frame-radius, 21px) - var(--ag-composer-bw, 2px)) 0 0 !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer) :is([data-testid="voice-live-pill"], button[data-testid="send-button"], .agy-send-button) {
      background-color: var(--ag-send-btn-bg) !important;
      color: #FFFFFF !important;
      border: 1px solid var(--ag-send-btn-border) !important;
      box-shadow: var(--ag-send-btn-shadow) !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer) :is([data-testid="voice-live-pill"], button[data-testid="send-button"], .agy-send-button):hover {
      background-color: var(--ag-send-btn-hover-bg) !important;
      opacity: 1 !important;
    }

    html[data-agy-theme-preset] :is(#antigravity\\.agentSidePanelInputBox, [id="antigravity.agentSidePanelInputBox"], .surface-composer) :is([data-testid="voice-live-pill"], button[data-testid="send-button"], .agy-send-button) :is(span, svg, path) {
      color: #FFFFFF !important;
    }

    /* ==========================================================================
     * 3. Preset A: Claude Book-Paper (Light: Absolutely! / Dark: claude-warm)
     * ========================================================================== */
    html[data-agy-theme-preset="claude"] body:not(.dark):not(.theme-dark),
    html[data-agy-theme-preset="claude"]:not(:has(body.dark)):not(:has(body.theme-dark)) {
      --primary: #D97757 !important;
      --primary-foreground: #FFFFFF !important;
      --cta: #D97757 !important;
      --cta-foreground: #FFFFFF !important;
      --link: #B85637 !important;
      --color-link: #B85637 !important;
      --nux-focus-ring: rgba(217, 119, 87, 0.24) !important;
      --focus-ring-color: rgba(217, 119, 87, 0.18) !important;
      --editor-selection-background: rgba(217, 119, 87, 0.28) !important;
      --bg-selection: rgba(217, 119, 87, 0.22) !important;
      --background: #FCFCFB !important;
      --body-background: #FCFCFB !important;
      --content: #FCFCFB !important;
      --foreground: #1F1E1D !important;
      --sidebar: #F7F5F0 !important;
      --shell: #F7F5F0 !important;
      --vscode-sideBar-background: #F7F5F0 !important;
      --sidebar-secondary: #ECE9E1 !important;
      --sidebar-muted: #F2EFE7 !important;
      --sidebar-border: rgba(31, 30, 29, 0.16) !important;
      --border: rgba(31, 30, 29, 0.16) !important;
      --card: #FFFFFF !important;
      --card-border: rgba(31, 30, 29, 0.16) !important;
      --card-edge: rgba(31, 30, 29, 0.16) !important;
      --sash-line: rgba(31, 30, 29, 0.16) !important;
      --secondary: rgba(31, 30, 29, 0.055) !important;
      --secondary-foreground: #1F1E1D !important;
      --muted: rgba(31, 30, 29, 0.04) !important;
      --muted-foreground: #57534E !important;
      --placeholder: #857F77 !important;
      --onyx-frame: #ECE9E1 !important;
      --onyx-well: #F7F5F0 !important;
      --onyx-raised: #FFFFFF !important;
      --onyx-selected: #ECE9E1 !important;
      --onyx-key: #FFFFFF !important;
      --glass: #F9F7F2 !important;
      --glass-border: rgba(31, 30, 29, 0.16) !important;
      --glass-highlight: transparent !important;
      --home-glow: transparent !important;
      --code-foreground: #262422 !important;
      --ag-composer-tray-bg: #F7EFE6;
      --ag-composer-tray-divider: rgba(166, 66, 41, 0.16);
      --ag-composer-card-bg: #FFFFFF;
      --ag-seal-chat-border: #DFAC98;
      --ag-seal-chat-hover-border: #CC876E;
      --ag-seal-chat-shadow: 0 2px 8px -2px rgba(60, 20, 15, 0.05);
      --ag-seal-chat-focus-border: #A64229;
      --ag-seal-chat-focus-shadow: 0 6px 20px -4px rgba(166, 66, 41, 0.15);
      --ag-send-btn-bg: #D97757;
      --ag-send-btn-hover-bg: #C86646;
      --ag-send-btn-border: #C45F40;
      --ag-send-btn-shadow: 0 1px 2px rgba(217, 119, 87, 0.25);
    }

    html[data-agy-theme-preset="claude"]:not([data-agy-user-bubble]) body:not(.dark):not(.theme-dark) :is(.agy-user-bubble, [data-testid="user-message-bubble"]) {
      background-color: #F3EFE6 !important;
      border: 1px solid rgba(31, 30, 29, 0.11) !important;
      color: #1F1E1D !important;
    }

    html[data-agy-theme-preset="claude"] body:not(.dark):not(.theme-dark) :is([data-markdown-root], .prose, .markdown) :not(pre) > code {
      background-color: rgba(217, 119, 87, 0.09);
      border: 1px solid rgba(217, 119, 87, 0.22);
      border-radius: 5px;
      padding: 0.1em 0.34em;
      color: #9A3F24 !important;
    }

    /* Claude Dark (claude-warm: Warm Charcoal #242320 + Ivory #F3F0E4 + Terracotta #D97757) */
    html[data-agy-theme-preset="claude"]:has(body.dark),
    html[data-agy-theme-preset="claude"]:has(body.theme-dark),
    html[data-agy-theme-preset="claude"] body.dark,
    html[data-agy-theme-preset="claude"] body.theme-dark,
    html[data-agy-theme-preset="claude"] body[data-agy-theme].dark {
      --background: #242320 !important;
      --body-background: #242320 !important;
      --content: #242320 !important;
      --foreground: #F3F0E4 !important;
      --primary: #D97757 !important;
      --primary-foreground: #FFFBF2 !important;
      --cta: #D97757 !important;
      --cta-foreground: #FFFBF2 !important;
      --link: #DFA07E !important;
      --color-link: #DFA07E !important;
      --nux-focus-ring: rgba(217, 119, 87, 0.32) !important;
      --focus-ring-color: rgba(217, 119, 87, 0.24) !important;
      --editor-selection-background: rgba(217, 119, 87, 0.32) !important;
      --bg-selection: rgba(217, 119, 87, 0.28) !important;
      --shell: #1B1A18 !important;
      --sidebar: #1B1A18 !important;
      --vscode-sideBar-background: #1B1A18 !important;
      --sidebar-secondary: rgba(243, 240, 228, 0.08) !important;
      --sidebar-muted: rgba(243, 240, 228, 0.05) !important;
      --sidebar-border: rgba(243, 240, 228, 0.10) !important;
      --secondary: rgba(243, 240, 228, 0.07) !important;
      --secondary-foreground: #DAD5C5 !important;
      --muted: rgba(243, 240, 228, 0.05) !important;
      --muted-foreground: #A39E8D !important;
      --placeholder: #7E7A6B !important;
      --card: #2B2A26 !important;
      --card-border: rgba(243, 240, 228, 0.10) !important;
      --card-edge: rgba(243, 240, 228, 0.10) !important;
      --sash-line: rgba(243, 240, 228, 0.12) !important;
      --border: rgba(243, 240, 228, 0.09) !important;
      --glass: #282724 !important;
      --glass-border: rgba(243, 240, 228, 0.10) !important;
      --glass-highlight: rgba(243, 240, 228, 0.07) !important;
      --scrim: rgba(14, 13, 11, 0.70) !important;
      --onyx-frame: #1B1A18 !important;
      --onyx-well: #201F1C !important;
      --onyx-raised: #2B2A26 !important;
      --onyx-selected: #37342E !important;
      --onyx-key: #403D36 !important;
      --home-glow: rgba(217, 119, 87, 0.10) !important;
      --error: #E0735C !important;
      --color-error: #E0735C !important;
      --warning: #DFAF5F !important;
      --color-warning: #DFAF5F !important;
      --success: #93AE78 !important;
      --color-success: #93AE78 !important;
      --code-foreground: #EDE9D9 !important;
      --ag-composer-tray-bg: #1B1A18;
      --ag-composer-tray-divider: rgba(217, 119, 87, 0.22);
      --ag-composer-card-bg: #2B2A26;
      --ag-seal-chat-border: #6E4436;
      --ag-seal-chat-hover-border: #965944;
      --ag-seal-chat-shadow: 0 14px 32px -10px rgba(0, 0, 0, 0.50);
      --ag-seal-chat-focus-border: #D97757;
      --ag-seal-chat-focus-shadow: 0 16px 36px -10px rgba(0, 0, 0, 0.60);
      --ag-send-btn-bg: #D97757;
      --ag-send-btn-hover-bg: #E08A6B;
      --ag-send-btn-border: rgba(255, 244, 230, 0.24);
      --ag-send-btn-shadow: inset 0 1px 0 rgba(255, 244, 230, 0.25), 0 2px 6px rgba(0, 0, 0, 0.32);
    }

    html[data-agy-theme-preset="claude"] :is(body.dark, body.theme-dark) .agy-sidebar-row[data-selected="true"] {
      box-shadow: inset 2px 0 0 rgba(217, 119, 87, 0.65), inset 0 1px 0 rgba(243, 240, 228, 0.08) !important;
    }

    html[data-agy-theme-preset="claude"]:not([data-agy-user-bubble]) :is(body.dark, body.theme-dark) :is(.agy-user-bubble, [data-testid="user-message-bubble"]) {
      background-color: #312F2A !important;
      border: 1px solid rgba(243, 240, 228, 0.11) !important;
    }

    html[data-agy-theme-preset="claude"] :is(body.dark, body.theme-dark) :is([data-markdown-root], .prose, .markdown) :not(pre) > code {
      background-color: rgba(217, 119, 87, 0.12);
      border: 1px solid rgba(217, 119, 87, 0.24);
      border-radius: 5px;
      padding: 0.1em 0.34em;
      color: #F0B89E !important;
    }

    /* ==========================================================================
     * 4. Preset B: Morandi Classical Mineral (Light: Xuan-Paper / Dark: Onyx)
     * ========================================================================== */
    html[data-agy-theme-preset="morandi"] body:not(.dark):not(.theme-dark),
    html[data-agy-theme-preset="morandi"]:not(:has(body.dark)):not(:has(body.theme-dark)) {
      --primary: #C86D51 !important;
      --primary-foreground: #FAF8F3 !important;
      --cta: #3F6E7A !important;
      --cta-foreground: #FAF8F3 !important;
      --link: #3F6E7A !important;
      --color-link: #3F6E7A !important;
      --success: #2B5E53 !important;
      --color-success: #2B5E53 !important;
      --warning: #9A6B28 !important;
      --color-warning: #9A6B28 !important;
      --error: #B84A3E !important;
      --color-error: #B84A3E !important;
      --nux-focus-ring: rgba(63, 110, 122, 0.25) !important;
      --focus-ring-color: rgba(63, 110, 122, 0.20) !important;
      --editor-selection-background: rgba(63, 110, 122, 0.22) !important;
      --bg-selection: rgba(63, 110, 122, 0.20) !important;
      --background: #F4F1EA !important;
      --body-background: #F4F1EA !important;
      --content: #F4F1EA !important;
      --foreground: #24221F !important;
      --sidebar: #E8E3D9 !important;
      --shell: #E8E3D9 !important;
      --vscode-sideBar-background: #E8E3D9 !important;
      --sidebar-secondary: #DAD3C6 !important;
      --sidebar-muted: #E1DCD1 !important;
      --sidebar-border: rgba(54, 49, 43, 0.20) !important;
      --border: rgba(54, 49, 43, 0.20) !important;
      --card: #FAF8F3 !important;
      --card-border: rgba(54, 49, 43, 0.20) !important;
      --card-edge: rgba(54, 49, 43, 0.20) !important;
      --sash-line: rgba(54, 49, 43, 0.20) !important;
      --secondary: rgba(54, 49, 43, 0.065) !important;
      --secondary-foreground: #2E2B27 !important;
      --muted: rgba(54, 49, 43, 0.045) !important;
      --muted-foreground: #5E584F !important;
      --placeholder: #878075 !important;
      --onyx-frame: #DDD7CA !important;
      --onyx-well: #E8E3D9 !important;
      --onyx-raised: #FAF8F3 !important;
      --onyx-selected: #DAD3C6 !important;
      --onyx-key: #FAF8F3 !important;
      --glass: #F7F4ED !important;
      --glass-border: rgba(54, 49, 43, 0.20) !important;
      --glass-highlight: transparent !important;
      --home-glow: rgba(63, 110, 122, 0.05) !important;
      --code-foreground: #2A2824 !important;
      --ag-composer-tray-bg: #E4E6E4;
      --ag-composer-tray-divider: rgba(61, 100, 112, 0.16);
      --ag-composer-card-bg: #FAF8F3;
      --ag-seal-chat-border: #A3B5BA;
      --ag-seal-chat-hover-border: #78949D;
      --ag-seal-chat-shadow: 0 2px 8px -2px rgba(45, 58, 62, 0.06);
      --ag-seal-chat-focus-border: #3D6470;
      --ag-seal-chat-focus-shadow: 0 6px 20px -4px rgba(61, 100, 112, 0.16);
      --ag-send-btn-bg: #3D6470;
      --ag-send-btn-hover-bg: #2E4F59;
      --ag-send-btn-border: #2B4B55;
      --ag-send-btn-shadow: 0 1px 2px rgba(46, 79, 89, 0.24);
    }

    html[data-agy-theme-preset="morandi"] body:not(.dark):not(.theme-dark) .agy-sidebar-row[data-selected="true"] {
      box-shadow: inset 2px 0 0 rgba(63, 110, 122, 0.55) !important;
    }

    html[data-agy-theme-preset="morandi"]:not([data-agy-user-bubble]) body:not(.dark):not(.theme-dark) :is(.agy-user-bubble, [data-testid="user-message-bubble"]) {
      background-color: #E8E2D5 !important;
      border: 1px solid rgba(63, 110, 122, 0.16) !important;
      color: #24221F !important;
    }

    html[data-agy-theme-preset="morandi"] body:not(.dark):not(.theme-dark) :is([data-markdown-root], .prose, .markdown) :not(pre) > code {
      background-color: rgba(63, 110, 122, 0.085);
      border: 1px solid rgba(63, 110, 122, 0.19);
      border-radius: 5px;
      padding: 0.1em 0.34em;
      color: #2C535E !important;
    }

    html[data-agy-theme-preset="morandi"]:has(body.dark),
    html[data-agy-theme-preset="morandi"]:has(body.theme-dark),
    html[data-agy-theme-preset="morandi"] body.dark,
    html[data-agy-theme-preset="morandi"] body.theme-dark,
    html[data-agy-theme-preset="morandi"] body[data-agy-theme].dark {
      --background: #15191C !important;
      --body-background: #15191C !important;
      --content: #15191C !important;
      --foreground: #E4E8E9 !important;
      --primary: #6E9AA6 !important;
      --primary-foreground: #F5F8F9 !important;
      --cta: #588794 !important;
      --cta-foreground: #F5F8F9 !important;
      --link: #86B0BC !important;
      --color-link: #86B0BC !important;
      --nux-focus-ring: rgba(122, 166, 178, 0.28) !important;
      --focus-ring-color: rgba(122, 166, 178, 0.22) !important;
      --editor-selection-background: rgba(110, 154, 166, 0.32) !important;
      --bg-selection: rgba(110, 154, 166, 0.28) !important;
      --shell: #101417 !important;
      --sidebar: #101417 !important;
      --vscode-sideBar-background: #101417 !important;
      --sidebar-secondary: rgba(220, 230, 233, 0.085) !important;
      --sidebar-muted: rgba(220, 230, 233, 0.05) !important;
      --sidebar-border: rgba(220, 230, 233, 0.10) !important;
      --secondary: rgba(220, 230, 233, 0.075) !important;
      --secondary-foreground: #C8D2D5 !important;
      --muted: rgba(220, 230, 233, 0.05) !important;
      --muted-foreground: #909EA3 !important;
      --placeholder: #6E7C82 !important;
      --card: #1B2125 !important;
      --card-border: rgba(220, 230, 233, 0.11) !important;
      --card-edge: rgba(220, 230, 233, 0.11) !important;
      --sash-line: rgba(220, 230, 233, 0.13) !important;
      --border: rgba(220, 230, 233, 0.095) !important;
      --glass: #191F23 !important;
      --glass-border: rgba(220, 230, 233, 0.11) !important;
      --glass-highlight: rgba(220, 230, 233, 0.07) !important;
      --scrim: rgba(8, 11, 13, 0.70) !important;
      --onyx-frame: #101417 !important;
      --onyx-well: #13181B !important;
      --onyx-raised: #1C2226 !important;
      --onyx-selected: #252E34 !important;
      --onyx-key: #2C363D !important;
      --home-glow: rgba(110, 154, 166, 0.10) !important;
      --error: #D97368 !important;
      --color-error: #D97368 !important;
      --warning: #D6B475 !important;
      --color-warning: #D6B475 !important;
      --success: #8EC0AF !important;
      --color-success: #8EC0AF !important;
      --code-foreground: #E4E8E9 !important;
      --ag-composer-tray-bg: #101417;
      --ag-composer-tray-divider: rgba(110, 154, 166, 0.20);
      --ag-composer-card-bg: #1B2125;
      --ag-seal-chat-border: #3B525A;
      --ag-seal-chat-hover-border: #52737E;
      --ag-seal-chat-shadow: 0 14px 32px -10px rgba(0, 0, 0, 0.50);
      --ag-seal-chat-focus-border: #6E9AA6;
      --ag-seal-chat-focus-shadow: 0 16px 36px -10px rgba(0, 0, 0, 0.60);
      --ag-send-btn-bg: #588794;
      --ag-send-btn-hover-bg: #6A9AA8;
      --ag-send-btn-border: rgba(228, 232, 233, 0.22);
      --ag-send-btn-shadow: 0 2px 6px rgba(0, 0, 0, 0.32);
    }
  `;

  const OVERLAY_COLORS = {
    claude: {
      light: { bg: '#F7F5F0', fg: '#1F1E1D', surface: '#FCFCFB' },
      dark: { bg: '#1B1A18', fg: '#F3F0E4', surface: '#242320' }
    },
    morandi: {
      light: { bg: '#E8E3D9', fg: '#24221F', surface: '#F4F1EA' },
      dark: { bg: '#101417', fg: '#E4E8E9', surface: '#15191C' }
    },
    native: {
      light: { bg: '#FAFAFA', fg: '#0A0A0C', surface: '#FFFFFF' },
      dark: { bg: '#131313', fg: '#FAFAFA', surface: '#131313' }
    }
  };

  let styleEl = null;
  let darkObserver = null;
  let activePreset = '';
  let activePlatform = '';
  let hadOverlaySync = false;
  let lastOverlaySig = '';

  function detectOs(platformHint) {
    if (platformHint === 'win32' || platformHint === 'darwin' || platformHint === 'linux') return platformHint;
    const ua = String(globalThis.navigator?.userAgent || '');
    if (/Windows/i.test(ua)) return 'win32';
    if (/Macintosh|Mac OS X/i.test(ua)) return 'darwin';
    return 'linux';
  }

  function isDarkActive() {
    const cls = globalThis.document?.body?.classList;
    return Boolean(cls && (cls.contains('dark') || cls.contains('theme-dark')));
  }

  function syncNativeWindowChrome(presetKey, os, force = false) {
    if (globalThis.window && globalThis.window !== globalThis.window.top) return;
    const dark = isDarkActive();
    const table = OVERLAY_COLORS[presetKey] || OVERLAY_COLORS.native;
    const target = dark ? table.dark : table.light;
    const sig = `${presetKey}|${dark ? 'dark' : 'light'}|${target.bg}|${target.fg}|${target.surface}`;
    if (!force && sig === lastOverlaySig) return;
    lastOverlaySig = sig;
    try {
      if (os === 'win32' && typeof globalThis.electronNative?.setTitleBarOverlay === 'function') {
        Promise.resolve(globalThis.electronNative.setTitleBarOverlay({ color: target.bg, symbolColor: target.fg })).catch(() => {});
      }
    } catch {}
    try {
      if (typeof globalThis.electronNative?.wcvBrowser?.setThemeColor === 'function') {
        Promise.resolve(globalThis.electronNative.wcvBrowser.setThemeColor(target.surface)).catch(() => {});
      }
    } catch {}
  }

  function stopDarkObserver() {
    if (darkObserver) {
      darkObserver.disconnect();
      darkObserver = null;
    }
  }

  function ensureDarkObserver() {
    if (darkObserver || typeof globalThis.MutationObserver !== 'function' || !globalThis.document?.body) return;
    darkObserver = new MutationObserver(() => {
      if (activePreset) syncNativeWindowChrome(activePreset, activePlatform);
    });
    try {
      darkObserver.observe(globalThis.document.body, { attributes: true, attributeFilter: ['class'] });
    } catch {
      stopDarkObserver();
    }
  }

  function sync({ enabled = true, preset = 'default', platform = globalThis.__agyPlatform } = {}) {
    const doc = globalThis.document;
    if (!doc?.documentElement) return;
    const nextPreset = enabled && (preset === 'claude' || preset === 'morandi') ? preset : '';
    const os = detectOs(platform);
    activePlatform = os;

    if (!nextPreset) {
      activePreset = '';
      stopDarkObserver();
      doc.documentElement.removeAttribute?.('data-agy-theme-preset');
      doc.documentElement.removeAttribute?.('data-agy-os');
      if (styleEl) {
        styleEl.remove();
        styleEl = null;
      }
      if (hadOverlaySync) {
        hadOverlaySync = false;
        lastOverlaySig = '';
        syncNativeWindowChrome('native', os, true);
      }
      return;
    }

    if (!styleEl || !styleEl.isConnected) {
      styleEl = doc.createElement('style');
      if (styleEl.dataset) styleEl.dataset.agyThemeStyle = '';
      styleEl.textContent = THEME_CSS;
      doc.head?.append?.(styleEl);
    }

    activePreset = nextPreset;
    doc.documentElement.setAttribute?.('data-agy-os', os);
    doc.documentElement.setAttribute?.('data-agy-theme-preset', nextPreset);
    hadOverlaySync = true;
    ensureDarkObserver();
    syncNativeWindowChrome(nextPreset, os);
  }

  function dispose() {
    sync({ enabled: false, preset: 'default', platform: activePlatform });
  }

  globalThis.__agyThemePresets = { sync, dispose };
})();
