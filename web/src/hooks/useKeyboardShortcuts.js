import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';

const GO_ROUTES = {
  o: '/',
  j: '/jobs',
  f: '/workflows',
  s: '/schedules',
  d: '/dlq',
  w: '/workers',
  k: '/settings',
};

/**
 * Checks whether keyboard shortcuts should be ignored because an editable element is focused.
 * @param {EventTarget | null} target
 */
function isEditableTarget(target) {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Global Linear-style keyboard shortcuts (`g` + key navigation, `c` create job, `t` theme, `?` help, `Escape`).
 * @param {{
 *   onOpenSubmit: () => void,
 *   onToggleHelp: () => void,
 *   onToggleTheme: () => void,
 *   onEscape: () => void,
 * }} handlers
 */
export function useKeyboardShortcuts({ onOpenSubmit, onToggleHelp, onToggleTheme, onEscape }) {
  const navigate = useNavigate();
  const pendingG = useRef(false);
  const timerRef = useRef(/** @type {ReturnType<typeof setTimeout> | null} */ (null));

  useEffect(() => {
    /** @param {KeyboardEvent} e */
    function onKeyDown(e) {
      if (e.key === 'Escape') {
        pendingG.current = false;
        onEscape();
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) {
        return;
      }

      const key = e.key.toLowerCase();

      if (pendingG.current) {
        pendingG.current = false;
        if (timerRef.current) clearTimeout(timerRef.current);
        const route = GO_ROUTES[key];
        if (route) {
          e.preventDefault();
          navigate(route);
        }
        return;
      }

      if (key === 'g') {
        pendingG.current = true;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          pendingG.current = false;
        }, 900);
        return;
      }

      if (e.key === '?') {
        e.preventDefault();
        onToggleHelp();
        return;
      }

      if (key === 'c') {
        e.preventDefault();
        onOpenSubmit();
        return;
      }

      if (key === 't') {
        e.preventDefault();
        onToggleTheme();
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [navigate, onOpenSubmit, onToggleHelp, onToggleTheme, onEscape]);
}
