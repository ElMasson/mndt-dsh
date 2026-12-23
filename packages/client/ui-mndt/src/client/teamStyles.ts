/**
 * Presentation of the team screen's frame, translated from mndt-web (`src/styles.css` tokens,
 * `components/shell/AppShell.tsx` and `Rail.tsx` classes): the same colours, radii, spacing and
 * motion, written as plain CSS because the DSH client carries no Tailwind. Every rule is scoped under
 * `.mw-app` (`:where(.mw-app)` where it was not, so no rule gains weight): loaded in the DSH page too,
 * nothing of it reaches outside the team's thread.
 * Breakpoints are Tailwind's: sm 640, md 768, lg 1024.
 */
export const TEAM_CSS = `
.mw-app {
  --mw-charcoal: #0C0F17;
  --mw-offwhite: #F6F4F1;
  --mw-card: #FFFFFF;
  --mw-line: #E2E4E9;
  --mw-surface: #F0EFED;
  --mw-slate: #5A6475;
  --mw-mist: #B8BDC9;
  --mw-accent-text: #3445D1;
  --mw-success: #16724B;
  --mw-warning: #8A4B00;
  --mw-ease: cubic-bezier(0.16, 1, 0.3, 1);
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--mw-offwhite);
  color: var(--mw-charcoal);
  font-family: Inter, ui-sans-serif, system-ui, sans-serif;
  font-size: 15px;
  line-height: 1.5;
}
/* The team's thread set inside another page (the advanced page of the DSH): its tokens and rules,
   none of the frame's height, background or type, which stay the host page's. */
.mw-app.mw-embedded {
  flex: 1;
  height: auto;
  min-height: 0;
  background: none;
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  line-height: inherit;
}
.mw-app *, .mw-app *::before, .mw-app *::after { box-sizing: border-box; }
.mw-app button { font: inherit; color: inherit; }
.mw-app button:focus-visible, .mw-app select:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px rgba(52, 69, 209, 0.3);
}
:where(.mw-app) .mw-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
:where(.mw-app) .mw-slate { color: var(--mw-slate); flex-shrink: 0; }
:where(.mw-app) .mw-shrink { flex-shrink: 0; }
:where(.mw-app) .mw-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

:where(.mw-app) .mw-header { flex-shrink: 0; z-index: 30; background: var(--mw-card); border-bottom: 1px solid var(--mw-line); }
:where(.mw-app) .mw-header-row { display: flex; align-items: center; gap: 12px; height: 56px; padding: 0 16px; }
:where(.mw-app) .mw-logo { display: inline-flex; flex-shrink: 0; }
:where(.mw-app) .mw-logo img { display: block; height: 20px; width: auto; }
:where(.mw-app) .mw-org {
  display: flex; align-items: center; gap: 8px; min-width: 0;
  padding: 6px 12px; border: 1px solid var(--mw-line); border-radius: 12px;
  background: var(--mw-card); font-size: 14px; line-height: 20px;
}
:where(.mw-app) .mw-org-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
:where(.mw-app) .mw-env {
  padding: 2px 6px; border: 1px solid #F0DDBB; border-radius: 10px;
  background: #FDF3E2; color: var(--mw-warning); font-size: 12px; font-weight: 500; line-height: 16px;
}
:where(.mw-app) .mw-header-end { margin-left: auto; display: flex; align-items: center; gap: 8px; min-width: 0; }
:where(.mw-app) .mw-live { display: none; align-items: center; gap: 6px; font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-live[data-state="live"] svg { color: var(--mw-success); }
:where(.mw-app) .mw-live[data-state="paused"] svg { color: var(--mw-warning); }
:where(.mw-app) .mw-account { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 12px; font-size: 14px; }
:where(.mw-app) .mw-account-text { display: none; min-width: 0; flex-direction: column; align-items: flex-start; line-height: 1.25; }
:where(.mw-app) .mw-account-name, :where(.mw-app) .mw-account-email { max-width: 192px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.mw-app) .mw-account-email { font-size: 12px; color: var(--mw-slate); }

:where(.mw-app) .mw-body { display: flex; flex: 1; min-height: 0; }
:where(.mw-app) .mw-nav {
  display: none; flex-direction: column; gap: 4px; flex-shrink: 0;
  width: 224px; padding: 12px; overflow-y: auto;
  background: var(--mw-card); border-right: 1px solid var(--mw-line);
}
:where(.mw-app) .mw-page { display: flex; flex: 1; min-width: 0; min-height: 0; flex-direction: column; overflow: hidden; padding-bottom: 57px; }

.mw-app .mw-link {
  display: flex; align-items: center; gap: 12px; width: 100%;
  padding: 8px 12px; border: 0; border-radius: 12px; background: transparent;
  color: var(--mw-slate); font-size: 14px; line-height: 20px; text-align: left; cursor: pointer;
  transition: background-color 160ms var(--mw-ease), color 160ms var(--mw-ease);
}
.mw-app .mw-link:hover { background: var(--mw-surface); color: var(--mw-charcoal); }
.mw-app .mw-link[data-active="true"] { background: var(--mw-surface); color: var(--mw-charcoal); font-weight: 500; }
.mw-app .mw-link[data-disabled="true"] { color: var(--mw-mist); cursor: default; }
.mw-app .mw-link[data-disabled="true"]:hover { background: transparent; color: var(--mw-mist); }
:where(.mw-app) .mw-soon { margin-left: auto; font-size: 12px; color: var(--mw-mist); }
:where(.mw-app) .mw-badge {
  margin-left: auto; padding: 0 6px; border-radius: 10px;
  background: var(--mw-charcoal); color: #FFFFFF; font-size: 12px; font-weight: 500; line-height: 20px;
}
:where(.mw-app) .mw-sublist { margin: 0; padding: 0; list-style: none; }
.mw-app .mw-sublink {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 4px 12px 4px 40px; border: 0; border-radius: 12px; background: transparent;
  color: var(--mw-slate); font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
  transition: background-color 160ms var(--mw-ease), color 160ms var(--mw-ease);
}
.mw-app .mw-sublink:hover { background: var(--mw-surface); color: var(--mw-charcoal); }
.mw-app .mw-sublink[data-active="true"] { background: var(--mw-surface); color: var(--mw-charcoal); font-weight: 500; }
:where(.mw-app) .mw-rule { width: 100%; margin: 8px 0; border: 0; border-top: 1px solid var(--mw-line); }
:where(.mw-app) .mw-section {
  margin: 0; padding: 0 12px 4px; font-size: 12px; font-weight: 500;
  text-transform: uppercase; letter-spacing: 0.025em; color: var(--mw-slate);
}
:where(.mw-app) .mw-foot { margin-top: auto; padding-top: 8px; }

:where(.mw-app) .mw-bottom {
  position: absolute; left: 0; right: 0; bottom: 0; z-index: 30;
  display: flex; border-top: 1px solid var(--mw-line); background: var(--mw-card);
}
.mw-app .mw-compact {
  display: flex; flex: 1; min-width: 64px; flex-direction: column; align-items: center; gap: 4px;
  padding: 6px 8px; border: 0; background: transparent; color: var(--mw-slate);
  font-size: 12px; line-height: 16px; cursor: pointer;
}
.mw-app .mw-compact[data-active="true"] { color: var(--mw-charcoal); font-weight: 500; }
:where(.mw-app) .mw-sheet-backdrop { position: absolute; inset: 0; z-index: 40; background: rgba(12, 15, 23, 0.4); }
:where(.mw-app) .mw-sheet {
  position: absolute; top: 0; bottom: 0; left: 0; width: 288px; max-width: 85%;
  display: flex; flex-direction: column; overflow-y: auto; padding: 12px;
  background: var(--mw-card); border-right: 1px solid var(--mw-line);
}
:where(.mw-app) .mw-sheet-close {
  position: absolute; top: 12px; right: 12px; display: inline-flex; padding: 4px;
  border: 0; border-radius: 10px; background: transparent; cursor: pointer; opacity: 0.7;
}
:where(.mw-app) .mw-sheet-links { display: flex; min-height: 100%; flex-direction: column; gap: 4px; padding-top: 32px; }

/* The page inside the frame: its views side by side with the right card, none of them a rail. */
:where(.mw-app) .mndt-collab[data-team] { display: flex; flex-direction: row; flex: 1; height: 100%; min-height: 0; }
:where(.mw-app) .mndt-collab[data-team] > .mndt-main { flex: 1; }
:where(.mw-app) .mndt-collab[data-team] > .mndt-context { width: 320px; flex-shrink: 0; }

:where(.mw-app) .mw-screen {
  display: flex; flex: 1; min-width: 0; flex-direction: column; gap: 16px;
  padding: 24px 16px 40px; overflow-y: auto;
  color: var(--mw-charcoal, #0C0F17);
}
:where(.mw-app) .mw-title {
  margin: 0; font-family: "Space Grotesk", Inter, sans-serif; font-size: 28px; font-weight: 700;
  line-height: 1.25; letter-spacing: -0.01em;
}
:where(.mw-app) .mw-empty { margin: 0; padding: 24px 0; text-align: center; font-size: 14px; color: var(--mw-slate, #5A6475); }
:where(.mw-app) .mw-cards { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
:where(.mw-app) .mw-card {
  display: flex; flex-direction: column; gap: 8px; padding: 16px;
  border: 1px solid var(--mw-line, #E2E4E9); border-radius: 16px; background: var(--mw-card, #FFFFFF);
}
:where(.mw-app) .mw-card-title { margin: 0; font-family: "Space Grotesk", Inter, sans-serif; font-size: 16px; font-weight: 600; }
:where(.mw-app) .mw-card-text { margin: 0; font-size: 14px; white-space: pre-wrap; }
:where(.mw-app) .mw-card-meta { margin: 0; font-size: 12px; color: var(--mw-slate, #5A6475); }
:where(.mw-app) .mw-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.mw-app .mw-button {
  padding: 8px 16px; border: 1px solid var(--mw-line); border-radius: 12px;
  background: var(--mw-card); color: var(--mw-charcoal); font-size: 14px; font-weight: 500; cursor: pointer;
  transition: background-color 160ms var(--mw-ease);
}
.mw-app .mw-button:hover { background: var(--mw-surface); }

:where(.mw-app) .mw-denied {
  display: flex; height: 100%; flex-direction: column; align-items: center; justify-content: center; gap: 12px;
  padding: 16px; font-family: Inter, ui-sans-serif, system-ui, sans-serif; font-size: 15px; color: #0C0F17; text-align: center;
}
:where(.mw-app) .mw-denied a { color: #3445D1; }

/* A channel, as mndt-web draws it (ChannelScreens, ChannelFeed, ComposerFrame, ChannelContextPanel). */
:where(.mw-app) .mw-channel { display: flex; flex: 1; min-width: 0; min-height: 0; gap: 16px; padding: 24px 16px 0; }
:where(.mw-app) .mw-channel-main { display: flex; flex: 1; min-width: 0; min-height: 0; flex-direction: column; gap: 12px; }
:where(.mw-app) .mw-channel-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }
:where(.mw-app) .mw-subtitle { margin: 4px 0 0; font-size: 14px; color: var(--mw-slate); }
.mw-app .mw-channel .mndt-thread, .mw-app.mw-embedded .mndt-thread { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.mw-app .mw-channel .mndt-thread-feed, .mw-app.mw-embedded .mndt-thread-feed { flex: 1; min-height: 0; overflow-y: auto; padding: 0 0 12px; gap: 4px; }
:where(.mw-app) .mw-feed-empty { margin: 0; padding: 24px 0; text-align: center; font-size: 14px; color: var(--mw-slate); }

:where(.mw-app) .mw-composer { flex-shrink: 0; padding: 8px 16px; border-top: 1px solid var(--mw-line); background: var(--mw-card); }
:where(.mw-app) .mw-composer-inner { display: flex; flex-direction: column; gap: 8px; max-width: 768px; margin: 0 auto; }
:where(.mw-app) .mw-composer-mode { margin: 0; font-size: 12px; line-height: 16px; color: var(--mw-slate); }
:where(.mw-app) .mw-composer-mode b { font-weight: 500; color: var(--mw-charcoal); }
:where(.mw-app) .mw-composer-row { display: flex; align-items: flex-start; gap: 8px; }
:where(.mw-app) .mw-composer-input {
  flex: 1; min-width: 0; min-height: 40px; resize: vertical;
  padding: 8px 12px; border: 1px solid var(--mw-line); border-radius: 12px;
  background: var(--mw-card); color: var(--mw-charcoal); font: inherit; font-size: 14px; line-height: 20px;
}
:where(.mw-app) .mw-composer-input::placeholder { color: var(--mw-slate); }
:where(.mw-app) .mw-composer-input:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(52, 69, 209, 0.3); }
:where(.mw-app) .mw-composer-error { margin: 0; font-size: 12px; color: #B3261E; }
.mw-app .mw-primary {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  padding: 8px 16px; border: 0; border-radius: 12px; background: var(--mw-charcoal); color: #FFFFFF;
  font-size: 14px; font-weight: 500; line-height: 20px; cursor: pointer;
  transition: background-color 160ms var(--mw-ease);
}
.mw-app .mw-primary:hover { background: #121722; }
.mw-app .mw-primary:disabled { cursor: not-allowed; opacity: 0.5; }
.mw-app .mw-secondary {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  padding: 8px 16px; border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-card);
  color: var(--mw-charcoal); font-size: 14px; font-weight: 500; line-height: 20px; cursor: pointer;
}
.mw-app .mw-secondary:hover { background: var(--mw-surface); }
.mw-app .mw-secondary:disabled { cursor: not-allowed; opacity: 0.5; }

:where(.mw-app) .mw-aside {
  display: none; flex-shrink: 0; align-self: flex-start; width: 320px; max-height: calc(100% - 24px); overflow-y: auto;
  padding: 16px; border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card);
}
:where(.mw-app) .mw-aside[data-open] {
  /* As mndt-web opens it on a phone (fixed inset-0): over the whole screen, composer and bars included. */
  display: block; position: fixed; inset: 0; z-index: 50; width: auto; max-height: none; overflow-y: auto;
  /* flex-start would size a fixed box to its content: stretched, it covers the screen. */
  align-self: stretch; border: 0; border-radius: 0;
}
:where(.mw-app) .mw-aside-close { display: flex; justify-content: flex-end; margin-bottom: 12px; }
:where(.mw-app) .mw-ctx { display: flex; flex-direction: column; gap: 16px; font-size: 14px; line-height: 20px; }
:where(.mw-app) .mw-ctx p { margin: 0; }
:where(.mw-app) .mw-ctx-section { display: flex; flex-direction: column; gap: 8px; }
:where(.mw-app) .mw-ctx-title { margin: 0; font-size: 12px; font-weight: 500; line-height: 16px; text-transform: uppercase; letter-spacing: 0.025em; color: var(--mw-slate); }
:where(.mw-app) .mw-ctx-muted { color: var(--mw-slate); }
:where(.mw-app) .mw-ctx-small { font-size: 12px; line-height: 16px; }
:where(.mw-app) .mw-ctx-strong { font-weight: 500; }
:where(.mw-app) .mw-ctx-list, :where(.mw-app) .mw-ctx-members { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
:where(.mw-app) .mw-ctx-members { gap: 4px; }
:where(.mw-app) .mw-ctx-item { display: flex; flex-direction: column; gap: 4px; padding: 8px; border: 1px solid var(--mw-line); border-radius: 12px; }
:where(.mw-app) .mw-ctx-member { display: flex; align-items: center; gap: 8px; }
:where(.mw-app) .mw-ctx-icon { flex-shrink: 0; color: var(--mw-slate); }
.mw-app .mw-ctx-link { padding: 0; border: 0; background: none; color: inherit; font-size: inherit; text-decoration: underline; cursor: pointer; }
:where(.mw-app) .mw-ctx-add { display: flex; gap: 8px; }
:where(.mw-app) .mw-ctx-select { flex: 1; min-width: 0; padding: 6px 8px; border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-card); font: inherit; font-size: 13px; }
:where(.mw-app) .mw-ctx-error { font-size: 12px; color: #B3261E; }

@media (min-width: 768px) {
  :where(.mw-app) .mw-channel { padding: 24px 32px 0; }
  :where(.mw-app) .mw-composer { margin-bottom: 40px; }
}
@media (min-width: 1024px) {
  :where(.mw-app) .mw-aside { display: block; }
  :where(.mw-app) .mw-aside[data-open] { position: static; z-index: auto; align-self: flex-start; width: 320px; max-height: calc(100% - 24px); border: 1px solid var(--mw-line); border-radius: 16px; }
  :where(.mw-app) .mw-aside-close { display: none; }
  .mw-app .mw-context-open { display: none; }
}

/* The feed, as mndt-web draws it (ChannelFeed, MessageItem, TurnLine, ApprovalDecision). */
:where(.mw-app) .mw-feed-item { display: flex; flex-direction: column; gap: 4px; }
:where(.mw-app) .mw-day { display: flex; align-items: center; gap: 12px; margin: 12px 0; font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-day-line { flex: 1; height: 1px; background: var(--mw-line); }
:where(.mw-app) .mw-message {
  position: relative; display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; border-radius: 12px;
  transition: background-color 160ms var(--mw-ease);
}
:where(.mw-app) .mw-message:hover { background: var(--mw-surface); }
:where(.mw-app) .mw-message-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px; line-height: 20px; }
:where(.mw-app) .mw-message-name { font-weight: 500; }
:where(.mw-app) .mw-message-time { font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-message-actions { position: absolute; top: 6px; right: 8px; display: inline-flex; gap: 8px; opacity: 0; transition: opacity 160ms var(--mw-ease); }
:where(.mw-app) .mw-message:hover .mw-message-actions, :where(.mw-app) .mw-message-actions:focus-within { opacity: 1; }
/* A screen without hover (a phone): the gesture is never revealed by one, so it shows. */
@media (hover: none) { :where(.mw-app) .mw-message-actions { opacity: 1; } }
/* A list card at a reading width: its gestures (the « + » of Canaux, a task's buttons) stay near its text. */
:where(.mw-app) .mw-card.mw-capped { max-width: 768px; }
/* Tâches planifiées: one list; nothing drawn while it holds nothing. */
:where(.mw-app) .mw-scheduled-list:empty { display: none; }
.mw-app .mw-text-button {
  padding: 0; border: 0; background: none; color: var(--mw-slate); font-size: 12px; text-decoration: underline; cursor: pointer;
}
.mw-app .mw-text-button[data-tone="danger"] { color: #B3261E; }
:where(.mw-app) .mw-message-body { margin: 0; font-size: 14px; line-height: 20px; white-space: pre-wrap; overflow-wrap: anywhere; }
:where(.mw-app) .mw-agent-text { white-space: normal; display: flex; flex-direction: column; gap: 8px; }
:where(.mw-app) .mw-agent-text p { margin: 0; white-space: pre-wrap; }
:where(.mw-app) .mw-agent-text strong, :where(.mw-app) .mw-agent-text b { font-weight: 600; }
:where(.mw-app) .mw-agent-text ul, :where(.mw-app) .mw-agent-text ol { margin: 0; padding-left: 20px; }
:where(.mw-app) .mw-agent-text h3, :where(.mw-app) .mw-agent-text h4 { margin: 0; font-family: "Space Grotesk", Inter, sans-serif; font-size: 15px; }
:where(.mw-app) .mw-agent-text table {
  display: block; width: fit-content; max-width: 100%; overflow-x: auto; border-collapse: separate; border-spacing: 0;
  border: 1px solid var(--mw-line); border-radius: 12px; font-size: 13px;
}
:where(.mw-app) .mw-agent-text th, :where(.mw-app) .mw-agent-text td { padding: 6px 8px; border-bottom: 1px solid var(--mw-line); text-align: left; white-space: nowrap; }
:where(.mw-app) .mw-agent-text tr:last-child td { border-bottom: 0; }
:where(.mw-app) .mw-agent-text th { background: var(--mw-surface); font-weight: 500; }
:where(.mw-app) .mw-agent-text code { padding: 1px 4px; border-radius: 4px; background: var(--mw-surface); font-size: 12.5px; }
/* A fenced block: its lines as written, in a frame; long lines scroll inside it, never the page. */
:where(.mw-app) .mw-agent-text pre.md-code {
  margin: 0; max-width: 100%; overflow-x: auto; padding: 8px 12px;
  border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-surface);
}
:where(.mw-app) .mw-agent-text pre.md-code code {
  padding: 0; background: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px; line-height: 18px; white-space: pre;
}
:where(.mw-app) .mw-message-removed { margin: 0; font-size: 14px; font-style: italic; color: var(--mw-slate); }
:where(.mw-app) .mw-chip { padding: 2px 6px; border: 1px solid var(--mw-line); border-radius: 10px; font-size: 12px; line-height: 16px; }
:where(.mw-app) .mw-chip-strong { font-weight: 500; }

:where(.mw-app) .mw-turn { display: flex; flex-wrap: wrap; align-items: center; column-gap: 8px; margin: 0; font-size: 12px; line-height: 20px; color: var(--mw-slate); }
:where(.mw-app) .mw-turn-trace { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
:where(.mw-app) .mw-turn-live { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-dots { display: inline-flex; gap: 4px; }
:where(.mw-app) .mw-dots span { width: 6px; height: 6px; border-radius: 50%; background: var(--mw-accent-text); animation: mw-pulse 1.2s ease-in-out infinite; }
:where(.mw-app) .mw-dots span:nth-child(2) { animation-delay: 150ms; }
:where(.mw-app) .mw-dots span:nth-child(3) { animation-delay: 300ms; }
@keyframes mw-pulse { 0%, 100% { opacity: 0.3; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { :where(.mw-app) .mw-dots span { animation: none; } }
:where(.mw-app) .mw-turn-failed { display: flex; align-items: center; gap: 4px; margin: 0; font-size: 12px; color: var(--mw-warning); }
:where(.mw-app) .mw-waiting { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 12px; color: var(--mw-slate); }

:where(.mw-app) .mw-card-box {
  display: flex; flex-direction: column; gap: 12px; margin-top: 4px; padding: 12px;
  border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card);
}
:where(.mw-app) .mw-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
:where(.mw-app) .mw-card-box .mw-card-title { margin: 0; font-family: Inter, ui-sans-serif, system-ui, sans-serif; font-size: 14px; font-weight: 500; line-height: 20px; }
:where(.mw-app) .mw-card-box .mw-card-meta { margin: 0; font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-status {
  display: inline-flex; flex-shrink: 0; align-items: center; gap: 6px; padding: 2px 8px;
  border: 1px solid rgba(138, 75, 0, 0.4); border-radius: 10px; color: var(--mw-warning);
  font-size: 12px; font-weight: 500; line-height: 20px; white-space: nowrap;
}
:where(.mw-app) .mw-status[data-state="approved"] { border-color: rgba(22, 114, 75, 0.4); color: var(--mw-success); }
:where(.mw-app) .mw-status[data-state="rejected"] { border-color: rgba(179, 38, 30, 0.4); color: #B3261E; }
:where(.mw-app) .mw-decided { display: flex; flex-direction: column; gap: 4px; padding: 8px 12px; border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-surface); font-size: 14px; }
:where(.mw-app) .mw-decided p { margin: 0; }
:where(.mw-app) .mw-decided b { font-weight: 500; }
:where(.mw-app) .mw-card-folded { display: flex; flex-direction: column; gap: 6px; }
:where(.mw-app) .mw-card-line { display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 10px; border: 1px solid var(--mw-line); border-radius: 10px; background: var(--mw-surface); color: inherit; font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
:where(.mw-app) .mw-card-line span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.mw-app) .mw-card-folded[data-state="approved"] .mw-card-line svg { color: var(--mw-success); }
:where(.mw-app) .mw-card-folded[data-state="rejected"] .mw-card-line svg { color: var(--mw-slate); }
:where(.mw-app) .mw-decided-reason { color: var(--mw-slate); white-space: pre-wrap; }
:where(.mw-app) .mw-decide { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card); }
:where(.mw-app) .mw-decide-label { display: flex; flex-direction: column; gap: 4px; font-size: 14px; color: var(--mw-slate); }
:where(.mw-app) .mw-decide-input {
  min-height: 40px; resize: vertical; padding: 8px 12px; border: 1px solid var(--mw-line); border-radius: 12px;
  background: var(--mw-card); color: var(--mw-charcoal); font: inherit; font-size: 14px;
}
:where(.mw-app) .mw-decide-buttons { display: grid; gap: 8px; }
:where(.mw-app) .mw-decide-buttons > button { min-height: 44px; }
:where(.mw-app) .mw-decide-error { margin: 0; font-size: 12px; color: #B3261E; }
:where(.mw-app) .mw-cannot { margin: 0; padding: 16px; border: 1px solid var(--mw-line); border-radius: 16px; font-size: 14px; font-weight: 500; }
@media (min-width: 640px) { :where(.mw-app) .mw-decide-buttons { display: flex; flex-wrap: wrap; } }

/* À traiter and Mémoire, as mndt-web draws them (ApprovalQueueScreen, MemoryScreen, EmptyState). */
:where(.mw-app) .mw-empty-state {
  padding: 32px; border: 1px dashed var(--mw-line); border-radius: 16px; background: var(--mw-card); text-align: center;
}
:where(.mw-app) .mw-empty-state p { margin: 0; font-size: 14px; font-weight: 500; }
:where(.mw-app) .mw-alert { margin: 0; font-size: 14px; color: #B3261E; }
:where(.mw-app) .mw-counts { display: flex; gap: 12px; margin: 0; font-size: 14px; }
:where(.mw-app) .mw-queue { display: flex; flex-direction: column; gap: 12px; max-width: 768px; }
:where(.mw-app) .mw-queue-item { display: flex; flex-direction: column; gap: 4px; }
.mw-app .mw-queue-where { align-self: flex-start; padding: 0; border: 0; background: none; color: var(--mw-slate); font-size: 12px; text-decoration: underline; cursor: pointer; }
:where(.mw-app) .mw-queue-from { align-self: flex-start; font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-intro { margin: 0; font-size: 14px; color: var(--mw-slate); }
:where(.mw-app) .mw-memory-columns { display: grid; gap: 16px; }
:where(.mw-app) .mw-memory-column { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
:where(.mw-app) .mw-memory-title { display: flex; align-items: center; gap: 8px; margin: 0; font-family: "Space Grotesk", Inter, sans-serif; font-size: 16px; font-weight: 600; }
:where(.mw-app) .mw-memory-help { margin: 0; font-size: 13px; color: var(--mw-slate); }
:where(.mw-app) .mw-memory-none { margin: 0; font-size: 14px; color: var(--mw-slate); }
:where(.mw-app) .mw-memory-card { display: flex; flex-direction: column; gap: 6px; padding: 12px; border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card); font-size: 14px; }
:where(.mw-app) .mw-memory-card { position: relative; }
/* A note's « … », visible without hover (C on the recipe of 22/12: it was found by keyboard alone). */
/* A row of gestures (Partager, Effacer, Annuler…): apart, never read as one word. */
:where(.mw-app) .mw-ctx-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
/* Notes read at a reading width, as the cards of « À traiter » (Stéphane, 23/12: at 1 900 px a note ran
   the whole width and its « … » sat 1 000 px from its text). */
:where(.mw-app) .mw-memory-screen > * { max-width: 768px; }
:where(.mw-app) .mw-note-menu { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
/* Under the text: the usual gesture in clear, then the « … » of the rare ones, right next to it. */
:where(.mw-app) .mw-note-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.mw-app .mw-note-share { font-size: 13px; color: var(--mw-charcoal); }
:where(.mw-app) .mw-note-more {
  min-width: 32px; height: 28px; padding: 0 8px; border: 1px solid var(--mw-slate);
  border-radius: 6px; background: var(--mw-surface); color: var(--mw-charcoal); font-size: 16px; font-weight: 700; line-height: 1; cursor: pointer;
}
:where(.mw-app) .mw-note-more:hover, :where(.mw-app) .mw-note-more[aria-expanded="true"] { background: var(--mw-line); }
/* The note's panel (its gestures, « Partager avec un canal », the erase): one fixed width, the list never moves
   as the sentence grows; a long sentence wraps. */
:where(.mw-app) .mw-note-panel { width: 360px; max-width: 100%; display: flex; flex-direction: column; gap: 8px; }
:where(.mw-app) .mw-note-panel.mw-decide-buttons { flex-direction: row; flex-wrap: wrap; justify-content: flex-end; }
:where(.mw-app) .mw-note-panel .mw-ctx-small { overflow-wrap: anywhere; white-space: normal; }
:where(.mw-app) .mw-note-panel .mw-input { width: 100%; }
:where(.mw-app) .mw-memory-text { margin: 0; font-weight: 500; white-space: pre-wrap; }
:where(.mw-app) .mw-memory-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; font-size: 12px; color: var(--mw-slate); }
@media (min-width: 1024px) { :where(.mw-app) .mw-memory-columns { grid-template-columns: repeat(3, minmax(0, 1fr)); } }

/* Agents and Réglages, as mndt-web draws them (AgentScreens, SettingsScreen): tiles in two columns. */
:where(.mw-app) .mw-tiles { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
:where(.mw-app) .mw-tile {
  display: flex; flex-direction: column; gap: 4px; height: 100%; padding: 16px;
  border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card);
  color: var(--mw-charcoal); text-align: left; text-decoration: none;
}
.mw-app .mw-tile-link { width: 100%; font: inherit; cursor: pointer; transition: background-color 160ms var(--mw-ease); }
.mw-app .mw-tile-link:hover { background: var(--mw-surface); }
:where(.mw-app) .mw-tile-title { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 14px; font-weight: 500; line-height: 20px; }
:where(.mw-app) .mw-tile-text { margin: 0; font-size: 14px; line-height: 20px; color: var(--mw-slate); }
@media (min-width: 640px) { :where(.mw-app) .mw-tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

/* DOCUMENTS in the context card, as mndt-web draws it (ChannelDocuments). */
:where(.mw-app) .mw-docs { display: flex; flex-direction: column; gap: 8px; }
:where(.mw-app) .mw-docs-list { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 0; list-style: none; }
:where(.mw-app) .mw-doc { display: flex; flex-direction: column; gap: 4px; }
:where(.mw-app) .mw-doc-row { display: flex; align-items: flex-start; gap: 8px; }
:where(.mw-app) .mw-doc-row .mw-ctx-icon { margin-top: 2px; }
:where(.mw-app) .mw-doc-main { display: flex; flex: 1; min-width: 0; flex-direction: column; }
:where(.mw-app) .mw-doc-name {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--mw-charcoal); font-weight: 500; text-decoration: none;
}
:where(.mw-app) .mw-doc-name:hover { text-decoration: underline; }
:where(.mw-app) .mw-doc-facts { font-size: 12px; line-height: 16px; color: var(--mw-slate); }
.mw-app .mw-doc-retire { padding: 4px 10px; font-size: 12px; }
:where(.mw-app) .mw-doc-retiring { display: flex; flex-direction: column; gap: 4px; padding-left: 24px; }
:where(.mw-app) .mw-doc-label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
:where(.mw-app) .mw-doc-input { width: 100%; padding: 8px 12px; border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-card); font: inherit; font-size: 14px; }
:where(.mw-app) .mw-doc-buttons { display: flex; gap: 8px; }
:where(.mw-app) .mw-deposit { display: flex; flex-direction: column; gap: 8px; padding: 8px; border: 1px dashed var(--mw-line); border-radius: 12px; }
:where(.mw-app) .mw-deposit-title { font-size: 13px; font-weight: 500; }
:where(.mw-app) .mw-deposit-file { display: block; width: 100%; font-size: 12px; }
.mw-app .mw-deposit-send { align-self: flex-start; }

/* Pills: one click to put an agent or a connector in a channel, or to take it out. */
:where(.mw-app) .mw-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.mw-app .mw-pill {
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px;
  border: 1px solid var(--mw-line); border-radius: 999px; background: var(--mw-card);
  color: var(--mw-charcoal); font-size: 13px; line-height: 18px; cursor: pointer;
  transition: background-color 160ms var(--mw-ease), color 160ms var(--mw-ease);
}
.mw-app .mw-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mw-app .mw-chips .mw-chip { display: inline-flex; align-items: center; gap: 4px; }
.mw-app .mw-rail-section { display: flex; align-items: center; justify-content: space-between; padding: 4px 12px; font-size: 12px; color: var(--mw-slate); }
.mw-app .mw-pill:hover:not([aria-disabled="true"]) { background: var(--mw-surface); }
.mw-app .mw-pill[aria-pressed="true"] { border-color: var(--mw-charcoal); background: var(--mw-charcoal); color: #FFFFFF; }
.mw-app .mw-pill[aria-disabled="true"] { cursor: default; opacity: 0.55; }
.mw-app .mw-pill[aria-disabled="true"]:hover { background: var(--mw-card); }
.mw-app .mw-pill[aria-pressed="true"][aria-disabled="true"] { opacity: 0.8; background: var(--mw-charcoal); }
@media (max-width: 767px) { .mw-app .mw-pill { min-height: 36px; padding: 6px 12px; } }
:where(.mw-app) .mw-pill-note { font-size: 11px; opacity: 0.8; }

:where(.mw-app) .mw-turn-coord { display: flex; flex-direction: column; gap: 4px; }
/* A turn's trace (23/12): one folded line under the answer; its steps in order, each unfolded on its own. */
:where(.mw-app) .mw-trace { margin: 4px 0 0; font-size: 12px; color: var(--mw-slate); }
:where(.mw-app) .mw-trace-toggle {
  display: inline-flex; align-items: baseline; gap: 6px; padding: 2px 0; border: 0; background: none;
  font: inherit; color: inherit; text-align: left; cursor: pointer;
}
:where(.mw-app) .mw-trace-toggle:focus-visible { outline: 2px solid var(--mw-accent-text); outline-offset: 2px; border-radius: 4px; }
:where(.mw-app) .mw-trace-panel { margin: 4px 0 0; padding: 8px 12px; border-left: 2px solid var(--mw-line); }
:where(.mw-app) .mw-trace-steps { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
/* A step's depth under its call and sub-agents: set on the step (16 px a level). */
:where(.mw-app) .mw-trace-step[data-masked="true"] { color: var(--mw-slate); font-style: italic; }
:where(.mw-app) .mw-trace-body { display: flex; flex-direction: column; gap: 6px; margin: 4px 0 6px; }
/* A long text stays folded in its own box: it scrolls inside, the thread does not grow with it. */
:where(.mw-app) .mw-trace-text {
  margin: 0; max-height: 240px; overflow: auto; padding: 8px; border-radius: 6px; background: var(--mw-surface);
  white-space: pre-wrap; overflow-wrap: anywhere; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 18px;
}
:where(.mw-app) .mw-trace-text:focus-visible { outline: 2px solid var(--mw-accent-text); outline-offset: 2px; }
:where(.mw-app) .mw-trace-now { margin: 6px 0 0; }
/* Older messages, above the thread (23/12). */
:where(.mw-app) .mw-older { display: flex; justify-content: center; margin: 8px 0 12px; }
:where(.mw-app) .mw-turn-coord-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
:where(.mw-app) .mw-turn-unchecked {
  margin: 0; padding: 6px 10px; border: 1px solid rgba(138, 75, 0, 0.45); border-radius: 10px;
  background: #FDF3E2; color: var(--mw-warning, #8A4B00); font-size: 13px; font-weight: 500;
}
:where(.mw-app) .mw-turn-steps summary { cursor: pointer; color: var(--mw-slate); font-size: 12.5px; }
:where(.mw-app) .mw-turn-steps ol { margin: 4px 0 0; padding-left: 18px; font-size: 13px; }
:where(.mw-app) .mw-turn-part {
  margin: 4px 0 6px; padding: 8px 10px; border-left: 2px solid var(--mw-line); background: var(--mw-surface);
  border-radius: 0 8px 8px 0; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 13.5px;
}
:where(.mw-app) .mw-turn-notes { margin: 2px 0 4px; padding-left: 16px; color: var(--mw-slate); white-space: pre-wrap; overflow-wrap: anywhere; }
/* The agent sheet (lot 1a): short, buttons rather than lists. */
:where(.mw-app) .mw-screen-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
:where(.mw-app) .mw-agent-form {
  display: flex; flex-direction: column; gap: 12px; max-width: 640px; padding: 16px;
  border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card);
}
:where(.mw-app) .mw-field { display: flex; flex: 1; flex-direction: column; gap: 4px; min-width: 0; font-size: 13px; color: var(--mw-slate); }
:where(.mw-app) .mw-field-row { display: flex; flex-wrap: wrap; gap: 12px; }
:where(.mw-app) .mw-counter { align-self: flex-end; font-size: 11px; color: var(--mw-slate); }
:where(.mw-app) .mw-field-narrow { flex: 0 0 140px; }
:where(.mw-app) .mw-input {
  width: 100%; padding: 8px 12px; border: 1px solid var(--mw-line); border-radius: 12px;
  background: var(--mw-card); color: var(--mw-charcoal); font: inherit; font-size: 14px;
}
:where(.mw-app) .mw-input[readonly] { background: var(--mw-surface); color: var(--mw-slate); }
:where(.mw-app) .mw-input:focus-visible { outline: none; box-shadow: 0 0 0 3px rgba(52, 69, 209, 0.3); }
:where(.mw-app) .mw-model-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.mw-app .mw-model {
  display: flex; min-width: 120px; flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 12px;
  border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-card); color: var(--mw-charcoal);
  text-align: left; cursor: pointer;
}
.mw-app .mw-model[aria-pressed="true"] { border-color: var(--mw-charcoal); box-shadow: inset 0 0 0 1px var(--mw-charcoal); }
:where(.mw-app) .mw-model-label { font-size: 14px; font-weight: 500; }
:where(.mw-app) .mw-model-tech { font-size: 11px; color: var(--mw-slate); }
@media (max-width: 767px) { .mw-app .mw-model { min-height: 44px; } }

:where(.mw-app) .mw-sheet-view { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px; margin: 0; font-size: 14px; }
:where(.mw-app) .mw-sheet-view dt { color: var(--mw-slate); font-size: 13px; }
:where(.mw-app) .mw-sheet-view dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
:where(.mw-app) .mw-sheet-purpose { white-space: pre-wrap; }
/* On a phone the proposed sheet reads label above value, not in two cramped columns. */
@media (max-width: 639px) {
  :where(.mw-app) .mw-sheet-view { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  :where(.mw-app) .mw-sheet-view dd { margin-bottom: 8px; }
}
.mw-app .mw-pill-static { cursor: default; }

:where(.mw-app) .mw-welcome { display: flex; flex-direction: column; gap: 10px; max-width: 560px; margin: 24px auto; padding: 20px; border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card); }
:where(.mw-app) .mw-welcome-title { margin: 0; font-family: var(--mw-display, inherit); font-size: 18px; font-weight: 600; }
:where(.mw-app) .mw-welcome-text { margin: 0; color: var(--mw-slate); font-size: 14px; line-height: 20px; }
:where(.mw-app) .mw-arrival { display: flex; flex-direction: column; gap: 12px; max-width: 640px; }

:where(.mw-app) .mw-agent-sheet { display: flex; flex-direction: column; gap: 14px; max-width: 760px; padding: 16px; border: 1px solid var(--mw-line); border-radius: 16px; background: var(--mw-card); }
:where(.mw-app) .mw-agent-sheet-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }
:where(.mw-app) .mw-agent-sheet-title { margin: 0; font-size: 18px; font-weight: 600; }
:where(.mw-app) .mw-agent-sheet-actions { display: flex; gap: 8px; }
:where(.mw-app) .mw-agent-retired { margin: 4px 0 0; color: var(--mw-warning, #8A4B00); font-size: 13px; }
:where(.mw-app) .mw-quoted { border: 1px solid var(--mw-line); border-left: 3px solid var(--mw-slate); border-radius: 0 12px 12px 0; background: var(--mw-surface); }
:where(.mw-app) .mw-quoted-head { margin: 0; padding: 6px 12px; border-bottom: 1px solid var(--mw-line); color: var(--mw-slate); font-size: 12px; font-weight: 500; }
:where(.mw-app) .mw-quoted .mw-agent-text { padding: 8px 12px; }
:where(.mw-app) .mw-agent-text .md-heading { margin: 8px 0 2px; }
:where(.mw-app) .mw-help { display: flex; flex-direction: column; gap: 6px; margin: 2px 0 6px; }
:where(.mw-app) .mw-help-line { margin: 0; color: var(--mw-slate); font-size: 13px; }
:where(.mw-app) .mw-help[data-state="running"] .mw-help-line b { color: var(--mw-charcoal); }
:where(.mw-app) .mw-help-question { display: flex; flex-direction: column; gap: 6px; }
:where(.mw-app) .mw-help-question-text { margin: 0; font-weight: 600; }
:where(.mw-app) .mw-help-answer { display: flex; flex-direction: column; gap: 6px; }
:where(.mw-app) .mw-help-advices { margin: 6px 0 0; padding-left: 18px; font-size: 13px; }
:where(.mw-app) .mw-help-reading p { margin: 4px 0; font-size: 13px; }
.mw-app .mw-help-chip { margin-left: 6px; }
:where(.mw-app) .mw-screen-part { display: flex; flex-direction: column; gap: 8px; max-width: 760px; margin-bottom: 16px; }
:where(.mw-app) .mw-skills { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }
:where(.mw-app) .mw-skill { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid var(--mw-line); border-radius: 12px; background: var(--mw-card); }
:where(.mw-app) .mw-skill p { margin: 0; }
:where(.mw-app) .mw-context { display: flex; flex-direction: column; gap: 8px; }
:where(.mw-app) .mw-context-edit { display: flex; flex-direction: column; gap: 6px; }
.mw-app .mw-quoted-more { margin: 0 12px 8px; }
:where(.mw-app) .mw-agent-sheet-instructions { display: flex; flex-direction: column; gap: 6px; }

@media (min-width: 640px) { :where(.mw-app) .mw-account-text { display: flex; } }
@media (min-width: 768px) { :where(.mw-app) .mw-screen { padding: 24px 32px 40px; } }
@media (min-width: 768px) {
  :where(.mw-app) .mw-nav { display: flex; }
  :where(.mw-app) .mw-bottom { display: none; }
  :where(.mw-app) .mw-page { padding-bottom: 0; }
}
@media (min-width: 1024px) { :where(.mw-app) .mw-live { display: flex; } }
.mw-app .mw-conn-scroll { overflow-x: auto; padding: 0; }
.mw-app .mw-conn-grid { width: 100%; border-collapse: collapse; font-size: 13px; }
.mw-app .mw-conn-grid th, .mw-app .mw-conn-grid td { padding: 8px 12px; border-bottom: 1px solid var(--mw-line); text-align: center; white-space: nowrap; }
.mw-app .mw-conn-grid thead th { color: var(--mw-slate); font-weight: 500; }
.mw-app .mw-conn-grid th[scope='row'], .mw-app .mw-conn-grid thead th:first-child { text-align: left; font-weight: 500; }
.mw-app .mw-conn-grid td[data-connected='false'] { color: var(--mw-slate); }
.mw-app .mw-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
`
