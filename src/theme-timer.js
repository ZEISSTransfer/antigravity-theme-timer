/**
 * antigravity-theme-timer — Core Renderer Runtime
 *
 * Seamlessly embeds a native-styled "Scheduled Theme" control panel inside
 * Antigravity 2.0 Desktop's Settings > Appearance page and switches themes
 * automatically on a customizable Day/Night schedule without touching Windows
 * system dark/light mode.
 *
 * License: MIT
 */
(() => {
  'use strict';

  const GLOBAL_GUARD = '__antigravityThemeTimerLoaded';
  if (window[GLOBAL_GUARD]) {
    return;
  }
  window[GLOBAL_GUARD] = true;

  // ---------------------------------------------------------------------------
  // Constants & Built-in Theme Preset Catalog
  // ---------------------------------------------------------------------------
  const STORAGE_KEY = 'antigravity.themeTimer.v1';
  const PANEL_ATTR = 'data-agy-theme-timer';
  const STYLE_ID = 'agy-theme-timer-styles';
  const POLL_INTERVAL_MS = 30000;
  const KEEP_PRESET = '__keep__';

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

  // Built-in Antigravity 2.0 theme presets (seeds matching Appearance > Preset)
  const BUILTIN_PRESETS = {
    light: {
      'Default Light': null, // Empty seeds -> native Onyx Default Light
      'Legacy Light': {
        background: '#F9F9F9',
        foregroundOverride: '#101010',
        primary: '#007acc',
      },
      Catppuccin: {
        background: '#EAECF0',
        foregroundOverride: '#4C4F69',
        primary: '#8839EF',
      },
      Everforest: {
        background: '#f8f0dc',
        foregroundOverride: '#5c6a72',
        primary: '#4e7525',
        primaryForegroundOverride: '#f8f0dc',
        codeForegroundOverride: '#2d7a58',
      },
      'Gruvbox Material': {
        background: '#f9f5d7',
        foregroundOverride: '#4f3829',
        primary: '#c35e0a',
      },
      'One Light': {
        background: '#F5F5F5',
        foregroundOverride: '#383A42',
        primary: '#4078F2',
      },
      'Solarized Light': {
        background: '#FAF4E5',
        foregroundOverride: '#435155',
        primary: '#CB4B16',
      },
    },
    dark: {
      'Default Dark': null, // Empty seeds -> native Onyx Default Dark
      'Legacy Dark': {
        background: '#101010',
        foregroundOverride: '#cccccc',
        primary: '#007acc',
      },
      Catppuccin: {
        background: '#24273A',
        foregroundOverride: '#CAD3F5',
        primary: '#C6A0F6',
      },
      Dracula: {
        background: '#282A36',
        foregroundOverride: '#F8F8F2',
        primary: '#BD93F9',
      },
      Everforest: {
        background: '#2d353b',
        foregroundOverride: '#d3c6aa',
        primary: '#a7c080',
        primaryForegroundOverride: '#232a2e',
        codeForegroundOverride: '#a7c080',
      },
      'Gruvbox Material': {
        background: '#141617',
        foregroundOverride: '#d4be98',
        primary: '#e78a4e',
        primaryForegroundOverride: '#141617',
        codeForegroundOverride: '#a9b665',
      },
      Monokai: {
        background: '#272822',
        foregroundOverride: '#F8F8F2',
        primary: '#F92672',
      },
      Nord: {
        background: '#2E3440',
        foregroundOverride: '#D8DEE9',
        primary: '#88C0D0',
        primaryForegroundOverride: '#2E3440',
      },
      'One Dark Pro': {
        background: '#282C34',
        foregroundOverride: '#ABB2BF',
        primary: '#61AFEF',
      },
      'Tokyo Night': {
        background: '#1A1B26',
        foregroundOverride: '#A9B1D6',
        primary: '#7AA2F7',
      },
      'Solarized Dark': {
        background: '#002B36',
        foregroundOverride: '#93A1A1',
        primary: '#268BD2',
      },
      Vesper: {
        background: '#101010',
        foregroundOverride: '#FFFFFF',
        primary: '#FFC799',
      },
    },
  };

  // ---------------------------------------------------------------------------
  // Runtime State
  // ---------------------------------------------------------------------------
  let config = cloneDefaultConfig();
  let storageReady = false;
  let providers = null; // { themeModeProvider, customThemeSeedsProvider }
  let providerSubscriptions = [];
  let applyingByTimer = false;
  let applyGuardTimer = null;
  let lastTickMs = Date.now();
  let uiRenderQueued = false;
  let discoveredPresets = { light: new Set(), dark: new Set() };

  function cloneDefaultConfig() {
    return {
      ...DEFAULT_CONFIG,
      customPresets: { light: {}, dark: {} },
    };
  }

  function log(...args) {
    try {
      console.info('[antigravity-theme-timer]', ...args);
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Time & Schedule Utilities (supports cross-midnight intervals)
  // ---------------------------------------------------------------------------
  function isValidTimeStr(str) {
    return typeof str === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(str);
  }

  function parseTimeToMinutes(str, fallback) {
    const valid = isValidTimeStr(str) ? str : fallback;
    const [h, m] = valid.split(':').map(Number);
    return h * 60 + m;
  }

  function makeLocalDateAt(baseDate, dayOffset, totalMinutes) {
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return new Date(
      baseDate.getFullYear(),
      baseDate.getMonth(),
      baseDate.getDate() + dayOffset,
      h,
      m,
      0,
      0
    );
  }

  /**
   * Computes current slot ('day' | 'night') and the exact next scheduled
   * transition timestamp, cleanly supporting both normal (08:00-23:00) and
   * inverted/cross-midnight schedules.
   */
  function evaluateSchedule(now = new Date()) {
    const dayStr = isValidTimeStr(config.dayStart) ? config.dayStart : DEFAULT_CONFIG.dayStart;
    const nightStr = isValidTimeStr(config.nightStart) ? config.nightStart : DEFAULT_CONFIG.nightStart;
    const d = parseTimeToMinutes(dayStr, DEFAULT_CONFIG.dayStart);
    const n = parseTimeToMinutes(nightStr, DEFAULT_CONFIG.nightStart);
    const nowMin = now.getHours() * 60 + now.getMinutes();

    if (d === n) {
      const tomorrow = makeLocalDateAt(now, 1, d);
      return {
        slot: 'day',
        mode: 'light',
        nextSlot: 'day',
        nextTimeStr: dayStr,
        nextTimestampMs: tomorrow.getTime(),
        sameTimeWarning: true,
      };
    }

    let isDay;
    let nextSlot;
    let nextTimeStr;
    let nextDate;

    if (d < n) {
      // Standard daytime window: [dayStart, nightStart), night wraps across midnight
      isDay = nowMin >= d && nowMin < n;
      if (isDay) {
        nextSlot = 'night';
        nextTimeStr = nightStr;
        nextDate = makeLocalDateAt(now, 0, n);
      } else {
        nextSlot = 'day';
        nextTimeStr = dayStr;
        nextDate = makeLocalDateAt(now, nowMin >= n ? 1 : 0, d);
      }
    } else {
      // Inverted window: dayStart > nightStart (day wraps across midnight)
      isDay = nowMin >= d || nowMin < n;
      if (isDay) {
        nextSlot = 'night';
        nextTimeStr = nightStr;
        nextDate = makeLocalDateAt(now, nowMin >= d ? 1 : 0, n);
      } else {
        nextSlot = 'day';
        nextTimeStr = dayStr;
        nextDate = makeLocalDateAt(now, 0, d);
      }
    }

    return {
      slot: isDay ? 'day' : 'night',
      mode: isDay ? 'light' : 'dark',
      nextSlot,
      nextTimeStr,
      nextTimestampMs: nextDate.getTime(),
      sameTimeWarning: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Persistent Storage (nativeStorage primary + localStorage mirror/fallback)
  // ---------------------------------------------------------------------------
  function sanitizeConfig(raw) {
    const merged = cloneDefaultConfig();
    if (!raw || typeof raw !== 'object') {
      return merged;
    }
    if (typeof raw.enabled === 'boolean') merged.enabled = raw.enabled;
    if (isValidTimeStr(raw.dayStart)) merged.dayStart = raw.dayStart;
    if (isValidTimeStr(raw.nightStart)) merged.nightStart = raw.nightStart;
    if (typeof raw.dayPreset === 'string' && raw.dayPreset.trim()) {
      merged.dayPreset = raw.dayPreset.trim();
    }
    if (typeof raw.nightPreset === 'string' && raw.nightPreset.trim()) {
      merged.nightPreset = raw.nightPreset.trim();
    }
    if (typeof raw.manualOverrideProtection === 'boolean') {
      merged.manualOverrideProtection = raw.manualOverrideProtection;
    }
    if (typeof raw.pausedUntil === 'number' && Number.isFinite(raw.pausedUntil)) {
      merged.pausedUntil = raw.pausedUntil;
    }
    if (typeof raw.pausedLabel === 'string') merged.pausedLabel = raw.pausedLabel;
    if (typeof raw.pausedReason === 'string') merged.pausedReason = raw.pausedReason;
    if (raw.customPresets && typeof raw.customPresets === 'object') {
      for (const m of ['light', 'dark']) {
        if (raw.customPresets[m] && typeof raw.customPresets[m] === 'object') {
          merged.customPresets[m] = { ...raw.customPresets[m] };
        }
      }
    }
    return merged;
  }

  function safeParseJson(str) {
    if (typeof str !== 'string' || !str.trim()) return null;
    try {
      return JSON.parse(str);
    } catch (_) {
      return null;
    }
  }

  async function loadConfig() {
    let loaded = null;

    // 1. Primary: Electron persistent app_storage.json (survives dynamic LS ports)
    try {
      if (window.nativeStorage && typeof window.nativeStorage.getItems === 'function') {
        const items = await window.nativeStorage.getItems();
        if (items && typeof items[STORAGE_KEY] === 'string') {
          loaded = safeParseJson(items[STORAGE_KEY]);
        }
      }
    } catch (_) {}

    // 2. Fallback: localStorage mirror
    if (!loaded) {
      try {
        loaded = safeParseJson(window.localStorage.getItem(STORAGE_KEY));
      } catch (_) {}
    }

    config = sanitizeConfig(loaded);
    storageReady = true;

    // Mirror to localStorage for instant access within this session
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch (_) {}

    // Listen for cross-window config updates
    try {
      if (window.nativeStorage && typeof window.nativeStorage.onChanged === 'function') {
        window.nativeStorage.onChanged((changes) => {
          if (!changes || !(STORAGE_KEY in changes)) return;
          const next = changes[STORAGE_KEY] === null
            ? cloneDefaultConfig()
            : sanitizeConfig(safeParseJson(changes[STORAGE_KEY]));
          if (JSON.stringify(next) !== JSON.stringify(config)) {
            config = next;
            try {
              window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
            } catch (_) {}
            scheduleUiRefresh();
          }
        });
      }
    } catch (_) {}
  }

  function saveConfig() {
    const serialized = JSON.stringify(config);
    try {
      window.localStorage.setItem(STORAGE_KEY, serialized);
    } catch (_) {}
    try {
      if (window.nativeStorage && typeof window.nativeStorage.updateItems === 'function') {
        void Promise.resolve(
          window.nativeStorage.updateItems({ [STORAGE_KEY]: serialized })
        ).catch(() => {});
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // React Fiber Discovery for Antigravity's Native Theme Providers
  // ---------------------------------------------------------------------------
  function getRootFiber() {
    const rootEl = document.getElementById('root') || document.body?.firstElementChild;
    if (!rootEl) return null;
    for (const key of Object.keys(rootEl)) {
      if (key.startsWith('__reactContainer$')) {
        return rootEl[key]?.current || rootEl[key];
      }
      if (key.startsWith('__reactFiber$')) {
        return rootEl[key];
      }
    }
    return null;
  }

  function findThemeProviders() {
    const start = getRootFiber();
    if (!start) return null;

    const queue = [start];
    const visited = new Set();
    let scanned = 0;
    const MAX_NODES = 6000;

    while (queue.length > 0 && scanned < MAX_NODES) {
      const node = queue.shift();
      if (!node || visited.has(node)) continue;
      visited.add(node);
      scanned++;

      const val = node.memoizedProps?.value;
      if (
        val &&
        typeof val === 'object' &&
        val.themeModeProvider &&
        typeof val.themeModeProvider.getState === 'function' &&
        typeof val.themeModeProvider.pushUpdate === 'function' &&
        val.customThemeSeedsProvider &&
        typeof val.customThemeSeedsProvider.getState === 'function' &&
        typeof val.customThemeSeedsProvider.pushUpdate === 'function'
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

  function ensureProviders() {
    if (providers) return providers;
    const found = findThemeProviders();
    if (found) {
      providers = found;
      subscribeToProviderChanges();
      log('Connected to native Antigravity theme providers.');
    }
    return providers;
  }

  // ---------------------------------------------------------------------------
  // Theme State Inspection & Application
  // ---------------------------------------------------------------------------
  function getEffectiveCurrentMode() {
    if (providers) {
      try {
        const modeVal = providers.themeModeProvider.getState();
        if (modeVal === 2) return 'light';
        if (modeVal === 3) return 'dark';
      } catch (_) {}
    }
    // Fallback to DOM detection
    const root = document.documentElement;
    if (root.classList.contains('dark') || root.dataset.theme === 'dark') {
      return 'dark';
    }
    if (root.style.colorScheme === 'light') return 'light';
    if (root.style.colorScheme === 'dark') return 'dark';
    const bg = getComputedStyle(root).getPropertyValue('--background').trim();
    if (bg) {
      const lum = estimateLuminance(bg);
      if (lum !== null) return lum < 0.45 ? 'dark' : 'light';
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function getRawThemeModeValue() {
    if (!providers) return null;
    try {
      return providers.themeModeProvider.getState(); // 1=System, 2=Light, 3=Dark
    } catch (_) {
      return null;
    }
  }

  function estimateLuminance(colorStr) {
    const hex = colorStr.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    let r, g, b;
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h.split('').map((c) => c + c).join('');
      r = parseInt(h.slice(0, 2), 16) / 255;
      g = parseInt(h.slice(2, 4), 16) / 255;
      b = parseInt(h.slice(4, 6), 16) / 255;
    } else {
      const rgb = colorStr.match(/rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i);
      if (!rgb) return null;
      r = Number(rgb[1]) / 255;
      g = Number(rgb[2]) / 255;
      b = Number(rgb[3]) / 255;
    }
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function seedsEqual(a, b) {
    const norm = (x) => (typeof x === 'string' ? x.trim().toLowerCase() : '');
    const keys = [
      'background',
      'foregroundOverride',
      'primary',
      'primaryForegroundOverride',
      'codeForegroundOverride',
    ];
    for (const k of keys) {
      if (norm(a?.[k]) !== norm(b?.[k])) return false;
    }
    return true;
  }

  function getPresetCatalog(mode) {
    const builtins = BUILTIN_PRESETS[mode] || {};
    const names = [...Object.keys(builtins)];
    const custom = config.customPresets?.[mode] || {};
    for (const name of Object.keys(custom)) {
      if (!names.includes(name)) names.push(name);
    }
    for (const name of discoveredPresets[mode] || []) {
      if (!names.includes(name)) names.push(name);
    }
    return names;
  }

  function getPresetSeeds(mode, presetName) {
    if (!presetName || presetName === KEEP_PRESET) return undefined;
    if (Object.prototype.hasOwnProperty.call(BUILTIN_PRESETS[mode], presetName)) {
      return BUILTIN_PRESETS[mode][presetName]; // null means default empty seeds
    }
    if (
      config.customPresets?.[mode] &&
      Object.prototype.hasOwnProperty.call(config.customPresets[mode], presetName)
    ) {
      return config.customPresets[mode][presetName];
    }
    return undefined;
  }

  function beginApplyGuard(durationMs = 1800) {
    applyingByTimer = true;
    if (applyGuardTimer) clearTimeout(applyGuardTimer);
    applyGuardTimer = setTimeout(() => {
      applyingByTimer = false;
      applyGuardTimer = null;
    }, durationMs);
  }

  function applyThemeForSlot(slot, reason = 'schedule') {
    const p = ensureProviders();
    if (!p) return false;

    const mode = slot === 'day' ? 'light' : 'dark';
    const targetModeNum = mode === 'light' ? 2 : 3;
    const presetName = slot === 'day' ? config.dayPreset : config.nightPreset;

    const currentModeNum = p.themeModeProvider.getState();
    const currentSeedsAll = p.customThemeSeedsProvider.getState() || {};
    const currentModeSeeds = currentSeedsAll[mode];

    let needPresetUpdate = false;
    let targetSeedsObj = null;

    if (presetName && presetName !== KEEP_PRESET) {
      const seeds = getPresetSeeds(mode, presetName);
      if (seeds !== undefined) {
        targetSeedsObj = seeds === null ? {} : { ...seeds };
        if (!seedsEqual(currentModeSeeds, targetSeedsObj)) {
          needPresetUpdate = true;
        }
      }
      // Also ensure preset storage key matches so Appearance > Preset dropdown stays in sync
      const presetKey = `theme-preset-${mode}`;
      try {
        if (window.localStorage.getItem(presetKey) !== presetName) {
          needPresetUpdate = true;
        }
      } catch (_) {}
    }

    const needModeUpdate = currentModeNum !== targetModeNum;
    if (!needModeUpdate && !needPresetUpdate) {
      return false;
    }

    beginApplyGuard(2000);

    try {
      // 1. Update preset name in Antigravity storage + customThemeSeeds if a preset was chosen
      if (presetName && presetName !== KEEP_PRESET) {
        const presetKey = `theme-preset-${mode}`;
        try {
          window.localStorage.setItem(presetKey, presetName);
        } catch (_) {}
        try {
          if (window.nativeStorage && typeof window.nativeStorage.updateItems === 'function') {
            void Promise.resolve(
              window.nativeStorage.updateItems({ [presetKey]: presetName })
            ).catch(() => {});
          }
        } catch (_) {}

        if (targetSeedsObj !== null && !seedsEqual(currentModeSeeds, targetSeedsObj)) {
          p.customThemeSeedsProvider.pushUpdate({
            ...currentSeedsAll,
            [mode]: targetSeedsObj,
          });
        }
      }

      // 2. Switch Antigravity themeMode (2=Light, 3=Dark)
      if (needModeUpdate) {
        p.themeModeProvider.pushUpdate(targetModeNum);
      }

      log(`Switched to ${slot} (${mode}${presetName !== KEEP_PRESET ? ` · ${presetName}` : ''}) [${reason}]`);
      scheduleUiRefresh();
      return true;
    } catch (err) {
      console.error('[antigravity-theme-timer] Failed to apply theme:', err);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Manual Override Detection & Schedule Check Engine
  // ---------------------------------------------------------------------------
  function isPauseActive(nowMs = Date.now()) {
    return (
      config.manualOverrideProtection &&
      typeof config.pausedUntil === 'number' &&
      nowMs < config.pausedUntil
    );
  }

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
    scheduleUiRefresh();
  }

  function handleExternalThemeChange(source) {
    if (applyingByTimer) return;
    if (!storageReady || !config.enabled || !config.manualOverrideProtection) {
      scheduleUiRefresh();
      return;
    }

    const sched = evaluateSchedule(new Date());
    const expectedModeNum = sched.mode === 'light' ? 2 : 3;
    const currentModeNum = getRawThemeModeValue();

    // If user switched away from the scheduled mode (e.g. Light <-> Dark or System),
    // or manually changed preset/colors while in the scheduled mode, pause until next boundary.
    if (source === 'mode' && currentModeNum !== null && currentModeNum !== expectedModeNum) {
      activateManualPause('manual override');
      return;
    }

    if (source === 'seeds') {
      const expectedPreset = sched.slot === 'day' ? config.dayPreset : config.nightPreset;
      if (expectedPreset && expectedPreset !== KEEP_PRESET && providers) {
        const curSeeds = providers.customThemeSeedsProvider.getState()?.[sched.mode];
        const expectedSeeds = getPresetSeeds(sched.mode, expectedPreset);
        if (expectedSeeds !== undefined && !seedsEqual(curSeeds, expectedSeeds === null ? {} : expectedSeeds)) {
          activateManualPause('manual override');
          return;
        }
      }
    }

    scheduleUiRefresh();
  }

  function subscribeToProviderChanges() {
    for (const sub of providerSubscriptions) {
      try {
        sub?.dispose?.();
      } catch (_) {}
    }
    providerSubscriptions = [];
    if (!providers) return;

    try {
      if (typeof providers.themeModeProvider.onDidChange === 'function') {
        const s1 = providers.themeModeProvider.onDidChange(() => {
          handleExternalThemeChange('mode');
        });
        if (s1) providerSubscriptions.push(s1);
      }
    } catch (_) {}

    try {
      if (typeof providers.customThemeSeedsProvider.onDidChange === 'function') {
        const s2 = providers.customThemeSeedsProvider.onDidChange(() => {
          handleExternalThemeChange('seeds');
        });
        if (s2) providerSubscriptions.push(s2);
      }
    } catch (_) {}
  }

  function checkSchedule(trigger = 'tick') {
    const now = new Date();
    const nowMs = now.getTime();
    lastTickMs = nowMs;

    if (!storageReady) return;

    // Auto-expire manual pause once the scheduled boundary has been reached
    if (typeof config.pausedUntil === 'number' && nowMs >= config.pausedUntil) {
      clearPause(true);
    }

    if (!config.enabled) {
      scheduleUiRefresh();
      return;
    }

    if (isPauseActive(nowMs)) {
      scheduleUiRefresh();
      return;
    }

    const sched = evaluateSchedule(now);
    applyThemeForSlot(sched.slot, trigger);
    scheduleUiRefresh();
  }

  function handleSwitchNow() {
    const currentMode = getEffectiveCurrentMode();
    const targetSlot = currentMode === 'dark' ? 'day' : 'night';
    const sched = evaluateSchedule(new Date());

    applyThemeForSlot(targetSlot, 'switch-now');

    if (config.enabled && config.manualOverrideProtection) {
      if (targetSlot !== sched.slot) {
        activateManualPause('manual override');
      } else {
        clearPause(true);
      }
    }
    scheduleUiRefresh();
  }

  // ---------------------------------------------------------------------------
  // Dynamic Preset Discovery (reads Appearance DOM if plugin themes exist)
  // ---------------------------------------------------------------------------
  function harvestDynamicPresetsFromPage(container) {
    if (!container) return;
    try {
      // Inspect native "Light Theme" / "Dark Theme" sections for current selected preset label
      const headings = container.querySelectorAll('h3');
      for (const h3 of headings) {
        const title = (h3.textContent || '').trim();
        let mode = null;
        if (title === 'Light Theme') mode = 'light';
        else if (title === 'Dark Theme') mode = 'dark';
        if (!mode) continue;

        const section = h3.closest('.space-y-2') || h3.parentElement?.parentElement?.parentElement;
        if (!section) continue;

        // Find the Preset row button text (current active preset name)
        const rows = section.querySelectorAll('div');
        for (const row of rows) {
          const firstSpan = row.querySelector('span');
          if (firstSpan && firstSpan.textContent?.trim() === 'Preset') {
            const btn = row.querySelector('button[aria-labelledby], button[role="combobox"], select');
            const label = btn ? (btn.textContent || btn.value || '').trim() : '';
            if (
              label &&
              label !== 'Reset to preset' &&
              !Object.prototype.hasOwnProperty.call(BUILTIN_PRESETS[mode], label)
            ) {
              discoveredPresets[mode].add(label);
              // Cache its live seeds if it's currently active so it works when Settings is closed
              if (providers) {
                const liveSeeds = providers.customThemeSeedsProvider.getState()?.[mode];
                if (liveSeeds && liveSeeds.background) {
                  config.customPresets[mode][label] = {
                    background: liveSeeds.background,
                    foregroundOverride: liveSeeds.foregroundOverride,
                    primary: liveSeeds.primary,
                    primaryForegroundOverride: liveSeeds.primaryForegroundOverride,
                    codeForegroundOverride: liveSeeds.codeForegroundOverride,
                  };
                }
              }
            }
            break;
          }
        }
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Native-Styled UI Injection inside Settings > Appearance
  // ---------------------------------------------------------------------------
  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      [${PANEL_ATTR}="panel"] {
        font-family: inherit;
        color: var(--foreground);
      }
      [${PANEL_ATTR}="header"] {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
      }
      [${PANEL_ATTR}="title"] {
        margin: 0;
        font-size: 0.875rem;
        line-height: 1.25rem;
        font-weight: 500;
        color: var(--foreground);
      }
      [${PANEL_ATTR}="badge"] {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 2px 8px;
        border-radius: 9999px;
        font-size: 0.75rem;
        line-height: 1rem;
        font-weight: 500;
        background: var(--secondary);
        color: var(--secondary-foreground);
        border: 1px solid var(--border);
        white-space: nowrap;
      }
      [${PANEL_ATTR}="badge"][data-state="active"] {
        color: var(--foreground);
      }
      [${PANEL_ATTR}="badge"][data-state="paused"] {
        color: var(--warning, #e8975f);
      }
      [${PANEL_ATTR}="dot"] {
        width: 6px;
        height: 6px;
        border-radius: 9999px;
        background: var(--muted-foreground);
        flex-shrink: 0;
      }
      [${PANEL_ATTR}="badge"][data-state="active"] [${PANEL_ATTR}="dot"] {
        background: var(--success, #7aae66);
      }
      [${PANEL_ATTR}="badge"][data-state="paused"] [${PANEL_ATTR}="dot"] {
        background: var(--warning, #e8975f);
      }
      [${PANEL_ATTR}="card"] {
        border-radius: 0.75rem;
        border: 1px solid var(--border);
        background: transparent;
        overflow: hidden;
      }
      [${PANEL_ATTR}="row"] {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 10px 12px;
        border-top: 1px solid var(--border);
      }
      [${PANEL_ATTR}="row"]:first-child {
        border-top: none;
      }
      [${PANEL_ATTR}="row"][data-muted="true"] {
        opacity: 0.55;
      }
      [${PANEL_ATTR}="label-col"] {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1;
      }
      [${PANEL_ATTR}="label"] {
        font-size: 0.875rem;
        line-height: 1.25rem;
        color: var(--foreground);
      }
      [${PANEL_ATTR}="desc"] {
        font-size: 0.75rem;
        line-height: 1.1rem;
        color: var(--muted-foreground);
      }
      [${PANEL_ATTR}="control-col"] {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      [${PANEL_ATTR}="switch"] {
        position: relative;
        width: 36px;
        height: 20px;
        border-radius: 9999px;
        border: 1px solid var(--border);
        background: var(--secondary);
        cursor: pointer;
        padding: 0;
        transition: background-color 150ms ease, border-color 150ms ease;
        outline: none;
        flex-shrink: 0;
      }
      [${PANEL_ATTR}="switch"][aria-checked="true"] {
        background: var(--primary);
        border-color: var(--primary);
      }
      [${PANEL_ATTR}="switch"]:focus-visible {
        box-shadow: 0 0 0 2px var(--primary);
      }
      [${PANEL_ATTR}="switch-thumb"] {
        position: absolute;
        top: 2px;
        left: 2px;
        width: 14px;
        height: 14px;
        border-radius: 9999px;
        background: var(--foreground);
        transition: transform 150ms ease, background-color 150ms ease;
        pointer-events: none;
      }
      [${PANEL_ATTR}="switch"][aria-checked="true"] [${PANEL_ATTR}="switch-thumb"] {
        transform: translateX(16px);
        background: var(--primary-foreground, #ffffff);
      }
      [${PANEL_ATTR}="time-group"] {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 0.75rem;
        color: var(--muted-foreground);
      }
      [${PANEL_ATTR}="time-input"],
      [${PANEL_ATTR}="select"] {
        height: 30px;
        padding: 0 8px;
        border-radius: 0.375rem;
        border: 1px solid var(--border);
        background: var(--muted);
        color: var(--foreground);
        font-size: 0.8125rem;
        font-family: inherit;
        outline: none;
        cursor: pointer;
        transition: border-color 120ms ease, background-color 120ms ease;
      }
      [${PANEL_ATTR}="select"] {
        min-width: 170px;
        max-width: 220px;
      }
      [${PANEL_ATTR}="time-input"]:hover,
      [${PANEL_ATTR}="select"]:hover {
        background: var(--secondary);
      }
      [${PANEL_ATTR}="time-input"]:focus,
      [${PANEL_ATTR}="select"]:focus {
        border-color: var(--primary);
      }
      [${PANEL_ATTR}="select"] option {
        background: var(--card, var(--background));
        color: var(--foreground);
      }
      [${PANEL_ATTR}="btn"] {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        height: 30px;
        padding: 0 12px;
        border-radius: 0.375rem;
        border: 1px solid var(--border);
        background: var(--secondary);
        color: var(--foreground);
        font-size: 0.8125rem;
        font-weight: 500;
        font-family: inherit;
        cursor: pointer;
        transition: background-color 120ms ease, opacity 120ms ease;
        white-space: nowrap;
      }
      [${PANEL_ATTR}="btn"]:hover {
        opacity: 0.88;
      }
      [${PANEL_ATTR}="btn"][data-variant="primary"] {
        background: var(--primary);
        border-color: var(--primary);
        color: var(--primary-foreground, #ffffff);
      }
      [${PANEL_ATTR}="btn"][data-variant="link"] {
        height: auto;
        padding: 2px 6px;
        background: transparent;
        border-color: transparent;
        color: var(--primary);
        font-size: 0.75rem;
      }
      [${PANEL_ATTR}="btn"][data-variant="link"]:hover {
        text-decoration: underline;
        opacity: 1;
      }
      [${PANEL_ATTR}="pause-banner"] {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 12px;
        border-top: 1px solid var(--border);
        background: var(--muted);
        font-size: 0.75rem;
        color: var(--warning, #e8975f);
      }
      [${PANEL_ATTR}="warn"] {
        color: var(--warning, #e8975f);
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  /**
   * Locates the main column container of the Settings > Appearance page.
   * Returns null when the user is on any other route/screen.
   */
  function findAppearanceContainer() {
    // Primary anchor: Antigravity's Settings > Appearance page description
    const candidates = document.querySelectorAll('p, div, span');
    for (const el of candidates) {
      if (el.childElementCount > 0) continue;
      const text = (el.textContent || '').trim();
      if (text === "Configure the agent's visual theme and display preferences.") {
        // Walk up to the max-w-2xl column container rendered by YU
        let cur = el.parentElement;
        for (let depth = 0; depth < 6 && cur; depth++) {
          if (
            cur.classList &&
            (cur.classList.contains('max-w-2xl') ||
              (cur.classList.contains('flex-col') && cur.classList.contains('gap-4')))
          ) {
            return cur;
          }
          cur = cur.parentElement;
        }
      }
    }

    // Fallback anchor: heading "Appearance" paired with "Light Theme" or "Dark Theme"
    const h3s = document.querySelectorAll('h3');
    for (const h3 of h3s) {
      if ((h3.textContent || '').trim() !== 'Appearance') continue;
      let cur = h3.parentElement;
      for (let depth = 0; depth < 6 && cur; depth++) {
        if (cur.classList && cur.classList.contains('max-w-2xl')) {
          const text = cur.textContent || '';
          if (text.includes('Theme') && (text.includes('Light Theme') || text.includes('Dark Theme') || text.includes('Contrast'))) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
    }

    return null;
  }

  function createToggle(ariaLabel, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-checked', 'false');
    btn.setAttribute('aria-label', ariaLabel);
    btn.setAttribute(PANEL_ATTR, 'switch');

    const thumb = document.createElement('span');
    thumb.setAttribute(PANEL_ATTR, 'switch-thumb');
    btn.appendChild(thumb);

    btn.addEventListener('click', onClick);
    return btn;
  }

  function populatePresetSelect(selectEl, mode, selectedValue) {
    const presets = getPresetCatalog(mode);
    const keepLabel = mode === 'light' ? 'Current Light Preset' : 'Current Dark Preset';
    const options = [{ value: KEEP_PRESET, label: keepLabel }];
    for (const name of presets) {
      options.push({ value: name, label: name });
    }
    if (selectedValue && !options.some((o) => o.value === selectedValue)) {
      options.push({ value: selectedValue, label: selectedValue });
    }

    selectEl.textContent = '';
    for (const opt of options) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      if (opt.value === selectedValue) el.selected = true;
      selectEl.appendChild(el);
    }
  }

  function buildPanel() {
    const section = document.createElement('div');
    section.setAttribute(PANEL_ATTR, 'panel');
    section.className = 'space-y-2';

    // Header
    const header = document.createElement('div');
    header.setAttribute(PANEL_ATTR, 'header');

    const title = document.createElement('h3');
    title.setAttribute(PANEL_ATTR, 'title');
    title.textContent = 'Scheduled Theme';

    const badge = document.createElement('span');
    badge.setAttribute(PANEL_ATTR, 'badge');
    const dot = document.createElement('span');
    dot.setAttribute(PANEL_ATTR, 'dot');
    const badgeText = document.createElement('span');
    badge.appendChild(dot);
    badge.appendChild(badgeText);

    header.appendChild(title);
    header.appendChild(badge);
    section.appendChild(header);

    // Card
    const card = document.createElement('div');
    card.setAttribute(PANEL_ATTR, 'card');
    section.appendChild(card);

    // Row 1: Master Enable Switch
    const rEnable = document.createElement('div');
    rEnable.setAttribute(PANEL_ATTR, 'row');
    const rEnableL = document.createElement('div');
    rEnableL.setAttribute(PANEL_ATTR, 'label-col');
    const rEnableTitle = document.createElement('span');
    rEnableTitle.setAttribute(PANEL_ATTR, 'label');
    rEnableTitle.textContent = 'Automatic theme schedule';
    const rEnableDesc = document.createElement('span');
    rEnableDesc.setAttribute(PANEL_ATTR, 'desc');
    rEnableL.appendChild(rEnableTitle);
    rEnableL.appendChild(rEnableDesc);
    const rEnableC = document.createElement('div');
    rEnableC.setAttribute(PANEL_ATTR, 'control-col');
    const enableToggle = createToggle('Enable automatic theme schedule', () => {
      config.enabled = !config.enabled;
      if (config.enabled) clearPause(false);
      saveConfig();
      if (config.enabled) {
        checkSchedule('enable');
      } else {
        scheduleUiRefresh();
      }
    });
    rEnableC.appendChild(enableToggle);
    rEnable.appendChild(rEnableL);
    rEnable.appendChild(rEnableC);
    card.appendChild(rEnable);

    // Row 2: Schedule Times
    const rTime = document.createElement('div');
    rTime.setAttribute(PANEL_ATTR, 'row');
    const rTimeL = document.createElement('div');
    rTimeL.setAttribute(PANEL_ATTR, 'label-col');
    const rTimeTitle = document.createElement('span');
    rTimeTitle.setAttribute(PANEL_ATTR, 'label');
    rTimeTitle.textContent = 'Schedule';
    const rTimeDesc = document.createElement('span');
    rTimeDesc.setAttribute(PANEL_ATTR, 'desc');
    rTimeL.appendChild(rTimeTitle);
    rTimeL.appendChild(rTimeDesc);

    const rTimeC = document.createElement('div');
    rTimeC.setAttribute(PANEL_ATTR, 'control-col');

    const dayGroup = document.createElement('label');
    dayGroup.setAttribute(PANEL_ATTR, 'time-group');
    dayGroup.appendChild(document.createTextNode('Day'));
    const dayInput = document.createElement('input');
    dayInput.type = 'time';
    dayInput.setAttribute(PANEL_ATTR, 'time-input');
    dayInput.setAttribute('aria-label', 'Daytime start');
    dayGroup.appendChild(dayInput);

    const nightGroup = document.createElement('label');
    nightGroup.setAttribute(PANEL_ATTR, 'time-group');
    nightGroup.appendChild(document.createTextNode('Night'));
    const nightInput = document.createElement('input');
    nightInput.type = 'time';
    nightInput.setAttribute(PANEL_ATTR, 'time-input');
    nightInput.setAttribute('aria-label', 'Nighttime start');
    nightGroup.appendChild(nightInput);

    rTimeC.appendChild(dayGroup);
    rTimeC.appendChild(nightGroup);
    rTime.appendChild(rTimeL);
    rTime.appendChild(rTimeC);
    card.appendChild(rTime);

    // Row 3: Day Theme Preset
    const rDayPreset = document.createElement('div');
    rDayPreset.setAttribute(PANEL_ATTR, 'row');
    const rDayL = document.createElement('div');
    rDayL.setAttribute(PANEL_ATTR, 'label-col');
    const rDayTitle = document.createElement('span');
    rDayTitle.setAttribute(PANEL_ATTR, 'label');
    rDayTitle.textContent = 'Day theme (Light)';
    const rDayDesc = document.createElement('span');
    rDayDesc.setAttribute(PANEL_ATTR, 'desc');
    rDayDesc.textContent = 'Theme applied during daytime hours.';
    rDayL.appendChild(rDayTitle);
    rDayL.appendChild(rDayDesc);
    const rDayC = document.createElement('div');
    rDayC.setAttribute(PANEL_ATTR, 'control-col');
    const daySelect = document.createElement('select');
    daySelect.setAttribute(PANEL_ATTR, 'select');
    daySelect.setAttribute('aria-label', 'Day theme preset');
    rDayC.appendChild(daySelect);
    rDayPreset.appendChild(rDayL);
    rDayPreset.appendChild(rDayC);
    card.appendChild(rDayPreset);

    // Row 4: Night Theme Preset
    const rNightPreset = document.createElement('div');
    rNightPreset.setAttribute(PANEL_ATTR, 'row');
    const rNightL = document.createElement('div');
    rNightL.setAttribute(PANEL_ATTR, 'label-col');
    const rNightTitle = document.createElement('span');
    rNightTitle.setAttribute(PANEL_ATTR, 'label');
    rNightTitle.textContent = 'Night theme (Dark)';
    const rNightDesc = document.createElement('span');
    rNightDesc.setAttribute(PANEL_ATTR, 'desc');
    rNightDesc.textContent = 'Theme applied during nighttime hours.';
    rNightL.appendChild(rNightTitle);
    rNightL.appendChild(rNightDesc);
    const rNightC = document.createElement('div');
    rNightC.setAttribute(PANEL_ATTR, 'control-col');
    const nightSelect = document.createElement('select');
    nightSelect.setAttribute(PANEL_ATTR, 'select');
    nightSelect.setAttribute('aria-label', 'Night theme preset');
    rNightC.appendChild(nightSelect);
    rNightPreset.appendChild(rNightL);
    rNightPreset.appendChild(rNightC);
    card.appendChild(rNightPreset);

    // Row 5: Manual Override Protection
    const rOverride = document.createElement('div');
    rOverride.setAttribute(PANEL_ATTR, 'row');
    const rOverrideL = document.createElement('div');
    rOverrideL.setAttribute(PANEL_ATTR, 'label-col');
    const rOverrideTitle = document.createElement('span');
    rOverrideTitle.setAttribute(PANEL_ATTR, 'label');
    rOverrideTitle.textContent = 'Manual override protection';
    const rOverrideDesc = document.createElement('span');
    rOverrideDesc.setAttribute(PANEL_ATTR, 'desc');
    rOverrideDesc.textContent =
      'Pause auto-switching until the next scheduled time if you change the theme manually.';
    rOverrideL.appendChild(rOverrideTitle);
    rOverrideL.appendChild(rOverrideDesc);
    const rOverrideC = document.createElement('div');
    rOverrideC.setAttribute(PANEL_ATTR, 'control-col');
    const overrideToggle = createToggle('Enable manual override protection', () => {
      config.manualOverrideProtection = !config.manualOverrideProtection;
      if (!config.manualOverrideProtection) clearPause(false);
      saveConfig();
      if (!config.manualOverrideProtection && config.enabled) {
        checkSchedule('override-disabled');
      } else {
        scheduleUiRefresh();
      }
    });
    rOverrideC.appendChild(overrideToggle);
    rOverride.appendChild(rOverrideL);
    rOverride.appendChild(rOverrideC);
    card.appendChild(rOverride);

    // Optional Pause Banner
    const pauseBanner = document.createElement('div');
    pauseBanner.setAttribute(PANEL_ATTR, 'pause-banner');
    pauseBanner.style.display = 'none';
    const pauseText = document.createElement('span');
    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.setAttribute(PANEL_ATTR, 'btn');
    resumeBtn.setAttribute('data-variant', 'link');
    resumeBtn.textContent = 'Resume schedule';
    resumeBtn.addEventListener('click', () => {
      clearPause(true);
      checkSchedule('resume');
    });
    pauseBanner.appendChild(pauseText);
    pauseBanner.appendChild(resumeBtn);
    card.appendChild(pauseBanner);

    // Row 6: Quick Action (Switch Now)
    const rAction = document.createElement('div');
    rAction.setAttribute(PANEL_ATTR, 'row');
    const rActionL = document.createElement('div');
    rActionL.setAttribute(PANEL_ATTR, 'label-col');
    const rActionTitle = document.createElement('span');
    rActionTitle.setAttribute(PANEL_ATTR, 'label');
    rActionTitle.textContent = 'Quick switch';
    const rActionDesc = document.createElement('span');
    rActionDesc.setAttribute(PANEL_ATTR, 'desc');
    rActionL.appendChild(rActionTitle);
    rActionL.appendChild(rActionDesc);
    const rActionC = document.createElement('div');
    rActionC.setAttribute(PANEL_ATTR, 'control-col');
    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.setAttribute(PANEL_ATTR, 'btn');
    switchBtn.addEventListener('click', handleSwitchNow);
    rActionC.appendChild(switchBtn);
    rAction.appendChild(rActionL);
    rAction.appendChild(rActionC);
    card.appendChild(rAction);

    // Input event handlers
    dayInput.addEventListener('change', () => {
      if (isValidTimeStr(dayInput.value)) {
        config.dayStart = dayInput.value;
        clearPause(false);
        saveConfig();
        checkSchedule('time-change');
      }
    });

    nightInput.addEventListener('change', () => {
      if (isValidTimeStr(nightInput.value)) {
        config.nightStart = nightInput.value;
        clearPause(false);
        saveConfig();
        checkSchedule('time-change');
      }
    });

    daySelect.addEventListener('change', () => {
      config.dayPreset = daySelect.value || KEEP_PRESET;
      saveConfig();
      const sched = evaluateSchedule(new Date());
      if (config.enabled && !isPauseActive() && sched.slot === 'day') {
        applyThemeForSlot('day', 'preset-change');
      }
      scheduleUiRefresh();
    });

    nightSelect.addEventListener('change', () => {
      config.nightPreset = nightSelect.value || KEEP_PRESET;
      saveConfig();
      const sched = evaluateSchedule(new Date());
      if (config.enabled && !isPauseActive() && sched.slot === 'night') {
        applyThemeForSlot('night', 'preset-change');
      }
      scheduleUiRefresh();
    });

    // Attach update helper directly on element
    section._updateUi = () => {
      const now = new Date();
      const sched = evaluateSchedule(now);
      const paused = config.enabled && isPauseActive(now.getTime());
      const currentMode = getEffectiveCurrentMode();

      // Badge
      if (!config.enabled) {
        badge.setAttribute('data-state', 'disabled');
        badgeText.textContent = 'Disabled';
      } else if (paused) {
        badge.setAttribute('data-state', 'paused');
        badgeText.textContent = `Paused until ${config.pausedLabel || sched.nextTimeStr} (${config.pausedReason || 'manual override'})`;
      } else {
        badge.setAttribute('data-state', 'active');
        badgeText.textContent = `Active · ${sched.slot === 'day' ? 'Day' : 'Night'}`;
      }

      // Row 1 description & switch
      if (!config.enabled) {
        rEnableDesc.textContent = 'Only controls Antigravity theme. Windows system theme is never modified.';
      } else if (paused) {
        rEnableDesc.textContent = `Auto-switching resumes at ${config.pausedLabel || sched.nextTimeStr}.`;
      } else {
        rEnableDesc.textContent = `Next switch: ${sched.nextSlot === 'day' ? 'Day (Light)' : 'Night (Dark)'} at ${sched.nextTimeStr}.`;
      }
      enableToggle.setAttribute('aria-checked', String(Boolean(config.enabled)));

      // Row 2 times
      rTime.setAttribute('data-muted', String(!config.enabled));
      if (document.activeElement !== dayInput) dayInput.value = config.dayStart;
      if (document.activeElement !== nightInput) nightInput.value = config.nightStart;
      if (sched.sameTimeWarning) {
        rTimeDesc.textContent = '';
        const w = document.createElement('span');
        w.setAttribute(PANEL_ATTR, 'warn');
        w.textContent = 'Day and Night start times should be different.';
        rTimeDesc.appendChild(w);
      } else {
        rTimeDesc.textContent = `Day ${config.dayStart}–${config.nightStart} · Night ${config.nightStart}–${config.dayStart}`;
      }

      // Row 3 & 4 presets
      rDayPreset.setAttribute('data-muted', String(!config.enabled));
      rNightPreset.setAttribute('data-muted', String(!config.enabled));
      if (document.activeElement !== daySelect) {
        populatePresetSelect(daySelect, 'light', config.dayPreset);
      }
      if (document.activeElement !== nightSelect) {
        populatePresetSelect(nightSelect, 'dark', config.nightPreset);
      }

      // Row 5 override switch
      rOverride.setAttribute('data-muted', String(!config.enabled));
      overrideToggle.setAttribute('aria-checked', String(Boolean(config.manualOverrideProtection)));

      // Pause banner
      if (paused) {
        pauseBanner.style.display = 'flex';
        pauseText.textContent = `Paused until ${config.pausedLabel || sched.nextTimeStr} (${config.pausedReason || 'manual override'})`;
      } else {
        pauseBanner.style.display = 'none';
      }

      // Row 6 quick switch
      const nextFlipLabel = currentMode === 'dark' ? 'Switch to Day Now' : 'Switch to Night Now';
      switchBtn.textContent = nextFlipLabel;
      rActionDesc.textContent = `Currently using ${currentMode === 'dark' ? 'Dark' : 'Light'} mode. Flip immediately between your configured Day and Night themes.`;
    };

    return section;
  }

  function findInsertAnchor(container) {
    // Insert right before the "Advanced" collapsible block if present
    const children = Array.from(container.children);
    for (const child of children) {
      if (child.getAttribute?.(PANEL_ATTR) === 'panel') continue;
      const btn = child.querySelector?.('button');
      if (btn && (btn.textContent || '').trim() === 'Advanced') {
        return child;
      }
    }
    return null;
  }

  function mountOrUpdatePanel() {
    const container = findAppearanceContainer();
    const existingPanels = Array.from(document.querySelectorAll(`[${PANEL_ATTR}="panel"]`));

    if (!container) {
      // Remove any detached/stale panels when navigating away
      for (const el of existingPanels) {
        if (!el.isConnected) continue;
        el.remove();
      }
      return;
    }

    injectStyles();
    harvestDynamicPresetsFromPage(container);

    // Deduplicate: keep at most one panel inside the active Appearance container
    let panel = existingPanels.find((el) => el.parentElement === container) || null;
    for (const el of existingPanels) {
      if (el !== panel) el.remove();
    }

    if (!panel) {
      panel = buildPanel();
      const anchor = findInsertAnchor(container);
      if (anchor && anchor.parentElement === container) {
        container.insertBefore(panel, anchor);
      } else {
        container.appendChild(panel);
      }
    }

    if (typeof panel._updateUi === 'function') {
      panel._updateUi();
    }
  }

  function scheduleUiRefresh() {
    if (uiRenderQueued) return;
    uiRenderQueued = true;
    const run = () => {
      uiRenderQueued = false;
      mountOrUpdatePanel();
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(run);
    } else {
      setTimeout(run, 16);
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle & Bootstrap
  // ---------------------------------------------------------------------------
  function startDomObserver() {
    const target = document.body || document.documentElement;
    if (!target || typeof MutationObserver !== 'function') return;

    const observer = new MutationObserver((mutations) => {
      // Ignore mutations solely inside our own panel
      let relevant = false;
      for (const m of mutations) {
        const node = m.target;
        if (node && node.closest && node.closest(`[${PANEL_ATTR}="panel"]`)) {
          continue;
        }
        relevant = true;
        break;
      }
      if (relevant) {
        scheduleUiRefresh();
      }
    });

    observer.observe(target, { childList: true, subtree: true });
  }

  async function bootstrap() {
    await loadConfig();
    startDomObserver();
    scheduleUiRefresh();

    // Wait for React tree & SettingsSyncedStateProvider to mount
    let attempts = 0;
    const waitProviders = setInterval(() => {
      attempts++;
      if (ensureProviders()) {
        clearInterval(waitProviders);
        // Startup catch-up check (delayed slightly to let initial hydration settle)
        setTimeout(() => checkSchedule('startup'), 350);
        // Confirmation pass after server config hydration
        setTimeout(() => checkSchedule('startup-confirm'), 2200);
        scheduleUiRefresh();
      } else if (attempts >= 60) {
        clearInterval(waitProviders);
      }
    }, 250);

    // Periodic schedule ticker + sleep/wake drift catch-up
    setInterval(() => {
      const nowMs = Date.now();
      const wokeFromSleep = nowMs - lastTickMs > POLL_INTERVAL_MS * 2 + 5000;
      checkSchedule(wokeFromSleep ? 'wake' : 'tick');
    }, POLL_INTERVAL_MS);

    // Window focus & visibility catch-up
    window.addEventListener('focus', () => checkSchedule('focus'));
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        checkSchedule('visibility');
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void bootstrap(), { once: true });
  } else {
    void bootstrap();
  }
})();
