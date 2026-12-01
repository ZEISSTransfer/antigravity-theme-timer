/**
 * antigravity-theme-timer — Core Renderer Runtime (MIT)
 * Embeds a native-styled Scheduled Theme panel in Antigravity 2.0 Settings > Appearance
 * and switches Antigravity's theme automatically without modifying Windows system theme.
 */
(() => {
  'use strict';

  const GLOBAL_GUARD = '__antigravityThemeTimerLoaded';
  if (window[GLOBAL_GUARD]) return;
  window[GLOBAL_GUARD] = true;

  const STORAGE_KEY = 'antigravity.themeTimer.v1';
  const PANEL_ATTR = 'data-agy-theme-timer';
  const PANEL_ID = 'agy-tt';
  const STYLE_ID = 'agy-theme-timer-styles';
  const KEEP_PRESET = '__keep__';
  const DRIFT_CHECK_MS = 15 * 60 * 1000;
  const PROBE_THROTTLE_MS = 180;
  const APPEARANCE_DESC = "Configure the agent's visual theme and display preferences.";

  const DEFAULT_CONFIG = {
    enabled: true,
    dayStart: '08:00',
    nightStart: '23:00',
    dayPreset: KEEP_PRESET,
    nightPreset: KEEP_PRESET,
    manualOverrideProtection: true,
    pausedUntil: null,
    pausedLabel: '',
    pausedReason: '',
    customPresets: { light: {}, dark: {} },
  };

  // Ordered keys matching Antigravity customThemeSeedsProvider
  const SEED_KEYS = [
    'background',
    'foregroundOverride',
    'primary',
    'primaryForegroundOverride',
    'codeForegroundOverride',
  ];

  // Built-in presets: null => native empty seeds, array => ordered SEED_KEYS
  const BUILTIN_PRESETS = {
    light: {
      'Default Light': null,
      'Legacy Light': ['#F9F9F9', '#101010', '#007acc'],
      Catppuccin: ['#EAECF0', '#4C4F69', '#8839EF'],
      Everforest: ['#f8f0dc', '#5c6a72', '#4e7525', '#f8f0dc', '#2d7a58'],
      'Gruvbox Material': ['#f9f5d7', '#4f3829', '#c35e0a'],
      'One Light': ['#F5F5F5', '#383A42', '#4078F2'],
      'Solarized Light': ['#FAF4E5', '#435155', '#CB4B16'],
    },
    dark: {
      'Default Dark': null,
      'Legacy Dark': ['#101010', '#cccccc', '#007acc'],
      Catppuccin: ['#24273A', '#CAD3F5', '#C6A0F6'],
      Dracula: ['#282A36', '#F8F8F2', '#BD93F9'],
      Everforest: ['#2d353b', '#d3c6aa', '#a7c080', '#232a2e', '#a7c080'],
      'Gruvbox Material': ['#141617', '#d4be98', '#e78a4e', '#141617', '#a9b665'],
      Monokai: ['#272822', '#F8F8F2', '#F92672'],
      Nord: ['#2E3440', '#D8DEE9', '#88C0D0', '#2E3440'],
      'One Dark Pro': ['#282C34', '#ABB2BF', '#61AFEF'],
      'Tokyo Night': ['#1A1B26', '#A9B1D6', '#7AA2F7'],
      'Solarized Dark': ['#002B36', '#93A1A1', '#268BD2'],
      Vesper: ['#101010', '#FFFFFF', '#FFC799'],
    },
  };

  // Runtime state
  let config = cloneDefaultConfig();
  let lastSerialized = '';
  let storageReady = false;
  let providers = null;
  let providerSubs = [];

  let pendingApply = null; // { mode, seeds, slotMode, expiresAt }
  let startupDone = false;
  let startupHydrating = false;
  let hydrationTimer = null;
  let stopInputListeners = null;
  let hydrationRetries = 0;

  let boundaryTimer = null;
  let lastTickMs = Date.now();

  let mountedContainer = null;
  let mountedAnchor = null;
  let mountedPanel = null;
  let paintQueued = false;
  let probeTimer = null;
  let probeRafQueued = false;
  let containerSyncQueued = false;
  const discoveredPresets = { light: new Set(), dark: new Set() };

  const hasOwn = Object.prototype.hasOwnProperty;

  function cloneDefaultConfig() {
    return { ...DEFAULT_CONFIG, customPresets: { light: {}, dark: {} } };
  }

  function log(...args) {
    try { console.info('[antigravity-theme-timer]', ...args); } catch (_) {}
  }

  function nextFrame(fn) {
    return typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(fn)
      : setTimeout(fn, 16);
  }

  // Time & schedule utilities (normal, cross-midnight, and equal-time)
  const isValidTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(s);
  const toMinutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

  function nextLocalTimestampMs(base, dayOffset, mins) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    let ts = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, h, m, 0, 0).getTime();
    const baseMs = base.getTime();
    if (ts <= baseMs) {
      // Handle DST fall-back repeated local clock times (including 30m/60m offsets)
      for (const shift of [1800000, 3600000]) {
        const probe = new Date(ts + shift);
        if (probe.getHours() === h && probe.getMinutes() === m && probe.getTime() > baseMs) {
          return probe.getTime();
        }
      }
      ts = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset + 1, h, m, 0, 0).getTime();
    }
    return ts;
  }

  function evaluateSchedule(now = new Date()) {
    const dayStr = isValidTime(config.dayStart) ? config.dayStart : DEFAULT_CONFIG.dayStart;
    const nightStr = isValidTime(config.nightStart) ? config.nightStart : DEFAULT_CONFIG.nightStart;
    const d = toMinutes(dayStr);
    const n = toMinutes(nightStr);
    const nowMin = now.getHours() * 60 + now.getMinutes();

    if (d === n) {
      return {
        slot: 'day',
        mode: 'light',
        nextSlot: 'day',
        nextTimeStr: dayStr,
        nextTimestampMs: nextLocalTimestampMs(now, nowMin < d ? 0 : 1, d),
        sameTimeWarning: true,
      };
    }

    const isDay = d < n ? nowMin >= d && nowMin < n : nowMin >= d || nowMin < n;
    const nextSlot = isDay ? 'night' : 'day';
    const nextTimeStr = isDay ? nightStr : dayStr;
    const dayOffset = isDay ? (d > n && nowMin >= d ? 1 : 0) : (d < n && nowMin >= n ? 1 : 0);

    return {
      slot: isDay ? 'day' : 'night',
      mode: isDay ? 'light' : 'dark',
      nextSlot,
      nextTimeStr,
      nextTimestampMs: nextLocalTimestampMs(now, dayOffset, isDay ? n : d),
      sameTimeWarning: false,
    };
  }

  // Persistent storage (nativeStorage primary + localStorage mirror)
  function sanitizeConfig(raw) {
    const m = cloneDefaultConfig();
    if (!raw || typeof raw !== 'object') return m;
    if (typeof raw.enabled === 'boolean') m.enabled = raw.enabled;
    if (isValidTime(raw.dayStart)) m.dayStart = raw.dayStart;
    if (isValidTime(raw.nightStart)) m.nightStart = raw.nightStart;
    if (typeof raw.dayPreset === 'string' && raw.dayPreset.trim()) m.dayPreset = raw.dayPreset.trim();
    if (typeof raw.nightPreset === 'string' && raw.nightPreset.trim()) m.nightPreset = raw.nightPreset.trim();
    if (typeof raw.manualOverrideProtection === 'boolean') m.manualOverrideProtection = raw.manualOverrideProtection;
    if (typeof raw.pausedUntil === 'number' && Number.isFinite(raw.pausedUntil)) m.pausedUntil = raw.pausedUntil;
    if (typeof raw.pausedLabel === 'string') m.pausedLabel = raw.pausedLabel;
    if (typeof raw.pausedReason === 'string') m.pausedReason = raw.pausedReason;
    if (raw.customPresets && typeof raw.customPresets === 'object') {
      for (const mode of ['light', 'dark']) {
        if (raw.customPresets[mode] && typeof raw.customPresets[mode] === 'object') {
          m.customPresets[mode] = { ...raw.customPresets[mode] };
        }
      }
    }
    return m;
  }

  function safeParseJson(str) {
    if (typeof str !== 'string' || !str.trim()) return null;
    try { return JSON.parse(str); } catch (_) { return null; }
  }

  async function loadConfig() {
    let loaded = null;
    try {
      if (typeof window.nativeStorage?.getItems === 'function') {
        const items = await window.nativeStorage.getItems();
        if (items && typeof items[STORAGE_KEY] === 'string') loaded = safeParseJson(items[STORAGE_KEY]);
      }
    } catch (_) {}

    if (!loaded) {
      try { loaded = safeParseJson(window.localStorage.getItem(STORAGE_KEY)); } catch (_) {}
    }

    config = sanitizeConfig(loaded);
    lastSerialized = JSON.stringify(config);
    storageReady = true;
    try { window.localStorage.setItem(STORAGE_KEY, lastSerialized); } catch (_) {}

    try {
      if (typeof window.nativeStorage?.onChanged === 'function') {
        window.nativeStorage.onChanged((changes) => {
          if (!changes || !(STORAGE_KEY in changes)) return;
          const rawVal = changes[STORAGE_KEY];
          if (rawVal === lastSerialized) return;
          const next = rawVal === null ? cloneDefaultConfig() : sanitizeConfig(safeParseJson(rawVal));
          const serialized = JSON.stringify(next);
          if (serialized === lastSerialized) return;
          config = next;
          lastSerialized = serialized;
          try { window.localStorage.setItem(STORAGE_KEY, serialized); } catch (_) {}
          reconcile('sync');
        });
      }
    } catch (_) {}
  }

  function saveConfig() {
    if (!storageReady) return;
    const serialized = JSON.stringify(config);
    if (serialized === lastSerialized) return;
    lastSerialized = serialized;
    try { window.localStorage.setItem(STORAGE_KEY, serialized); } catch (_) {}
    try {
      if (typeof window.nativeStorage?.updateItems === 'function') {
        void Promise.resolve(window.nativeStorage.updateItems({ [STORAGE_KEY]: serialized })).catch(() => {});
      }
    } catch (_) {}
  }

  // React Fiber discovery for native Antigravity theme providers
  function getRootFiber() {
    const rootEl = document.getElementById('root') || document.body?.firstElementChild;
    if (!rootEl) return null;
    for (const key of Object.keys(rootEl)) {
      if (key.startsWith('__reactContainer$')) {
        const c = rootEl[key];
        return c?.stateNode?.current || c?.current || c;
      }
      if (key.startsWith('__reactFiber$')) return rootEl[key];
    }
    return null;
  }

  function findThemeProviders() {
    const start = getRootFiber();
    if (!start) return null;

    const queue = [start];
    const visited = new Set();
    let head = 0;
    let scanned = 0;

    while (head < queue.length && scanned < 6000) {
      const node = queue[head++];
      if (!node || visited.has(node)) continue;
      visited.add(node);
      scanned++;

      const val = node.memoizedProps?.value;
      if (
        val &&
        typeof val === 'object' &&
        typeof val.themeModeProvider?.getState === 'function' &&
        typeof val.themeModeProvider?.pushUpdate === 'function' &&
        typeof val.customThemeSeedsProvider?.getState === 'function' &&
        typeof val.customThemeSeedsProvider?.pushUpdate === 'function'
      ) {
        return {
          themeModeProvider: val.themeModeProvider,
          customThemeSeedsProvider: val.customThemeSeedsProvider,
        };
      }
      if (node.child) queue.push(node.child);
      if (node.sibling) queue.push(node.sibling);
    }
    return null;
  }

  function disposeProviderSubs() {
    for (const sub of providerSubs) {
      try { sub?.dispose?.(); } catch (_) {}
    }
    providerSubs = [];
  }

  function resetProviders() {
    disposeProviderSubs();
    providers = null;
  }

  function ensureProviders() {
    if (providers) {
      try {
        providers.themeModeProvider.getState();
        return providers;
      } catch (_) {
        resetProviders();
      }
    }
    const found = findThemeProviders();
    if (found) {
      providers = found;
      subscribeToProviders();
      log('Connected to native Antigravity theme providers.');
    }
    return providers;
  }

  // Theme state inspection, compact preset decoding, and application
  function estimateLuminance(str) {
    const hex = str.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    let r, g, b;
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      r = parseInt(h.slice(0, 2), 16) / 255;
      g = parseInt(h.slice(2, 4), 16) / 255;
      b = parseInt(h.slice(4, 6), 16) / 255;
    } else {
      const rgb = str.match(/rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i);
      if (!rgb) return null;
      r = Number(rgb[1]) / 255;
      g = Number(rgb[2]) / 255;
      b = Number(rgb[3]) / 255;
    }
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function getRawThemeMode() {
    if (!providers) return null;
    try { return providers.themeModeProvider.getState(); } catch (_) {
      resetProviders();
      return null;
    }
  }

  function getLiveSeeds(mode) {
    if (!providers) return undefined;
    try { return providers.customThemeSeedsProvider.getState()?.[mode]; } catch (_) {
      return undefined;
    }
  }

  function getEffectiveMode() {
    const raw = getRawThemeMode();
    if (raw === 2) return 'light';
    if (raw === 3) return 'dark';
    const root = document.documentElement;
    if (root.classList.contains('dark') || root.dataset.theme === 'dark') return 'dark';
    if (root.style.colorScheme === 'light' || root.style.colorScheme === 'dark') return root.style.colorScheme;
    const bg = getComputedStyle(root).getPropertyValue('--background').trim();
    if (bg) {
      const lum = estimateLuminance(bg);
      if (lum !== null) return lum < 0.45 ? 'dark' : 'light';
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function seedsEqual(a, b) {
    for (const k of SEED_KEYS) {
      const va = typeof a?.[k] === 'string' ? a[k].trim().toLowerCase() : '';
      const vb = typeof b?.[k] === 'string' ? b[k].trim().toLowerCase() : '';
      if (va !== vb) return false;
    }
    return true;
  }

  function decodePreset(entry) {
    if (entry === null) return null;
    const out = {};
    for (let i = 0; i < entry.length; i++) {
      if (entry[i]) out[SEED_KEYS[i]] = entry[i];
    }
    return out;
  }

  function getPresetCatalog(mode) {
    const names = Object.keys(BUILTIN_PRESETS[mode] || {});
    for (const name of Object.keys(config.customPresets?.[mode] || {})) {
      if (!names.includes(name)) names.push(name);
    }
    for (const name of discoveredPresets[mode] || []) {
      if (!names.includes(name)) names.push(name);
    }
    return names;
  }

  function getPresetSeeds(mode, name) {
    if (!name || name === KEEP_PRESET) return undefined;
    if (hasOwn.call(BUILTIN_PRESETS[mode], name)) return decodePreset(BUILTIN_PRESETS[mode][name]);
    const custom = config.customPresets?.[mode];
    if (custom && hasOwn.call(custom, name)) return custom[name];
    return undefined;
  }

  function applyThemeForSlot(slot, reason = 'schedule') {
    const p = ensureProviders();
    if (!p) return false;

    const mode = slot === 'day' ? 'light' : 'dark';
    const targetModeNum = mode === 'light' ? 2 : 3;
    const presetName = slot === 'day' ? config.dayPreset : config.nightPreset;

    let currentModeNum;
    let currentSeedsAll;
    try {
      currentModeNum = p.themeModeProvider.getState();
      currentSeedsAll = p.customThemeSeedsProvider.getState() || {};
    } catch (_) {
      resetProviders();
      return false;
    }

    const currentModeSeeds = currentSeedsAll[mode];
    let needSeedsPush = false;
    let needPresetSync = false;
    let targetSeeds = null;

    if (presetName && presetName !== KEEP_PRESET) {
      const seeds = getPresetSeeds(mode, presetName);
      if (seeds !== undefined) {
        targetSeeds = seeds === null ? {} : { ...seeds };
        if (!seedsEqual(currentModeSeeds, targetSeeds)) needSeedsPush = true;
      }
      try {
        if (window.localStorage.getItem(`theme-preset-${mode}`) !== presetName) needPresetSync = true;
      } catch (_) {}
    }

    const needModeUpdate = currentModeNum !== targetModeNum;
    if (!needModeUpdate && !needSeedsPush && !needPresetSync) return false;

    // Record expected receipts rather than blindly silencing all external changes
    pendingApply = {
      mode: needModeUpdate ? targetModeNum : null,
      seeds: needSeedsPush ? targetSeeds : null,
      slotMode: mode,
      expiresAt: Date.now() + 2500,
    };

    try {
      if (presetName && presetName !== KEEP_PRESET) {
        const presetKey = `theme-preset-${mode}`;
        if (needPresetSync) {
          try { window.localStorage.setItem(presetKey, presetName); } catch (_) {}
          try {
            if (typeof window.nativeStorage?.updateItems === 'function') {
              void Promise.resolve(window.nativeStorage.updateItems({ [presetKey]: presetName })).catch(() => {});
            }
          } catch (_) {}
        }
        if (needSeedsPush && targetSeeds !== null) {
          p.customThemeSeedsProvider.pushUpdate({ ...currentSeedsAll, [mode]: targetSeeds });
        }
      }

      if (needModeUpdate) p.themeModeProvider.pushUpdate(targetModeNum);

      log(`Switched to ${slot} (${mode}${presetName !== KEEP_PRESET ? ` · ${presetName}` : ''}) [${reason}]`);
      refreshMountedPanel();
      return true;
    } catch (err) {
      pendingApply = null;
      console.error('[antigravity-theme-timer] Failed to apply theme:', err);
      return false;
    }
  }

  // Manual override protection & precision boundary scheduler
  const isPauseActive = (nowMs = Date.now()) =>
    config.manualOverrideProtection && typeof config.pausedUntil === 'number' && nowMs < config.pausedUntil;

  function clearPause(persist = true) {
    if (config.pausedUntil !== null || config.pausedLabel || config.pausedReason) {
      config.pausedUntil = null;
      config.pausedLabel = '';
      config.pausedReason = '';
      if (persist) saveConfig();
    }
  }

  function activateManualPause(reason = 'manual override') {
    if (!config.enabled || !config.manualOverrideProtection) return;
    const sched = evaluateSchedule(new Date());
    config.pausedUntil = sched.nextTimestampMs;
    config.pausedLabel = sched.nextTimeStr;
    config.pausedReason = reason;
    saveConfig();
    log(`Paused until ${sched.nextTimeStr} (${reason})`);
    scheduleNextBoundary();
    refreshMountedPanel();
  }

  function endStartupHydration() {
    startupHydrating = false;
    if (hydrationTimer) { clearTimeout(hydrationTimer); hydrationTimer = null; }
    if (stopInputListeners) { stopInputListeners(); stopInputListeners = null; }
  }

  function handleExternalThemeChange(source) {
    if (pendingApply) {
      if (Date.now() > pendingApply.expiresAt) {
        pendingApply = null;
      } else if (source === 'mode' && pendingApply.mode !== null) {
        if (getRawThemeMode() === pendingApply.mode) {
          refreshMountedPanel();
          return;
        }
        pendingApply = null;
      } else if (source === 'seeds' && pendingApply.seeds !== null) {
        if (seedsEqual(getLiveSeeds(pendingApply.slotMode), pendingApply.seeds)) {
          refreshMountedPanel();
          return;
        }
        pendingApply = null;
      }
    }

    if (!storageReady || !config.enabled) {
      refreshMountedPanel();
      return;
    }

    const sched = evaluateSchedule(new Date());
    const expectedModeNum = sched.mode === 'light' ? 2 : 3;
    const curMode = getRawThemeMode();
    let diverged = source === 'mode' && curMode !== null && curMode !== expectedModeNum;

    if (!diverged && source === 'seeds') {
      const expectedPreset = sched.slot === 'day' ? config.dayPreset : config.nightPreset;
      if (expectedPreset && expectedPreset !== KEEP_PRESET) {
        const expectedSeeds = getPresetSeeds(sched.mode, expectedPreset);
        if (expectedSeeds !== undefined && !seedsEqual(getLiveSeeds(sched.mode), expectedSeeds === null ? {} : expectedSeeds)) {
          diverged = true;
        }
      }
    }

    if (diverged) {
      if (startupHydrating) {
        if (!isPauseActive() && hydrationRetries < 2) {
          hydrationRetries++;
          setTimeout(() => reconcile('startup-hydration'), 80);
        }
        refreshMountedPanel();
        return;
      }
      if (config.manualOverrideProtection) {
        activateManualPause('manual override');
        return;
      }
    }

    refreshMountedPanel();
  }

  function subscribeToProviders() {
    disposeProviderSubs();
    if (!providers) return;
    for (const [key, src] of [
      ['themeModeProvider', 'mode'],
      ['customThemeSeedsProvider', 'seeds'],
    ]) {
      try {
        if (typeof providers[key].onDidChange === 'function') {
          const sub = providers[key].onDidChange(() => handleExternalThemeChange(src));
          if (sub) providerSubs.push(sub);
        }
      } catch (_) {}
    }
  }

  function scheduleNextBoundary() {
    if (boundaryTimer) { clearTimeout(boundaryTimer); boundaryTimer = null; }
    if (!storageReady || !config.enabled) return;

    const now = new Date();
    const nowMs = now.getTime();
    const targetMs = isPauseActive(nowMs) ? config.pausedUntil : evaluateSchedule(now).nextTimestampMs;
    const delay = Math.min(Math.max(50, targetMs - nowMs), DRIFT_CHECK_MS);

    boundaryTimer = setTimeout(() => {
      const fireMs = Date.now();
      const woke = fireMs - lastTickMs > DRIFT_CHECK_MS + 10000;
      reconcile(woke ? 'wake' : fireMs >= targetMs - 50 ? 'boundary' : 'drift');
    }, delay);
  }

  function checkSchedule(trigger = 'boundary') {
    const now = new Date();
    const nowMs = now.getTime();
    lastTickMs = nowMs;
    if (!storageReady) return;

    if (typeof config.pausedUntil === 'number' && nowMs >= config.pausedUntil) clearPause(true);

    if (!config.enabled || isPauseActive(nowMs)) {
      refreshMountedPanel();
      return;
    }

    applyThemeForSlot(evaluateSchedule(now).slot, trigger);
    refreshMountedPanel();
  }

  function reconcile(trigger = 'boundary') {
    if (!storageReady) return;
    checkSchedule(trigger);
    scheduleNextBoundary();
  }

  function handleSwitchNow() {
    endStartupHydration();
    const targetSlot = getEffectiveMode() === 'dark' ? 'day' : 'night';
    const sched = evaluateSchedule(new Date());

    applyThemeForSlot(targetSlot, 'switch-now');

    if (config.enabled && config.manualOverrideProtection) {
      if (targetSlot !== sched.slot) {
        activateManualPause('manual override');
        return;
      }
      clearPause(true);
    }
    scheduleNextBoundary();
    refreshMountedPanel();
  }

  // Dynamic preset discovery (only runs on Appearance mount or container mutations)
  function harvestDynamicPresets(container) {
    if (!container) return;
    let configChanged = false;
    try {
      const headings = container.getElementsByTagName('h3');
      for (let i = 0; i < headings.length; i++) {
        const h3 = headings[i];
        const title = (h3.textContent || '').trim();
        const mode = title === 'Light Theme' ? 'light' : title === 'Dark Theme' ? 'dark' : null;
        if (!mode) continue;

        const section = h3.closest('.space-y-2') || h3.parentElement?.parentElement?.parentElement;
        if (!section) continue;

        const spans = section.getElementsByTagName('span');
        for (let j = 0; j < spans.length; j++) {
          if ((spans[j].textContent || '').trim() !== 'Preset') continue;
          let row = spans[j].parentElement;
          let btn = null;
          for (let d = 0; d < 3 && row && row !== section; d++, row = row.parentElement) {
            btn = row.querySelector('button[aria-labelledby], button[role="combobox"], select');
            if (btn) break;
          }
          const label = btn ? (btn.textContent || btn.value || '').trim() : '';
          if (label && label !== 'Reset to preset' && !hasOwn.call(BUILTIN_PRESETS[mode], label)) {
            discoveredPresets[mode].add(label);
            const live = getLiveSeeds(mode);
            if (live && live.background) {
              const snap = {};
              for (const k of SEED_KEYS) if (live[k] !== undefined) snap[k] = live[k];
              if (!seedsEqual(config.customPresets[mode][label], snap)) {
                config.customPresets[mode][label] = snap;
                configChanged = true;
              }
            }
          }
          break;
        }
      }
    } catch (_) {}
    if (configChanged) saveConfig();
  }

  // Scoped native-styled CSS (Chromium CSS Nesting)
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent =
      `#${PANEL_ID}{font-family:inherit;color:var(--foreground);` +
      `.hd,.row,.pb{display:flex;align-items:center;justify-content:space-between}` +
      `.hd{gap:8px;margin-bottom:8px}` +
      `.ttl{margin:0;font-size:.875rem;line-height:1.25rem;font-weight:500;color:var(--foreground)}` +
      `.bdg,.dot,.sw,.th{border-radius:9999px}` +
      `.bdg{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;font-size:.75rem;line-height:1rem;font-weight:500;background:var(--secondary);color:var(--secondary-foreground);border:1px solid var(--border);white-space:nowrap}` +
      `.bdg[data-state="active"]{color:var(--foreground)}` +
      `.bdg[data-state="paused"],.pb,.warn{color:var(--warning,#e8975f)}` +
      `.dot{width:6px;height:6px;background:var(--muted-foreground);flex-shrink:0}` +
      `.bdg[data-state="active"] .dot{background:var(--success,#7aae66)}` +
      `.bdg[data-state="paused"] .dot{background:var(--warning,#e8975f)}` +
      `.card{border-radius:.75rem;border:1px solid var(--border);background:transparent;overflow:hidden}` +
      `.row{gap:16px;padding:10px 12px;border-top:1px solid var(--border)}` +
      `.row:first-child{border-top:none}` +
      `.row[data-muted="true"]{opacity:.55}` +
      `.lcol{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}` +
      `.lbl{font-size:.875rem;line-height:1.25rem;color:var(--foreground)}` +
      `.dsc{font-size:.75rem;line-height:1.1rem;color:var(--muted-foreground)}` +
      `.ccol{display:flex;align-items:center;gap:8px;flex-shrink:0}` +
      `.sw{position:relative;width:36px;height:20px;border:1px solid var(--border);background:var(--secondary);cursor:pointer;padding:0;transition:background-color 150ms ease,border-color 150ms ease;outline:none;flex-shrink:0}` +
      `.sw[aria-checked="true"]{background:var(--primary);border-color:var(--primary)}` +
      `.sw:focus-visible{box-shadow:0 0 0 2px var(--primary)}` +
      `.th{position:absolute;top:2px;left:2px;width:14px;height:14px;background:var(--foreground);transition:transform 150ms ease,background-color 150ms ease;pointer-events:none}` +
      `.sw[aria-checked="true"] .th{transform:translateX(16px);background:var(--primary-foreground,#fff)}` +
      `.tg{display:inline-flex;align-items:center;gap:6px;font-size:.75rem;color:var(--muted-foreground)}` +
      `.inp,.sel,.btn{height:30px;border-radius:.375rem;border:1px solid var(--border);color:var(--foreground);font-size:.8125rem;font-family:inherit;cursor:pointer}` +
      `.inp,.sel{padding:0 8px;background:var(--muted);outline:none;transition:border-color 120ms ease,background-color 120ms ease}` +
      `.sel{min-width:170px;max-width:220px}` +
      `.inp:hover,.sel:hover{background:var(--secondary)}` +
      `.inp:focus,.sel:focus{border-color:var(--primary)}` +
      `.sel option{background:var(--card,var(--background));color:var(--foreground)}` +
      `.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:0 12px;background:var(--secondary);font-weight:500;transition:background-color 120ms ease,opacity 120ms ease;white-space:nowrap}` +
      `.btn:hover{opacity:.88}` +
      `.btn[data-variant="primary"]{background:var(--primary);border-color:var(--primary);color:var(--primary-foreground,#fff)}` +
      `.btn[data-variant="link"]{height:auto;padding:2px 6px;background:transparent;border-color:transparent;color:var(--primary);font-size:.75rem}` +
      `.btn[data-variant="link"]:hover{text-decoration:underline;opacity:1}` +
      `.pb{gap:8px;padding:8px 12px;border-top:1px solid var(--border);background:var(--muted);font-size:.75rem}}`;
    (document.head || document.documentElement).appendChild(style);
  }

  // Low-overhead Settings > Appearance anchor locator
  function hasThemeKeywords(col) {
    const t = col?.textContent || '';
    return t.includes('Theme') && (t.includes('Light Theme') || t.includes('Dark Theme') || t.includes('Contrast'));
  }

  function walkUpToColumn(node) {
    for (let cur = node?.parentElement, d = 0; d < 6 && cur; d++, cur = cur.parentElement) {
      if (cur.classList && (cur.classList.contains('max-w-2xl') || (cur.classList.contains('flex-col') && cur.classList.contains('gap-4')))) {
        return cur;
      }
    }
    return null;
  }

  function isAnchorValid(anchor, container) {
    if (!anchor?.isConnected || !container?.isConnected || !container.contains(anchor)) return false;
    const text = (anchor.textContent || '').trim();
    return text === APPEARANCE_DESC || (anchor.tagName === 'H3' && text === 'Appearance' && hasThemeKeywords(container));
  }

  function findAppearanceTarget() {
    // 1. Narrow scan: .max-w-2xl settings columns (0-2 nodes outside settings)
    const cols = document.querySelectorAll('.max-w-2xl');
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i];
      if ((col.textContent || '').includes(APPEARANCE_DESC)) {
        const leaves = col.querySelectorAll('p, div, span');
        for (let j = 0; j < leaves.length; j++) {
          if (leaves[j].childElementCount === 0 && (leaves[j].textContent || '').trim() === APPEARANCE_DESC) {
            return { container: col, anchor: leaves[j] };
          }
        }
      }
      const h3s = col.getElementsByTagName('h3');
      for (let j = 0; j < h3s.length; j++) {
        if ((h3s[j].textContent || '').trim() === 'Appearance' && hasThemeKeywords(col)) {
          return { container: col, anchor: h3s[j] };
        }
      }
    }

    // 2. Fallback via h3 / p tags if container classes change
    for (const h3 of document.getElementsByTagName('h3')) {
      if ((h3.textContent || '').trim() !== 'Appearance') continue;
      const col = walkUpToColumn(h3);
      if (col && hasThemeKeywords(col)) return { container: col, anchor: h3 };
    }
    for (const p of document.getElementsByTagName('p')) {
      if (p.childElementCount === 0 && (p.textContent || '').trim() === APPEARANCE_DESC) {
        const col = walkUpToColumn(p);
        if (col) return { container: col, anchor: p };
      }
    }
    return null;
  }

  // Compact DOM & diff helpers
  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'cls') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'type') node.type = v;
        else if (k === 'on') for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
        else node.setAttribute(k, v);
      }
    }
    for (const c of children) {
      if (c != null) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  const setText = (node, val) => { if (node.textContent !== val) node.textContent = val; };
  const setAttr = (node, k, val) => { if (node.getAttribute(k) !== val) node.setAttribute(k, val); };

  const makeToggle = (label, onClick) =>
    el('button', { type: 'button', role: 'switch', 'aria-checked': 'false', 'aria-label': label, cls: 'sw', on: { click: onClick } }, el('span', { cls: 'th' }));

  function makeRow(title, descText, ...controls) {
    const desc = el('span', { cls: 'dsc', text: descText || '' });
    const row = el('div', { cls: 'row' }, el('div', { cls: 'lcol' }, el('span', { cls: 'lbl', text: title }), desc), el('div', { cls: 'ccol' }, ...controls));
    return { row, desc };
  }

  function makeTimeField(label, aria, key) {
    const input = el('input', {
      type: 'time',
      cls: 'inp',
      'aria-label': aria,
      on: {
        change: () => {
          if (isValidTime(input.value)) {
            config[key] = input.value;
            clearPause(false);
            saveConfig();
            reconcile('time-change');
          }
        },
      },
    });
    return { group: el('label', { cls: 'tg' }, label, input), input };
  }

  function makePresetSelect(aria, slot, key) {
    const select = el('select', {
      cls: 'sel',
      'aria-label': aria,
      on: {
        change: () => {
          config[key] = select.value || KEEP_PRESET;
          saveConfig();
          if (config.enabled && !isPauseActive() && evaluateSchedule(new Date()).slot === slot) {
            applyThemeForSlot(slot, 'preset-change');
          }
          refreshMountedPanel();
        },
      },
    });
    return select;
  }

  function syncPresetSelect(selectEl, mode, selected) {
    const presets = getPresetCatalog(mode);
    const opts = [{ value: KEEP_PRESET, label: mode === 'light' ? 'Current Light Preset' : 'Current Dark Preset' }];
    for (const name of presets) opts.push({ value: name, label: name });
    if (selected && !opts.some((o) => o.value === selected)) opts.push({ value: selected, label: selected });

    const sig = opts.map((o) => o.value).join('\0');
    if (selectEl._sig !== sig) {
      selectEl._sig = sig;
      selectEl.textContent = '';
      for (const o of opts) {
        const node = document.createElement('option');
        node.value = o.value;
        node.textContent = o.label;
        selectEl.appendChild(node);
      }
    }
    if (selectEl.value !== selected) selectEl.value = selected;
  }

  function buildPanel() {
    const badgeText = el('span');
    const badge = el('span', { cls: 'bdg' }, el('span', { cls: 'dot' }), badgeText);

    const enableToggle = makeToggle('Enable automatic theme schedule', () => {
      endStartupHydration();
      config.enabled = !config.enabled;
      if (config.enabled) clearPause(false);
      saveConfig();
      if (config.enabled) reconcile('enable');
      else { scheduleNextBoundary(); refreshMountedPanel(); }
    });
    const rEnable = makeRow('Automatic theme schedule', '', enableToggle);

    const dayField = makeTimeField('Day', 'Daytime start', 'dayStart');
    const nightField = makeTimeField('Night', 'Nighttime start', 'nightStart');
    const rTime = makeRow('Schedule', '', dayField.group, nightField.group);

    const daySelect = makePresetSelect('Day theme preset', 'day', 'dayPreset');
    const rDay = makeRow('Day theme (Light)', 'Theme applied during daytime hours.', daySelect);

    const nightSelect = makePresetSelect('Night theme preset', 'night', 'nightPreset');
    const rNight = makeRow('Night theme (Dark)', 'Theme applied during nighttime hours.', nightSelect);

    const overrideToggle = makeToggle('Enable manual override protection', () => {
      endStartupHydration();
      config.manualOverrideProtection = !config.manualOverrideProtection;
      if (!config.manualOverrideProtection) clearPause(false);
      saveConfig();
      if (!config.manualOverrideProtection && config.enabled) reconcile('override-disabled');
      else { scheduleNextBoundary(); refreshMountedPanel(); }
    });
    const rOverride = makeRow(
      'Manual override protection',
      'Pause auto-switching until the next scheduled time if you change the theme manually.',
      overrideToggle
    );

    const pauseText = el('span');
    const resumeBtn = el('button', {
      type: 'button',
      cls: 'btn',
      'data-variant': 'link',
      text: 'Resume schedule',
      on: { click: () => { endStartupHydration(); clearPause(true); reconcile('resume'); } },
    });
    const pauseBanner = el('div', { cls: 'pb' }, pauseText, resumeBtn);
    pauseBanner.style.display = 'none';

    const switchBtn = el('button', { type: 'button', cls: 'btn', on: { click: handleSwitchNow } });
    const rAction = makeRow('Quick switch', '', switchBtn);

    const section = el(
      'div',
      { id: PANEL_ID, [PANEL_ATTR]: 'panel', cls: 'space-y-2' },
      el('div', { cls: 'hd' }, el('h3', { cls: 'ttl', text: 'Scheduled Theme' }), badge),
      el('div', { cls: 'card' }, rEnable.row, rTime.row, rDay.row, rNight.row, rOverride.row, pauseBanner, rAction.row)
    );

    const warnNode = el('span', { cls: 'warn', text: 'Day and Night start times should be different.' });

    section._updateUi = () => {
      const now = new Date();
      const sched = evaluateSchedule(now);
      const paused = config.enabled && isPauseActive(now.getTime());
      const curMode = getEffectiveMode();
      const muted = String(!config.enabled);

      if (!config.enabled) {
        setAttr(badge, 'data-state', 'disabled');
        setText(badgeText, 'Disabled');
        setText(rEnable.desc, 'Only controls Antigravity theme. Windows system theme is never modified.');
      } else if (paused) {
        const until = config.pausedLabel || sched.nextTimeStr;
        const why = config.pausedReason || 'manual override';
        setAttr(badge, 'data-state', 'paused');
        setText(badgeText, `Paused until ${until} (${why})`);
        setText(rEnable.desc, `Auto-switching resumes at ${until}.`);
      } else {
        setAttr(badge, 'data-state', 'active');
        setText(badgeText, `Active · ${sched.slot === 'day' ? 'Day' : 'Night'}`);
        setText(rEnable.desc, `Next switch: ${sched.nextSlot === 'day' ? 'Day (Light)' : 'Night (Dark)'} at ${sched.nextTimeStr}.`);
      }
      setAttr(enableToggle, 'aria-checked', String(Boolean(config.enabled)));

      for (const r of [rTime.row, rDay.row, rNight.row, rOverride.row]) setAttr(r, 'data-muted', muted);
      if (document.activeElement !== dayField.input && dayField.input.value !== config.dayStart) dayField.input.value = config.dayStart;
      if (document.activeElement !== nightField.input && nightField.input.value !== config.nightStart) nightField.input.value = config.nightStart;

      if (sched.sameTimeWarning) {
        if (rTime.desc.firstChild !== warnNode) { rTime.desc.textContent = ''; rTime.desc.appendChild(warnNode); }
      } else {
        setText(rTime.desc, `Day ${config.dayStart}–${config.nightStart} · Night ${config.nightStart}–${config.dayStart}`);
      }

      if (document.activeElement !== daySelect) syncPresetSelect(daySelect, 'light', config.dayPreset);
      if (document.activeElement !== nightSelect) syncPresetSelect(nightSelect, 'dark', config.nightPreset);
      setAttr(overrideToggle, 'aria-checked', String(Boolean(config.manualOverrideProtection)));

      if (paused) {
        if (pauseBanner.style.display !== 'flex') pauseBanner.style.display = 'flex';
        setText(pauseText, `Paused until ${config.pausedLabel || sched.nextTimeStr} (${config.pausedReason || 'manual override'})`);
      } else if (pauseBanner.style.display !== 'none') {
        pauseBanner.style.display = 'none';
      }

      setText(switchBtn, curMode === 'dark' ? 'Switch to Day Now' : 'Switch to Night Now');
      setText(rAction.desc, `Currently using ${curMode === 'dark' ? 'Dark' : 'Light'} mode. Flip immediately between your configured Day and Night themes.`);
    };

    return section;
  }

  function findInsertAnchor(container) {
    for (const child of container.children) {
      if (child.getAttribute?.(PANEL_ATTR) === 'panel') continue;
      const btn = child.querySelector?.('button');
      if (btn && (btn.textContent || '').trim() === 'Advanced') return child;
    }
    return null;
  }

  function unmountPanel() {
    if (mountedPanel?.isConnected) mountedPanel.remove();
    mountedPanel = mountedContainer = mountedAnchor = null;
  }

  const isMountedValid = () =>
    Boolean(
      mountedPanel &&
      mountedContainer &&
      mountedAnchor &&
      mountedPanel.isConnected &&
      mountedPanel.parentElement === mountedContainer &&
      isAnchorValid(mountedAnchor, mountedContainer)
    );

  function refreshMountedPanel() {
    if (!mountedPanel?.isConnected || paintQueued) return;
    paintQueued = true;
    nextFrame(() => {
      paintQueued = false;
      if (isMountedValid()) mountedPanel._updateUi();
      else if (mountedPanel) { unmountPanel(); scheduleProbe(true); }
    });
  }

  function probeAndMount() {
    if (!storageReady || isMountedValid()) return;
    const target = findAppearanceTarget();
    const existing = document.querySelectorAll(`[${PANEL_ATTR}="panel"]`);

    if (!target) {
      for (const n of existing) if (n.isConnected) n.remove();
      mountedPanel = mountedContainer = mountedAnchor = null;
      return;
    }

    const { container, anchor } = target;
    injectStyles();
    harvestDynamicPresets(container);

    let panel = null;
    for (const n of existing) {
      if (!panel && n.parentElement === container) panel = n;
      else n.remove();
    }

    if (!panel) {
      panel = buildPanel();
      const before = findInsertAnchor(container);
      if (before && before.parentElement === container) container.insertBefore(panel, before);
      else container.appendChild(panel);
    }

    mountedContainer = container;
    mountedAnchor = anchor;
    mountedPanel = panel;
    panel._updateUi();
  }

  function scheduleProbe(immediate = false) {
    if (immediate) {
      if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
      if (probeRafQueued) return;
      probeRafQueued = true;
      nextFrame(() => { probeRafQueued = false; probeAndMount(); });
      return;
    }
    if (probeTimer || probeRafQueued) return;
    probeTimer = setTimeout(() => { probeTimer = null; probeAndMount(); }, PROBE_THROTTLE_MS);
  }

  function scheduleContainerSync() {
    if (containerSyncQueued) return;
    containerSyncQueued = true;
    nextFrame(() => {
      containerSyncQueued = false;
      if (!isMountedValid()) { unmountPanel(); scheduleProbe(true); return; }
      harvestDynamicPresets(mountedContainer);
      mountedPanel._updateUi();
    });
  }

  // Lifecycle & parallel bootstrap
  function startDomObserver() {
    const target = document.body || document.documentElement;
    if (!target || typeof MutationObserver !== 'function') return;

    new MutationObserver((mutations) => {
      if (mountedPanel) {
        if (!isMountedValid()) { unmountPanel(); scheduleProbe(true); return; }
        for (let i = 0; i < mutations.length; i++) {
          const node = mutations[i].target;
          if (node && mountedContainer.contains(node) && !mountedPanel.contains(node)) {
            scheduleContainerSync();
            break;
          }
        }
        return;
      }
      for (let i = 0; i < mutations.length; i++) {
        if (mutations[i].addedNodes.length || mutations[i].removedNodes.length) {
          scheduleProbe(false);
          break;
        }
      }
    }).observe(target, { childList: true, subtree: true });

    const fastProbe = (e) => {
      if (mountedPanel && e?.target && mountedPanel.contains(e.target)) return;
      scheduleProbe(true);
    };
    document.addEventListener('click', fastProbe, { capture: true, passive: true });
    window.addEventListener('popstate', fastProbe, { passive: true });
    window.addEventListener('hashchange', fastProbe, { passive: true });
  }

  function tryRunStartupReconcile() {
    if (startupDone || !storageReady || !providers) return;
    startupDone = true;
    startupHydrating = true;

    const onInput = () => endStartupHydration();
    window.addEventListener('pointerdown', onInput, { capture: true, passive: true });
    window.addEventListener('keydown', onInput, { capture: true, passive: true });
    stopInputListeners = () => {
      window.removeEventListener('pointerdown', onInput, { capture: true });
      window.removeEventListener('keydown', onInput, { capture: true });
    };

    reconcile('startup');
    hydrationTimer = setTimeout(() => {
      const stillHydrating = startupHydrating;
      endStartupHydration();
      if (stillHydrating && config.enabled && !isPauseActive()) reconcile('startup-confirm');
    }, 1800);
  }

  function startProviderDiscovery() {
    const delays = [16, 32, 64, 120, 250, 500, 1000];
    let attempt = 0;
    const step = () => {
      if (ensureProviders()) {
        tryRunStartupReconcile();
        refreshMountedPanel();
        return;
      }
      if (attempt < 16) setTimeout(step, delays[Math.min(attempt++, delays.length - 1)]);
    };
    step();
  }

  function bootstrap() {
    void loadConfig().then(() => {
      if (providers) tryRunStartupReconcile();
      else scheduleNextBoundary();
      scheduleProbe(true);
      refreshMountedPanel();
    });

    startDomObserver();
    startProviderDiscovery();

    const onResume = (reason) => {
      if (!providers && ensureProviders() && !startupDone) {
        tryRunStartupReconcile();
        return;
      }
      reconcile(reason);
    };
    window.addEventListener('focus', () => onResume('focus'));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) onResume('visibility');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  } else {
    bootstrap();
  }
})();
