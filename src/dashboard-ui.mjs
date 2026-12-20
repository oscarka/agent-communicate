/**
 * Built-in Web Launch Modal + Visual Relay Blackboard Dashboard for pocketagents-plugin-relay.
 * Served directly at GET / on the PocketAgents plugin server (zero external assets).
 */
export function renderDashboardHtml({ defaultMaxRounds = 10, pluginVersion = '0.4.1' } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>多机接力 · Multi-Host Relay</title>
  <style>
    :root {
      --bg: #f4f7f8;
      --surface: #ffffff;
      --surface-soft: #f8fafb;
      --border: rgba(15, 23, 42, 0.09);
      --border-strong: rgba(15, 23, 42, 0.16);
      --ink: #0f172a;
      --ink-2: #475569;
      --ink-3: #64748b;
      --accent: #0d7a71;
      --accent-hover: #0a635b;
      --accent-soft: #e6f5f3;
      --blue: #1d4ed8;
      --blue-soft: #eff6ff;
      --green: #047857;
      --green-soft: #ecfdf5;
      --amber: #b45309;
      --amber-soft: #fffbeb;
      --rose: #be123c;
      --rose-soft: #fff1f2;
      --radius: 14px;
      --radius-sm: 10px;
      --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
      --shadow-md: 0 10px 30px rgba(15, 23, 42, 0.08);
      --shadow-lg: 0 24px 60px rgba(15, 23, 42, 0.18);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", "Helvetica Neue", sans-serif;
      font-size: 14px;
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    button, input, select, textarea {
      font: inherit;
      color: inherit;
    }
    button { cursor: pointer; }
    .hidden { display: none !important; }

    /* Layout Shell */
    .app-shell {
      display: grid;
      grid-template-columns: 296px minmax(0, 1fr);
      min-height: 100vh;
    }

    /* Sidebar */
    .sidebar {
      background: var(--surface);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      padding: 18px 14px;
      gap: 14px;
      position: sticky;
      top: 0;
      height: 100vh;
      overflow-y: auto;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 2px 4px;
    }
    .brand-badge {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: linear-gradient(135deg, #0d7a71, #14b8a6);
      color: #fff;
      display: grid;
      place-items: center;
      font-weight: 700;
      font-size: 16px;
      flex-shrink: 0;
    }
    .brand-title {
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .brand-sub {
      font-size: 12px;
      color: var(--ink-3);
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 40px;
      padding: 0 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--ink);
      font-weight: 600;
      font-size: 13.5px;
      white-space: nowrap;
      flex-shrink: 0;
      transition: background 140ms ease, border-color 140ms ease, transform 80ms ease;
    }
    .btn:hover { background: var(--surface-soft); }
    .btn:active { transform: translateY(1px); }
    .btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    .btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
    .btn-danger {
      background: var(--rose-soft);
      border-color: rgba(190, 18, 60, 0.22);
      color: var(--rose);
    }
    .btn-danger:hover { background: #ffe4e6; }
    .btn-soft {
      background: var(--accent-soft);
      border-color: rgba(13, 122, 113, 0.22);
      color: var(--accent);
    }
    .btn-soft:hover { background: #d5efec; }
    .btn-sm { min-height: 34px; padding: 0 11px; font-size: 12.5px; border-radius: 8px; }
    .btn-full { width: 100%; }

    .section-label {
      font-size: 11.5px;
      font-weight: 700;
      color: var(--ink-3);
      letter-spacing: 0.04em;
      text-transform: uppercase;
      padding: 0 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .machine-roster {
      background: var(--surface-soft);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .machine-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12.5px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #94a3b8;
      flex-shrink: 0;
    }
    .dot.online { background: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16); }
    .machine-name {
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .machine-meta {
      font-size: 11.5px;
      color: var(--ink-3);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .topic-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .topic-item {
      text-align: left;
      width: 100%;
      padding: 10px 11px;
      border-radius: 11px;
      border: 1px solid transparent;
      background: transparent;
      display: flex;
      flex-direction: column;
      gap: 5px;
      transition: background 120ms ease, border-color 120ms ease;
    }
    .topic-item:hover { background: var(--surface-soft); }
    .topic-item.active {
      background: var(--accent-soft);
      border-color: rgba(13, 122, 113, 0.25);
    }
    .topic-item-title {
      font-weight: 600;
      font-size: 13.5px;
      color: var(--ink);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .topic-item-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11.5px;
      color: var(--ink-3);
    }

    /* Pills & Badges */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.5;
      white-space: nowrap;
    }
    .pill-info { background: var(--blue-soft); color: var(--blue); }
    .pill-success { background: var(--green-soft); color: var(--green); }
    .pill-warning { background: var(--amber-soft); color: var(--amber); }
    .pill-danger { background: var(--rose-soft); color: var(--rose); }
    .pill-neutral { background: #f1f5f9; color: var(--ink-2); }
    .pill-teal { background: var(--accent-soft); color: var(--accent); }

    /* Main Workspace */
    .main {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .topbar {
      background: rgba(255, 255, 255, 0.9);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
      padding: 14px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      flex-wrap: wrap;
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .topbar-left {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .topbar-title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .topbar h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.015em;
    }
    .topbar-sub {
      font-size: 12.5px;
      color: var(--ink-2);
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .board-content {
      padding: 20px 24px 120px;
      max-width: 1040px;
      width: 100%;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    /* Cards */
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px 18px;
      box-shadow: var(--shadow-sm);
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .card-title {
      font-weight: 700;
      font-size: 14.5px;
      color: var(--ink);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* Role Relay Bar */
    .relay-strip {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
    .role-box {
      background: var(--surface-soft);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .role-box.is-turn {
      background: var(--accent-soft);
      border-color: rgba(13, 122, 113, 0.35);
    }
    .role-kicker {
      font-size: 11.5px;
      font-weight: 700;
      color: var(--ink-3);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .role-host {
      font-weight: 700;
      font-size: 14px;
      color: var(--ink);
      margin-top: 2px;
    }
    .role-sub {
      font-size: 12px;
      color: var(--ink-2);
    }

    /* Progress Bar */
    .progress-wrap {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-top: 12px;
    }
    .progress-track {
      flex: 1;
      height: 7px;
      border-radius: 999px;
      background: #e2e8f0;
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #0d7a71, #14b8a6);
      transition: width 260ms ease;
    }
    .progress-label {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--ink-2);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    /* Contract Grid */
    .contract-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
      margin-top: 12px;
    }
    .contract-col {
      background: var(--surface-soft);
      border: 1px solid var(--border);
      border-radius: 11px;
      padding: 11px 13px;
    }
    .contract-col h4 {
      margin: 0 0 7px;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--ink-2);
    }
    .clean-list {
      margin: 0;
      padding-left: 17px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 13px;
      color: var(--ink);
    }
    .locked-strip {
      margin-top: 10px;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    /* Scope confirm banner */
    .scope-banner {
      background: var(--amber-soft);
      border: 1px solid rgba(180, 83, 9, 0.25);
      border-radius: var(--radius);
      padding: 15px 18px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .scope-banner-title {
      font-weight: 700;
      color: #92400e;
      font-size: 14.5px;
    }

    /* Timeline */
    .timeline {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .msg-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 15px 17px;
      box-shadow: var(--shadow-sm);
    }
    .msg-card.role-human {
      background: #f0fdfa;
      border-color: rgba(13, 122, 113, 0.26);
    }
    .msg-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .msg-sender {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .round-chip {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      font-weight: 700;
      background: #0f172a;
      color: #fff;
      padding: 2px 7px;
      border-radius: 6px;
    }
    .msg-time {
      font-size: 12px;
      color: var(--ink-3);
    }
    .msg-summary {
      font-weight: 600;
      font-size: 14.5px;
      color: var(--ink);
      margin-bottom: 6px;
    }
    .msg-body {
      font-size: 13px;
      color: var(--ink-2);
      white-space: pre-wrap;
      margin-bottom: 8px;
    }
    .meta-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }
    .code-chip {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      background: #f1f5f9;
      color: #334155;
      padding: 2px 8px;
      border-radius: 6px;
      border: 1px solid rgba(15, 23, 42, 0.06);
    }

    /* Issues */
    .issue-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-top: 10px;
    }
    .issue-row {
      border-radius: 10px;
      padding: 10px 12px;
      border: 1px solid var(--border);
      background: var(--surface-soft);
    }
    .issue-row.sev-P0 { background: var(--rose-soft); border-color: rgba(190, 18, 60, 0.22); }
    .issue-row.sev-P1 { background: var(--amber-soft); border-color: rgba(180, 83, 9, 0.22); }
    .issue-title {
      font-weight: 600;
      font-size: 13.5px;
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
    }
    .issue-ev {
      font-size: 12.5px;
      color: var(--ink-2);
      margin-top: 4px;
    }

    /* Media Evidence Viewer (Video + Screenshots) */
    .media-block {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px dashed var(--border-strong);
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 14px;
      align-items: start;
    }
    .video-card {
      background: #0f172a;
      border-radius: 14px;
      padding: 8px;
      width: 224px;
      box-shadow: var(--shadow-md);
    }
    .video-card video {
      width: 100%;
      max-height: 390px;
      border-radius: 9px;
      display: block;
      background: #000;
    }
    .video-caption {
      color: #cbd5e1;
      font-size: 11.5px;
      padding: 6px 4px 2px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .shot-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(124px, 1fr));
      gap: 10px;
    }
    .shot-thumb {
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
      background: var(--surface-soft);
      padding: 0;
      text-align: left;
      display: flex;
      flex-direction: column;
      transition: transform 120ms ease, box-shadow 120ms ease;
    }
    .shot-thumb:hover { transform: translateY(-2px); box-shadow: var(--shadow-md); }
    .shot-thumb img {
      width: 100%;
      height: 156px;
      object-fit: cover;
      object-position: top center;
      display: block;
    }
    .shot-name {
      padding: 5px 8px;
      font-size: 11px;
      color: var(--ink-2);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Sticky Human Intervene Dock */
    .intervene-dock {
      position: fixed;
      bottom: 0;
      left: 296px;
      right: 0;
      background: rgba(255, 255, 255, 0.94);
      backdrop-filter: blur(12px);
      border-top: 1px solid var(--border);
      padding: 12px 24px;
      z-index: 25;
    }
    .intervene-inner {
      max-width: 1040px;
      margin: 0 auto;
      display: flex;
      gap: 10px;
      align-items: center;
    }
    .input-field {
      width: 100%;
      min-height: 42px;
      padding: 9px 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border-strong);
      background: var(--surface);
      font-size: 13.5px;
      outline: none;
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }
    .input-field:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(13, 122, 113, 0.14);
    }
    textarea.input-field {
      min-height: 88px;
      resize: vertical;
      line-height: 1.5;
    }

    /* Empty State */
    .empty-hero {
      text-align: center;
      padding: 56px 24px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 18px;
      max-width: 560px;
      margin: 40px auto;
      box-shadow: var(--shadow-sm);
    }
    .empty-hero h2 { margin: 0 0 8px; font-size: 20px; }
    .empty-hero p { margin: 0 0 20px; color: var(--ink-2); }

    /* One-Screen Launch Modal */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.45);
      backdrop-filter: blur(4px);
      display: grid;
      place-items: center;
      padding: 16px;
      z-index: 60;
      overflow-y: auto;
    }
    .modal-card {
      width: 100%;
      max-width: 640px;
      background: var(--surface);
      border-radius: 18px;
      box-shadow: var(--shadow-lg);
      border: 1px solid var(--border);
      overflow: hidden;
    }
    .modal-head {
      padding: 18px 22px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .modal-head h2 { margin: 0; font-size: 17px; }
    .modal-head p { margin: 3px 0 0; font-size: 12.5px; color: var(--ink-2); }
    .modal-body {
      padding: 18px 22px;
      display: flex;
      flex-direction: column;
      gap: 15px;
      max-height: 75vh;
      overflow-y: auto;
    }
    .modal-foot {
      padding: 14px 22px;
      border-top: 1px solid var(--border);
      background: var(--surface-soft);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .form-grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
    .field-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .field-label {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--ink);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .field-hint {
      font-size: 11.5px;
      font-weight: 500;
      color: var(--ink-3);
      white-space: nowrap;
    }

    .round-pills {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr)) 86px;
      gap: 8px;
    }
    .round-btn {
      min-height: 42px;
      border-radius: 10px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      font-weight: 600;
      font-size: 13px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 4px 6px;
    }
    .round-btn span { font-size: 10.5px; font-weight: 500; color: var(--ink-3); }
    .round-btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }
    .round-btn.active span { color: var(--accent); }

    .mode-cards {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .mode-card {
      text-align: left;
      padding: 11px 12px;
      border-radius: 11px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .mode-card strong { font-size: 13px; }
    .mode-card span { font-size: 11.5px; color: var(--ink-2); }
    .mode-card.active {
      background: var(--accent-soft);
      border-color: var(--accent);
    }
    .example-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .example-chip {
      border: 1px solid var(--border);
      background: var(--surface-soft);
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      color: var(--ink-2);
    }
    .example-chip:hover { border-color: var(--accent); color: var(--accent); }

    /* Lightbox */
    .lightbox {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.85);
      display: grid;
      place-items: center;
      padding: 20px;
      z-index: 80;
    }
    .lightbox img {
      max-width: 92vw;
      max-height: 88vh;
      border-radius: 12px;
      box-shadow: var(--shadow-lg);
    }

    /* Toast */
    .toast {
      position: fixed;
      top: 16px;
      right: 16px;
      background: #0f172a;
      color: #fff;
      padding: 10px 16px;
      border-radius: 10px;
      font-size: 13px;
      font-weight: 600;
      box-shadow: var(--shadow-md);
      z-index: 90;
    }

    /* Mobile Responsive */
    .mobile-bar { display: none; }
    @media (max-width: 920px) {
      .app-shell { grid-template-columns: 1fr; }
      .sidebar { display: none; }
      .mobile-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 12px 14px;
        background: var(--surface);
        border-bottom: 1px solid var(--border);
      }
      .topbar { padding: 12px 14px; }
      .board-content { padding: 14px 14px 136px; }
      .relay-strip, .contract-grid, .form-grid-2, .mode-cards { grid-template-columns: 1fr; }
      .media-block { grid-template-columns: 1fr; }
      .video-card { width: 100%; max-width: 280px; margin: 0 auto; }
      .round-pills { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .intervene-dock { left: 0; padding: 10px 12px; }
      .intervene-inner { flex-direction: column; align-items: stretch; }
    }
  </style>
</head>
<body>
  <div class="mobile-bar">
    <div class="brand">
      <div class="brand-badge">接</div>
      <div>
        <div class="brand-title">多机接力</div>
        <div id="mobileStatus" class="brand-sub">加载中…</div>
      </div>
    </div>
    <button id="btnMobileNew" class="btn btn-primary btn-sm" type="button">+ 新建任务</button>
  </div>

  <div class="app-shell">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-badge">接</div>
        <div>
          <div class="brand-title">Multi-Host Relay</div>
          <div class="brand-sub">多机接力 · v${pluginVersion}</div>
        </div>
      </div>

      <button id="btnOpenLaunch" class="btn btn-primary btn-full" type="button">
        🚀 新建协作任务
      </button>

      <div class="section-label">
        <span>在线电脑 / 会话</span>
        <button id="btnRefreshTargets" class="btn btn-sm" type="button" style="min-height:24px;padding:0 8px;font-size:11px;">刷新</button>
      </div>
      <div id="machineRoster" class="machine-roster">
        <div class="machine-meta">正在拉取在线电脑…</div>
      </div>

      <div class="section-label">
        <span>协作任务列表</span>
        <span id="topicCountBadge">0</span>
      </div>
      <div id="topicList" class="topic-list"></div>
    </aside>

    <main class="main">
      <header id="topbar" class="topbar">
        <div class="topbar-left">
          <div class="topbar-title-row">
            <h1 id="activeTitle">多机接力</h1>
            <span id="activeStatusPill" class="pill pill-neutral">等待发起</span>
          </div>
          <div id="activeSub" class="topbar-sub">点击「新建协作任务」，一屏选好开发机、验收机、轮数和目标即可自动开跑</div>
        </div>
        <div id="topbarActions" class="topbar-actions"></div>
      </header>

      <div id="boardContent" class="board-content"></div>
    </main>
  </div>

  <!-- Sticky Bottom Human Intervene Dock -->
  <div id="interveneDock" class="intervene-dock hidden">
    <div class="intervene-inner">
      <input id="interveneInput" class="input-field" type="text" placeholder="随时插话纠偏（最高优先级）：例如「别改配色，把导出按钮放大并居中」…" />
      <input id="interveneNonGoal" class="input-field" type="text" style="max-width:240px;" placeholder="顺手加一条不做项（可选）" />
      <button id="btnSendIntervene" class="btn btn-primary" type="button" style="white-space:nowrap;">💬 发送插话</button>
    </div>
  </div>

  <!-- One-Screen Launch Modal -->
  <div id="launchModal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="launchModalTitle">
    <div class="modal-card">
      <div class="modal-head">
        <div>
          <h2 id="launchModalTitle">🚀 新建多机协作任务</h2>
          <p>一屏选好开发机、验收机、轮数和目标，点击开始后两台电脑自动接力执行。</p>
        </div>
        <button id="btnCloseLaunch" class="btn btn-sm" type="button">关闭</button>
      </div>

      <div class="modal-body">
        <div class="form-grid-2">
          <div class="field-group">
            <label class="field-label" for="selBuilder">
              <span>1. 开发机（Builder）</span>
              <span class="field-hint">负责改代码</span>
            </label>
            <select id="selBuilder" class="input-field"></select>
          </div>
          <div class="field-group">
            <label class="field-label" for="selVerifier">
              <span>2. 验收机（Verifier）</span>
              <span class="field-hint">录屏看视频审校</span>
            </label>
            <select id="selVerifier" class="input-field"></select>
          </div>
        </div>

        <div class="field-group">
          <div class="field-label">
            <span>3. 最大轮数（满轮自动锁死停手，防止空转）</span>
            <span id="roundSummaryHint" class="field-hint">当前已选：${defaultMaxRounds} 轮</span>
          </div>
          <div class="round-pills" id="roundPills">
            <button type="button" class="round-btn" data-rounds="4">4 轮<span>快速小改</span></button>
            <button type="button" class="round-btn" data-rounds="6">6 轮<span>常规优化</span></button>
            <button type="button" class="round-btn active" data-rounds="10">10 轮<span>深度打磨</span></button>
            <button type="button" class="round-btn" data-rounds="15">15 轮<span>大功能</span></button>
            <input id="customRoundsInput" class="input-field" type="number" min="2" max="30" value="${defaultMaxRounds}" aria-label="自定义轮数" />
          </div>
        </div>

        <div class="field-group">
          <div class="field-label"><span>4. 启动方式</span></div>
          <div class="mode-cards">
            <button type="button" class="mode-card active" data-mode="scoping">
              <strong>📋 先确认范围再开跑（推荐）</strong>
              <span>适合大白话模糊目标，先出验收标准 + 不做清单等你 1 键确认。</span>
            </button>
            <button type="button" class="mode-card" data-mode="direct">
              <strong>⚡ 直接开跑第 1 轮</strong>
              <span>需求已经很清楚，跳过第 0 轮调研直接唤醒开发机写代码。</span>
            </button>
          </div>
        </div>

        <div class="field-group">
          <label class="field-label" for="goalInput">
            <span>5. 你想让它们做什么？（直接说大白话）</span>
          </label>
          <textarea id="goalInput" class="input-field" placeholder="例如：优化移动端结果卡片排版与导出清晰度，确保 390px 视口下核心结论一眼看清且不裁切。"></textarea>
          <div class="example-chips">
            <button type="button" class="example-chip" data-example="优化移动端结果卡片排版与导出清晰度，390px 视口下核心结论一眼看清，提交后自动滚到结果区。">示例：优化移动端卡片与交互</button>
            <button type="button" class="example-chip" data-example="修复详情预览区的底部半行文字裁切问题，并确保移动端切换标签页时无布局跳动。">示例：修复预览区裁切问题</button>
          </div>
        </div>
      </div>

      <div class="modal-foot">
        <span id="launchStatusNote" class="field-hint">所有改动只推独立分支，绝不直接改 main。</span>
        <div style="display:flex;gap:8px;">
          <button id="btnCancelLaunch" class="btn" type="button">取消</button>
          <button id="btnSubmitLaunch" class="btn btn-primary" type="button">🚀 开始执行</button>
        </div>
      </div>
    </div>
  </div>

  <!-- Optional Auth Unlock Modal (only shown if server requires PLUGIN_ACCESS_TOKEN) -->
  <div id="authModal" class="modal-backdrop hidden">
    <div class="modal-card" style="max-width:420px;">
      <div class="modal-head">
        <div>
          <h2>🔐 输入插件访问密钥</h2>
          <p>当前插件服务端启用了 Bearer Token 保护。</p>
        </div>
      </div>
      <div class="modal-body">
        <input id="tokenInput" class="input-field" type="password" placeholder="粘贴 PLUGIN_ACCESS_TOKEN" />
      </div>
      <div class="modal-foot">
        <span></span>
        <button id="btnSaveToken" class="btn btn-primary" type="button">解锁黑板</button>
      </div>
    </div>
  </div>

  <!-- Fullscreen Screenshot Lightbox -->
  <div id="lightbox" class="lightbox hidden">
    <img id="lightboxImg" src="" alt="验收截图大图" />
  </div>

  <div id="toast" class="toast hidden"></div>

  <script>
    const DEFAULT_MAX_ROUNDS = ${Number(defaultMaxRounds) || 10};
    const state = {
      token: sessionStorage.getItem('ac_plugin_token') || '',
      topics: [],
      targets: [],
      bindingsByWorkspace: {},
      selectedTopicId: new URLSearchParams(location.search).get('topic') || '',
      activeBoard: null,
      launchRounds: DEFAULT_MAX_ROUNDS,
      launchMode: 'scoping',
    };

    const STATUS_MAP = {
      SCOPING: { label: '第 0 轮调研中', cls: 'pill-info' },
      WAITING_SCOPE_CONFIRM: { label: '待你确认范围', cls: 'pill-warning' },
      ACTIVE: { label: '自动协作中', cls: 'pill-info' },
      PAUSED_MAX_ROUNDS: { label: '已达轮次上限', cls: 'pill-warning' },
      ESCALATED_TO_HUMAN: { label: '触发熔断·待拍板', cls: 'pill-danger' },
      APPROVED: { label: '验收通过', cls: 'pill-success' },
      CLOSED: { label: '已关闭', cls: 'pill-neutral' },
    };

    const ROLE_LABEL = {
      pm: { text: 'PM 范围调研', cls: 'pill-info' },
      builder: { text: 'Builder 开发', cls: 'pill-teal' },
      verifier: { text: 'Verifier 录屏验收', cls: 'pill-warning' },
      human: { text: '老板拍板 / 插话', cls: 'pill-success' },
      gatekeeper: { text: '守门裁决', cls: 'pill-neutral' },
      system: { text: '系统熔断', cls: 'pill-danger' },
    };

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.add('hidden'), 3200);
    }

    async function apiFetch(url, opts = {}) {
      const headers = { ...(opts.headers || {}) };
      if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
      const resp = await fetch(url, { ...opts, headers });
      if (resp.status === 401) {
        document.getElementById('authModal').classList.remove('hidden');
        throw new Error('UNAUTHORIZED');
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok === false) {
        throw new Error(data.error || ('HTTP ' + resp.status));
      }
      return data;
    }

    function mediaUrl(topicId, filePath) {
      if (state.activeBoard && state.activeBoard.mediaUrls && state.activeBoard.mediaUrls[filePath]) {
        return state.activeBoard.mediaUrls[filePath];
      }
      const q = new URLSearchParams({ topicId, file: filePath });
      return '/api/media?' + q.toString();
    }

    function formatTime(iso) {
      if (!iso) return '';
      try {
        const d = new Date(iso);
        return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } catch { return ''; }
    }

    function renderMachineRoster() {
      const box = document.getElementById('machineRoster');
      const mobileSub = document.getElementById('mobileStatus');
      const online = state.targets.filter((t) => t.online !== false);
      if (online.length === 0) {
        const boundList = [];
        for (const ws of Object.keys(state.bindingsByWorkspace || {})) {
          const b = state.bindingsByWorkspace[ws];
          if (b.builder) boundList.push({ hostName: b.builder.host_name || b.builder.host_id, title: 'Builder · ' + (b.builder.session_title || ws), online: true });
          if (b.verifier) boundList.push({ hostName: b.verifier.host_name || b.verifier.host_id, title: 'Verifier · ' + (b.verifier.session_title || ws), online: true });
        }
        if (boundList.length === 0) {
          box.innerHTML = '<div class="machine-meta">未连接 PocketAgents Hub（可在启动窗手动填写或连接 Hub 后自动拉取）</div>';
          mobileSub.textContent = '本地模式';
          return;
        }
        mobileSub.textContent = '已绑定 ' + boundList.length + ' 个会话';
        box.innerHTML = boundList.map((m) =>
          '<div class="machine-row"><span class="dot online"></span><div style="min-width:0;"><div class="machine-name">' + esc(m.hostName) + '</div><div class="machine-meta">' + esc(m.title) + '</div></div></div>'
        ).join('');
        return;
      }
      mobileSub.textContent = online.length + ' 个在线会话';
      box.innerHTML = online.map((t) =>
        '<div class="machine-row"><span class="dot online"></span><div style="min-width:0;"><div class="machine-name">' + esc(t.hostName || t.hostId) + '</div><div class="machine-meta">' + esc((t.project || 'default') + ' · ' + (t.title || t.agentId)) + '</div></div></div>'
      ).join('');
    }

    function renderTopicList() {
      const el = document.getElementById('topicList');
      document.getElementById('topicCountBadge').textContent = String(state.topics.length);
      if (state.topics.length === 0) {
        el.innerHTML = '<div class="machine-meta" style="padding:6px;">还没有协作任务，点上方蓝色按钮发起第一个吧。</div>';
        return;
      }
      el.innerHTML = state.topics.map((t) => {
        const st = STATUS_MAP[t.status] || { label: t.status, cls: 'pill-neutral' };
        const isActive = t.id === state.selectedTopicId;
        return '<button type="button" class="topic-item ' + (isActive ? 'active' : '') + '" data-topic-id="' + esc(t.id) + '">' +
          '<div class="topic-item-title">' + esc(t.title) + '</div>' +
          '<div class="topic-item-meta"><span class="pill ' + st.cls + '">' + esc(st.label) + '</span><span>' + t.current_round + '/' + t.max_rounds + ' 轮</span></div>' +
        '</button>';
      }).join('');
      el.querySelectorAll('.topic-item').forEach((btn) => {
        btn.addEventListener('click', () => selectTopic(btn.dataset.topicId));
      });
    }

    function renderActiveBoard() {
      const content = document.getElementById('boardContent');
      const dock = document.getElementById('interveneDock');
      const topActions = document.getElementById('topbarActions');

      if (!state.activeBoard || !state.activeBoard.topic) {
        document.getElementById('activeTitle').textContent = '多机接力';
        const pill = document.getElementById('activeStatusPill');
        pill.className = 'pill pill-neutral';
        pill.textContent = '待发起任务';
        document.getElementById('activeSub').textContent = '在一个窗口里选好开发机、验收机、轮数和目标，点击开始即可自动运行';
        topActions.innerHTML = '<button class="btn btn-primary" type="button" id="btnTopNew">🚀 新建协作任务</button>';
        document.getElementById('btnTopNew').onclick = openLaunchModal;
        dock.classList.add('hidden');
        content.innerHTML = '<div class="empty-hero"><h2>还没有正在跑的多机协作任务</h2><p>选一台电脑做 <strong>Builder（开发）</strong>，选另一台做 <strong>Verifier（录屏验收）</strong>，设好最大轮数和目标，就能让它们自动配合并把每轮录像和截图贴到这里。</p><button class="btn btn-primary" type="button" id="btnHeroLaunch">🚀 新建第一个协作任务</button></div>';
        document.getElementById('btnHeroLaunch').onclick = openLaunchModal;
        return;
      }

      const { topic, messages = [], decisions = [] } = state.activeBoard;
      const st = STATUS_MAP[topic.status] || { label: topic.status, cls: 'pill-neutral' };
      const bindings = (state.bindingsByWorkspace && state.bindingsByWorkspace[topic.workspace_key || 'default']) || {};
      const lockedPasses = decisions.filter((d) => d.kind === 'locked_pass');

      document.getElementById('activeTitle').textContent = topic.title;
      const pill = document.getElementById('activeStatusPill');
      pill.className = 'pill ' + st.cls;
      pill.textContent = st.label;
      document.getElementById('activeSub').innerHTML =
        '<span>工作区：<strong>' + esc(topic.workspace_key || topic.repo || 'default') + '</strong></span>' +
        (topic.git_branch ? '<span>分支：<code>' + esc(topic.git_branch) + '</code></span>' : '') +
        '<span>进度：<strong>' + topic.current_round + ' / ' + topic.max_rounds + ' 轮</strong></span>';

      // Contextual top actions
      const acts = [];
      if (topic.status === 'WAITING_SCOPE_CONFIRM') {
        acts.push('<button class="btn btn-primary btn-sm" data-act="confirm_scope">✅ 确认范围，开跑 ' + topic.max_rounds + ' 轮</button>');
      } else if (topic.status === 'ACTIVE' || topic.status === 'SCOPING') {
        if (topic.auto_relay) {
          acts.push('<button class="btn btn-sm" data-act="pause_auto">⏸ 暂停接力</button>');
        } else {
          acts.push('<button class="btn btn-primary btn-sm" data-act="resume_auto">▶ 恢复下一轮</button>');
        }
        acts.push('<button class="btn btn-soft btn-sm" data-act="approve">✅ 提前批准收工</button>');
      } else if (topic.status === 'PAUSED_MAX_ROUNDS' || topic.status === 'ESCALATED_TO_HUMAN') {
        acts.push('<button class="btn btn-primary btn-sm" data-act="approve">✅ 按现版批准收工</button>');
        acts.push('<button class="btn btn-sm" data-act="extend">➕ 加 4 轮继续</button>');
      }
      acts.push('<button class="btn btn-sm" id="btnTopLaunch">+ 新建任务</button>');
      topActions.innerHTML = acts.join('');
      topActions.querySelectorAll('[data-act]').forEach((b) => {
        b.addEventListener('click', () => runIntervene(b.dataset.act));
      });
      const topLaunchBtn = document.getElementById('btnTopLaunch');
      if (topLaunchBtn) topLaunchBtn.onclick = openLaunchModal;

      // Show bottom dock unless CLOSED
      if (topic.status !== 'CLOSED') dock.classList.remove('hidden');
      else dock.classList.add('hidden');

      const pct = Math.min(100, Math.round((topic.current_round / Math.max(1, topic.max_rounds)) * 100));
      const bHost = bindings.builder ? (bindings.builder.host_name || bindings.builder.host_id) : '未指定';
      const bSess = bindings.builder ? (bindings.builder.session_title || bindings.builder.agent_id) : '请新建任务绑定';
      const vHost = bindings.verifier ? (bindings.verifier.host_name || bindings.verifier.host_id) : '未指定';
      const vSess = bindings.verifier ? (bindings.verifier.session_title || bindings.verifier.agent_id) : '请新建任务绑定';

      const acList = (topic.contract?.acceptance_criteria || []);
      const ngList = (topic.contract?.non_goals || []);

      let html = '';

      if (topic.status === 'WAITING_SCOPE_CONFIRM') {
        html += '<div class="scope-banner">' +
          '<div class="scope-banner-title">📋 第 0 轮范围方案已就绪，请花 10 秒确认边界再开跑</div>' +
          '<div>确认后会立刻自动唤醒开发机（' + esc(bHost) + '）开跑第 1/' + topic.max_rounds + ' 轮，全程严守下方不做清单。</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
            '<button class="btn btn-primary btn-sm" id="btnBannerConfirm">✅ 确认范围，开始自动执行</button>' +
            '<button class="btn btn-sm" id="btnBannerRevise">✏️ 按底部插话框意见重新收窄范围</button>' +
          '</div>' +
        '</div>';
      }

      // Overview & Contract card
      html += '<section class="card">' +
        '<div class="card-head">' +
          '<div class="card-title">🎯 原始目标与双机接力状态</div>' +
          '<span class="pill ' + (topic.auto_relay ? 'pill-success' : 'pill-warning') + '">' +
            (topic.auto_relay ? '自动接力开启' : '自动接力已暂停') +
          '</span>' +
        '</div>' +
        '<div style="font-size:14px;color:var(--ink);margin-bottom:12px;">' + esc(topic.goal) + '</div>' +
        '<div class="relay-strip">' +
          '<div class="role-box ' + (topic.next_turn_role === 'builder' && topic.status === 'ACTIVE' ? 'is-turn' : '') + '">' +
            '<div><div class="role-kicker">开发机 · Builder</div><div class="role-host">' + esc(bHost) + '</div><div class="role-sub">' + esc(bSess) + '</div></div>' +
            (topic.next_turn_role === 'builder' && topic.status === 'ACTIVE' ? '<span class="pill pill-teal">● 执行中</span>' : '<span class="pill pill-neutral">待命</span>') +
          '</div>' +
          '<div class="role-box ' + (topic.next_turn_role === 'verifier' && topic.status === 'ACTIVE' ? 'is-turn' : '') + '">' +
            '<div><div class="role-kicker">验收机 · Verifier（录屏看视频）</div><div class="role-host">' + esc(vHost) + '</div><div class="role-sub">' + esc(vSess) + '</div></div>' +
            (topic.next_turn_role === 'verifier' && topic.status === 'ACTIVE' ? '<span class="pill pill-warning">● 验收中</span>' : '<span class="pill pill-neutral">待命</span>') +
          '</div>' +
        '</div>' +
        '<div class="progress-wrap">' +
          '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%;"></div></div>' +
          '<span class="progress-label">已跑 ' + topic.current_round + ' / ' + topic.max_rounds + ' 轮</span>' +
        '</div>' +
        (topic.human_paused_reason ? '<div class="pill pill-danger" style="margin-top:10px;border-radius:8px;padding:6px 10px;white-space:normal;">原因：' + esc(topic.human_paused_reason) + '</div>' : '') +
        ((acList.length || ngList.length) ? (
          '<div class="contract-grid">' +
            '<div class="contract-col"><h4>✅ 冻结验收标准（只按这几条打分）</h4>' +
              (acList.length ? '<ol class="clean-list">' + acList.map((c) => '<li>' + esc(c) + '</li>').join('') + '</ol>' : '<div class="machine-meta">等待第 0 轮生成</div>') +
            '</div>' +
            '<div class="contract-col"><h4>🚫 明确不做清单（严禁越界加戏）</h4>' +
              (ngList.length ? '<ul class="clean-list">' + ngList.map((n) => '<li>' + esc(n) + '</li>').join('') + '</ul>' : '<div class="machine-meta">暂无限制</div>') +
            '</div>' +
          '</div>'
        ) : '') +
        (lockedPasses.length ? '<div class="locked-strip">' + lockedPasses.map((d) => '<span class="pill pill-success">🔒 已锁定：' + esc(d.content) + '</span>').join('') + '</div>' : '') +
      '</section>';

      // Round Timeline
      html += '<section class="timeline">';
      for (const m of messages) {
        const rm = ROLE_LABEL[m.sender_role] || { text: m.sender_role, cls: 'pill-neutral' };
        const s = m.structured || {};
        const issues = Array.isArray(s.issues) ? s.issues : [];
        const files = Array.isArray(s.changed_files) ? s.changed_files : [];
        const mediaFiles = Array.from(new Set([...(m.artifacts || []), ...(Array.isArray(s.screenshots) ? s.screenshots : [])]));
        const videos = mediaFiles.filter((f) => /\.mp4$/i.test(f));
        const images = mediaFiles.filter((f) => /\.(png|jpe?g|webp)$/i.test(f));

        html += '<article class="msg-card role-' + esc(m.sender_role) + '">' +
          '<div class="msg-head">' +
            '<div class="msg-sender">' +
              '<span class="round-chip">R' + m.round + '</span>' +
              '<span class="pill ' + rm.cls + '">' + esc(rm.text) + '</span>' +
              (m.sender_id ? '<span class="msg-time">' + esc(m.sender_id) + '</span>' : '') +
              (s.verdict ? '<span class="pill ' + (s.verdict === 'approve' ? 'pill-success' : 'pill-warning') + '">' + (s.verdict === 'approve' ? '✅ 验收通过' : '🔁 要求修改') + '</span>' : '') +
            '</div>' +
            '<span class="msg-time">' + esc(formatTime(m.created_at)) + '</span>' +
          '</div>' +
          '<div class="msg-summary">' + esc(m.summary) + '</div>' +
          (m.body ? '<div class="msg-body">' + esc(m.body) + '</div>' : '');

        if (files.length || s.commit_sha || s.build_status) {
          html += '<div class="meta-tags">';
          if (s.commit_sha) html += '<span class="code-chip">commit ' + esc(s.commit_sha) + '</span>';
          if (s.build_status && s.build_status !== 'unknown') html += '<span class="code-chip">' + esc(s.build_status) + '</span>';
          for (const f of files.slice(0, 6)) html += '<span class="code-chip">' + esc(f) + '</span>';
          html += '</div>';
        }

        if (issues.length) {
          html += '<div class="issue-list">' + issues.map((iss) => {
            const sevCls = iss.severity === 'P0' ? 'pill-danger' : iss.severity === 'P1' ? 'pill-warning' : 'pill-neutral';
            const sevTag = iss.severity === 'P0' ? 'P0 严重阻塞' : iss.severity === 'P1' ? 'P1 必改问题' : 'P2 建议（不阻塞）';
            return '<div class="issue-row sev-' + esc(iss.severity) + '">' +
              '<div class="issue-title"><span class="pill ' + sevCls + '">' + sevTag + '</span><span>' + esc(iss.title) + '</span></div>' +
              (iss.evidence ? '<div class="issue-ev">证据：' + esc(iss.evidence) + '</div>' : '') +
            '</div>';
          }).join('') + '</div>';
        }

        if (videos.length || images.length) {
          html += '<div class="media-block">';
          if (videos.length) {
            const vUrl = mediaUrl(topic.id, videos[0]);
            html += '<div class="video-card">' +
              '<video controls playsinline preload="metadata" src="' + esc(vUrl) + '"></video>' +
              '<div class="video-caption"><span>🎬 实操录屏</span><a href="' + esc(vUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#5eead4;text-decoration:none;">原视频 ↗</a></div>' +
            '</div>';
          }
          if (images.length) {
            html += '<div class="shot-grid">' + images.map((imgPath) => {
              const u = mediaUrl(topic.id, imgPath);
              const name = imgPath.split('/').pop();
              return '<button type="button" class="shot-thumb" data-full="' + esc(u) + '">' +
                '<img src="' + esc(u) + '" alt="' + esc(name) + '" loading="lazy" />' +
                '<span class="shot-name">' + esc(name) + '</span>' +
              '</button>';
            }).join('') + '</div>';
          }
          html += '</div>';
        }

        html += '</article>';
      }
      html += '</section>';

      content.innerHTML = html;

      const confirmBtn = document.getElementById('btnBannerConfirm');
      if (confirmBtn) confirmBtn.onclick = () => runIntervene('confirm_scope');
      const reviseBtn = document.getElementById('btnBannerRevise');
      if (reviseBtn) reviseBtn.onclick = () => runIntervene('revise_scope');
      content.querySelectorAll('.shot-thumb').forEach((el) => {
        el.addEventListener('click', () => {
          document.getElementById('lightboxImg').src = el.dataset.full;
          document.getElementById('lightbox').classList.remove('hidden');
        });
      });
    }

    function populateLaunchDropdowns() {
      const selB = document.getElementById('selBuilder');
      const selV = document.getElementById('selVerifier');
      const options = [];
      for (const t of state.targets) {
        const key = JSON.stringify({
          hostId: t.hostId,
          hostName: t.hostName || t.hostId,
          agentId: t.agentId,
          sessionTitle: t.title || t.sessionTitle || t.agentId,
          project: t.project || 'default',
          harness: t.harness || '',
          cwd: t.cwd || '',
        });
        const label = (t.online === false ? '⚪ ' : '🟢 ') + (t.hostName || t.hostId) + ' · ' + (t.title || t.project || t.agentId);
        options.push({ key, label });
      }
      // Fallback to existing bindings if Hub returned none
      if (options.length === 0) {
        const seen = new Set();
        for (const ws of Object.keys(state.bindingsByWorkspace || {})) {
          for (const role of ['builder', 'verifier', 'pm']) {
            const b = state.bindingsByWorkspace[ws][role];
            if (!b) continue;
            const id = b.host_id + '::' + b.agent_id;
            if (seen.has(id)) continue;
            seen.add(id);
            const key = JSON.stringify({
              hostId: b.host_id,
              hostName: b.host_name || b.host_id,
              agentId: b.agent_id,
              sessionTitle: b.session_title || b.agent_id,
              project: ws,
              harness: b.harness || '',
              cwd: b.cwd || '',
            });
            options.push({ key, label: '🟢 ' + (b.host_name || b.host_id) + ' · ' + (b.session_title || ws) });
          }
        }
      }
      if (options.length === 0) {
        options.push(
          { key: JSON.stringify({ hostId: 'mac-a', hostName: '电脑 A (本地)', agentId: 'session-builder', sessionTitle: 'demo-app 开发会话', project: 'demo-app' }), label: '💻 电脑 A · demo-app 开发会话（待连 Hub）' },
          { key: JSON.stringify({ hostId: 'mac-b', hostName: '电脑 B (本地)', agentId: 'session-verifier', sessionTitle: 'demo-app 验收会话', project: 'demo-app' }), label: '💻 电脑 B · demo-app 验收会话（待连 Hub）' }
        );
      }

      const optHtml = options.map((o) => '<option value="' + esc(o.key) + '">' + esc(o.label) + '</option>').join('');
      selB.innerHTML = optHtml;
      selV.innerHTML = optHtml;
      // Honor existing Builder / Verifier bindings if present in live options
      const allWs = Object.values(state.bindingsByWorkspace || {});
      const savedB = allWs.find((w) => w.builder)?.builder;
      const savedV = allWs.find((w) => w.verifier)?.verifier;
      const idxB = savedB ? options.findIndex((o) => {
        const p = JSON.parse(o.key);
        return p.hostId === savedB.host_id && p.agentId === savedB.agent_id;
      }) : -1;
      const idxV = savedV ? options.findIndex((o) => {
        const p = JSON.parse(o.key);
        return p.hostId === savedV.host_id && p.agentId === savedV.agent_id;
      }) : -1;
      selB.selectedIndex = idxB >= 0 ? idxB : 0;
      if (idxV >= 0) selV.selectedIndex = idxV;
      else if (options.length >= 2) selV.selectedIndex = selB.selectedIndex === 0 ? 1 : 0;
    }

    function openLaunchModal() {
      populateLaunchDropdowns();
      document.getElementById('launchModal').classList.remove('hidden');
      setTimeout(() => document.getElementById('goalInput').focus(), 40);
    }

    function closeLaunchModal() {
      document.getElementById('launchModal').classList.add('hidden');
    }

    async function selectTopic(topicId) {
      state.selectedTopicId = topicId;
      renderTopicList();
      try {
        state.activeBoard = await apiFetch('/api/board/' + encodeURIComponent(topicId));
        renderActiveBoard();
      } catch (err) {
        if (err.message !== 'UNAUTHORIZED') showToast('读取黑板失败：' + err.message);
      }
    }

    async function refreshState({ silent = false } = {}) {
      try {
        const data = await apiFetch('/api/ui/state');
        state.topics = data.topics || [];
        state.targets = data.targets || [];
        state.bindingsByWorkspace = data.bindingsByWorkspace || {};
        renderMachineRoster();
        if (!state.selectedTopicId && state.topics.length > 0) {
          state.selectedTopicId = state.topics[0].id;
        }
        renderTopicList();
        if (state.selectedTopicId) {
          state.activeBoard = await apiFetch('/api/board/' + encodeURIComponent(state.selectedTopicId));
        } else {
          state.activeBoard = null;
        }
        renderActiveBoard();
      } catch (err) {
        if (!silent && err.message !== 'UNAUTHORIZED') showToast('加载失败：' + err.message);
      }
    }

    async function runIntervene(action) {
      if (!state.selectedTopicId) return;
      const msgEl = document.getElementById('interveneInput');
      const ngEl = document.getElementById('interveneNonGoal');
      const message = msgEl.value.trim();
      const nonGoal = ngEl.value.trim();
      try {
        const res = await apiFetch('/api/ui/intervene', {
          method: 'POST',
          body: JSON.stringify({
            topicId: state.selectedTopicId,
            action,
            message,
            addNonGoals: nonGoal ? [nonGoal] : [],
            extraRounds: action === 'extend' ? 4 : 0,
          }),
        });
        if (action === 'redirect' || action === 'revise_scope') {
          msgEl.value = '';
          ngEl.value = '';
        }
        showToast(res.toast || '操作已生效');
        await refreshState({ silent: true });
      } catch (err) {
        showToast('操作失败：' + err.message);
      }
    }

    // Wire events
    document.getElementById('btnOpenLaunch').onclick = openLaunchModal;
    document.getElementById('btnMobileNew').onclick = openLaunchModal;
    document.getElementById('btnCloseLaunch').onclick = closeLaunchModal;
    document.getElementById('btnCancelLaunch').onclick = closeLaunchModal;
    document.getElementById('btnRefreshTargets').onclick = () => refreshState().then(() => showToast('已刷新在线电脑列表'));
    document.getElementById('btnSendIntervene').onclick = () => {
      const msg = document.getElementById('interveneInput').value.trim();
      if (!msg) return showToast('请先输入你想插话的指示');
      const act = state.activeBoard?.topic?.status === 'WAITING_SCOPE_CONFIRM' ? 'revise_scope' : 'redirect';
      runIntervene(act);
    };
    document.getElementById('lightbox').onclick = () => document.getElementById('lightbox').classList.add('hidden');

    document.getElementById('roundPills').querySelectorAll('.round-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const n = Number(btn.dataset.rounds);
        state.launchRounds = n;
        document.getElementById('customRoundsInput').value = String(n);
        document.getElementById('roundSummaryHint').textContent = '当前已选：' + n + ' 轮';
        document.getElementById('roundPills').querySelectorAll('.round-btn').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
    document.getElementById('customRoundsInput').addEventListener('input', (e) => {
      const n = Math.max(2, Math.min(30, Number(e.target.value) || DEFAULT_MAX_ROUNDS));
      state.launchRounds = n;
      document.getElementById('roundSummaryHint').textContent = '当前已选：' + n + ' 轮';
      document.getElementById('roundPills').querySelectorAll('.round-btn').forEach((b) => b.classList.toggle('active', Number(b.dataset.rounds) === n));
    });

    document.querySelectorAll('.mode-card').forEach((card) => {
      card.addEventListener('click', () => {
        state.launchMode = card.dataset.mode;
        document.querySelectorAll('.mode-card').forEach((c) => c.classList.toggle('active', c === card));
      });
    });

    document.querySelectorAll('.example-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        document.getElementById('goalInput').value = chip.dataset.example;
      });
    });

    document.getElementById('btnSubmitLaunch').onclick = async () => {
      const goal = document.getElementById('goalInput').value.trim();
      if (!goal) return showToast('请先填写你想让 AI 做什么');
      const builder = JSON.parse(document.getElementById('selBuilder').value);
      const verifier = JSON.parse(document.getElementById('selVerifier').value);
      const btn = document.getElementById('btnSubmitLaunch');
      btn.disabled = true;
      btn.textContent = '正在启动…';
      try {
        const res = await apiFetch('/api/ui/start', {
          method: 'POST',
          body: JSON.stringify({
            workspaceKey: builder.project || 'default',
            repo: builder.project || '',
            builder,
            verifier,
            maxRounds: state.launchRounds,
            mode: state.launchMode,
            goal,
          }),
        });
        closeLaunchModal();
        document.getElementById('goalInput').value = '';
        state.selectedTopicId = res.topic.id;
        showToast(res.toast || '任务已启动！');
        await refreshState({ silent: true });
      } catch (err) {
        showToast('启动失败：' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = '🚀 开始执行';
      }
    };

    document.getElementById('btnSaveToken').onclick = () => {
      state.token = document.getElementById('tokenInput').value.trim();
      sessionStorage.setItem('ac_plugin_token', state.token);
      document.getElementById('authModal').classList.add('hidden');
      refreshState();
    };

    // Initial load (+ auto-open modal if ?new=1)
    refreshState().then(() => {
      if (new URLSearchParams(location.search).get('new') === '1') {
        openLaunchModal();
      }
    });
    // Gentle 6s poll when no video is playing and modal is closed
    setInterval(() => {
      const modalOpen = !document.getElementById('launchModal').classList.contains('hidden');
      const anyPlaying = Array.from(document.querySelectorAll('video')).some((v) => !v.paused);
      if (!modalOpen && !anyPlaying && document.visibilityState === 'visible') {
        refreshState({ silent: true });
      }
    }, 6000);
  </script>
</body>
</html>`;
}
