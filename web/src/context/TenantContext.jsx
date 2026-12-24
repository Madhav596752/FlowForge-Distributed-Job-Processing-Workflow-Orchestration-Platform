import { createContext, useContext, useState } from 'react';
import {
  loadActiveProfileId,
  loadTenantProfiles,
  saveActiveProfileId,
  saveTenantProfiles,
} from '../lib/api-client.js';

const TenantContext = createContext(null);

/** @param {{ children: React.ReactNode }} props */
export function TenantProvider({ children }) {
  const [profiles, setProfiles] = useState(loadTenantProfiles);
  const [activeId, setActiveId] = useState(loadActiveProfileId);

  const activeProfile = profiles.find((p) => p.id === activeId) ?? profiles[0] ?? { id: 'default', label: 'default', apiKey: '' };

  /** @param {string} id */
  const selectProfile = (id) => {
    setActiveId(id);
    saveActiveProfileId(id);
  };

  /**
   * Add or update a tenant API key profile.
   * @param {{ id?: string, label: string, apiKey: string }} input
   */
  const upsertProfile = (input) => {
    const id = input.id || input.label.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || `t-${Date.now()}`;
    const next = profiles.some((p) => p.id === id)
      ? profiles.map((p) => (p.id === id ? { ...p, label: input.label, apiKey: input.apiKey } : p))
      : [...profiles, { id, label: input.label, apiKey: input.apiKey }];
    setProfiles(next);
    saveTenantProfiles(next);
    selectProfile(id);
  };

  return (
    <TenantContext.Provider value={{ profiles, activeProfile, selectProfile, upsertProfile }}>
      {children}
    </TenantContext.Provider>
  );
}

export function useTenant() {
  const ctx = useContext(TenantContext);
  if (!ctx) throw new Error('useTenant must be used inside TenantProvider');
  return ctx;
}
