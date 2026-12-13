export const SETTINGS_STORAGE_KEY = "rovon.workspace.settings.v1";

export const SYSTEM_DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

/**
 * Inline blocking script executed in `<head>` before first paint to prevent a light-mode
 * flash (FOUC) when Dark or Sync-with-system (on a dark OS) is active.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var mode="system";try{var raw=window.localStorage.getItem(${JSON.stringify(SETTINGS_STORAGE_KEY)});if(raw){var parsed=JSON.parse(raw);if(parsed&&(parsed.themeMode==="light"||parsed.themeMode==="dark"||parsed.themeMode==="system")){mode=parsed.themeMode;}}}catch(_storageErr){}var prefersDark=typeof window.matchMedia==="function"&&window.matchMedia(${JSON.stringify(SYSTEM_DARK_MEDIA_QUERY)}).matches;var resolved=mode==="dark"||(mode==="system"&&prefersDark)?"dark":"light";var root=document.documentElement;root.classList.toggle("dark",resolved==="dark");root.dataset.theme=resolved;root.style.colorScheme=resolved;}catch(_e){}})();`;
