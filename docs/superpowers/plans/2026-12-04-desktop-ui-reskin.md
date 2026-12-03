# Desktop UI Reskin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the embedded-device simulation with a modern desktop shell while keeping every existing interaction and data path unchanged.

**Architecture:** Rewrite the CSS token/layout layer, restructure only the outer App shell, add a read-only day ribbon and a help panel, then restyle tiles, navigation, modals, menus, Today and Reports. No core or Tauri changes.

**Tech Stack:** React + TypeScript + Vite, plain CSS, existing ui-smoke SSR harness.

---

### Task 1: Add DayRibbon and HelpPanel

**Files:**
- Create: `src/ui/DayRibbon.tsx`
- Create: `src/ui/HelpPanel.tsx`
- Modify: `scripts/ui-smoke.mjs`

- [ ] Create `DayRibbon` with props `{ segments, now, dayStart, dayMs, accentOf }`; clamp each segment to the day, render absolute-positioned ticks and a now marker.
- [ ] Create `HelpPanel` with a backdrop, modal, grouped shortcut rows, and `onClose`.
- [ ] Add both components to the ui-smoke SSR cases.
- [ ] Run `npm run test:ui` and confirm all cases render.

### Task 2: Refactor App shell

**Files:**
- Modify: `src/ui/App.tsx`

- [ ] Add `helpOpen` state.
- [ ] Replace `.device/.screen` wrapper with a full-window `.app-shell`.
- [ ] Add `.app-bar` with brand, status dot/text, live timer, today total, clock, help and settings buttons.
- [ ] Add `.command-bar` with quick add, import, template select, add-slot and mini-bar actions.
- [ ] Render `DayRibbon` under the command bar using today's segments.
- [ ] Keep `.statusbar`, `.body`, `.tabs` and all overlays in the same logical positions.
- [ ] Remove `.chassis` and `.cheatsheet` markup.
- [ ] Render `HelpPanel` when `helpOpen` is true.
- [ ] Run `npm run typecheck`.

### Task 3: Rewrite theme tokens and shell CSS

**Files:**
- Modify: `src/ui/styles.css`

- [ ] Replace the four theme blocks with the token values from the spec (graphite, midnight, paper, mist).
- [ ] Add typography, radius, shadow and motion tokens.
- [ ] Remove `.device`, `.screen`, `.chassis`, `.cheatsheet`, scanline and bezel rules.
- [ ] Implement `.app-shell`, `.app-bar`, `.command-bar`, `.ribbon`, `.body`, `.tabs` layouts.
- [ ] Add responsive rules for 1100px / 900px / 820px.
- [ ] Run `npm run build`.

### Task 4: Restyle tiles, status bar and navigation

**Files:**
- Modify: `src/ui/styles.css`
- Modify: `src/ui/Tile.tsx` only if class/structure changes are needed.

- [ ] Restyle `.tile-wrap`, `.tile`, `.tile-head`, `.tile-no`, `.tile-badge`, `.wheel-track`, neighbors and foot.
- [ ] Keep swipe backgrounds, drag classes and FLIP hooks intact.
- [ ] Restyle `.statusbar`, `.chip`, `.trail`, undo pill and toast.
- [ ] Convert `.tabs` into a centered floating segmented control.
- [ ] Run `npm run test:ui`.

### Task 5: Restyle modals, menus and settings

**Files:**
- Modify: `src/ui/styles.css`
- Modify: `src/ui/Modals.tsx` only if markup wrappers are needed.

- [ ] Restyle `.backdrop`, `.modal`, `.modal-head`, `.modal-body`, `.field`, `.input`, `.textarea`, `.chk`, `.seg`.
- [ ] Restyle `.ctx`, `.ctx-head`, `.ctx-item`, `.ctx-sep`.
- [ ] Restyle `.tpl-list`, `.tpl-row`, swatches and modal footer buttons.
- [ ] Keep all existing form state and handlers unchanged.
- [ ] Run `npm run typecheck`.

### Task 6: Restyle Today, Reports, AdjustPill and MiniBar

**Files:**
- Modify: `src/ui/styles.css`
- Modify: `src/ui/TodayView.tsx`, `src/ui/Reports.tsx`, `src/ui/AdjustPill.tsx`, `src/ui/MiniBar.tsx` only if wrappers are needed.

- [ ] Apply card surfaces, 20px section titles and sticky table headers.
- [ ] Use tabular numbers for all time and stat values.
- [ ] Sync the floating pill and mini bar with the new surfaces and status colors.
- [ ] Run `npm run test:ui`.

### Task 7: Verify and polish

**Files:**
- Modify: any UI file needed for the fixes.

- [ ] Run `npm run typecheck`.
- [ ] Run `npm run build`.
- [ ] Run `npm run test:ui`.
- [ ] Run `npm run test:core`.
- [ ] Check the 820×560 layout for horizontal overflow.
- [ ] Check all four themes for contrast and consistent surfaces.
- [ ] Commit the reskin.
