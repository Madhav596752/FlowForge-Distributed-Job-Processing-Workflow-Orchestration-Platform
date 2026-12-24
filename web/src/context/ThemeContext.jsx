import { createContext, useContext, useEffect, useState } from 'react';

const ThemeContext = createContext({ theme: 'dark', toggleTheme: () => {} });

/** @param {{ children: React.ReactNode }} props */
export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(() => localStorage.getItem('flowforge.theme') || 'dark');

  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('no-theme-transition');
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    localStorage.setItem('flowforge.theme', theme);
    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => root.classList.remove('no-theme-transition'));
    });
    return () => cancelAnimationFrame(id);
  }, [theme]);

  const toggleTheme = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));

  return <ThemeContext.Provider value={{ theme, toggleTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}
