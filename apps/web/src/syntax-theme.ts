import { useSyncExternalStore } from 'react';
import { useColorTheme } from './color-theme.js';

type SyntaxThemePreference = 'interface' | 'dark' | 'light';
const syntaxThemeKey = 'rac.syntax-theme';

// accept only the maintained renderer choices
function readStoredSyntaxTheme(): SyntaxThemePreference {
  try {
    const value = localStorage.getItem(syntaxThemeKey);
    return value === 'dark' || value === 'light' ? value : 'interface';
  } catch { return 'interface'; }
}

// expose the effective preference for diagnostics and browser styling
function applySyntaxTheme(preference: SyntaxThemePreference): void {
  // server rendering has no browser preference surface
  if (typeof document === 'undefined') return;
  // absence retains the existing interface-following default
  if (preference === 'interface') delete document.documentElement.dataset.syntaxTheme;
  else document.documentElement.dataset.syntaxTheme = preference;
}

let current: SyntaxThemePreference | undefined;
const listeners = new Set<() => void>();

// notify every mounted syntax renderer
function notifySyntaxTheme(): void {
  listeners.forEach(listener => listener());
}

// read the browser-local syntax theme without changing the interface palette
function readSyntaxThemePreference(): SyntaxThemePreference {
  if (current === undefined) current = readStoredSyntaxTheme();
  return current;
}

// apply the retained preference before syntax renderers mount
export function applyStoredSyntaxTheme(): void {
  applySyntaxTheme(readSyntaxThemePreference());
}

// persist one explicit renderer choice while retaining the default by absence
export function setSyntaxThemePreference(preference: SyntaxThemePreference): SyntaxThemePreference {
  current = preference;
  try {
    // keep the default absent from storage
    if (preference === 'interface') localStorage.removeItem(syntaxThemeKey);
    else localStorage.setItem(syntaxThemeKey, preference);
  } catch { /* private-mode storage is non-fatal */ }
  applySyntaxTheme(preference);
  notifySyntaxTheme();
  return preference;
}

// subscribe one renderer or control to browser-local changes
function subscribeSyntaxTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// follow the same preference changing in another tab
if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    // ignore unrelated browser storage changes
    if (event.key !== null && event.key !== syntaxThemeKey) return;
    const next = readStoredSyntaxTheme();
    // avoid redundant renderer updates
    if (next === current) return;
    current = next;
    applySyntaxTheme(next);
    notifySyntaxTheme();
  });
}

// expose the explicit browser choice to controls
export function useSyntaxThemePreference(): SyntaxThemePreference {
  return useSyncExternalStore(subscribeSyntaxTheme, readSyntaxThemePreference, readSyntaxThemePreference);
}

// resolve a renderer theme without changing the rest of the interface
export function useSyntaxThemeType(): 'dark' | 'light' {
  const preference = useSyntaxThemePreference();
  const interfaceTheme = useColorTheme();
  return preference === 'interface' ? interfaceTheme === 'latte' ? 'light' : 'dark' : preference;
}
