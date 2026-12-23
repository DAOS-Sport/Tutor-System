import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { fetchCentralSession } from '../api/centralAuth.js';
import { USE_MOCK } from '../api/client';

const AuthContext = createContext(null);
const STORAGE_KEY = 'daos.admin.user';

function loadFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }) {
  const [user, setUserState] = useState(() => loadFromStorage());

  const setUser = (u) => {
    setUserState(u);
    if (u) localStorage.setItem(STORAGE_KEY, JSON.stringify(u));
    else localStorage.removeItem(STORAGE_KEY);
  };

  const logout = () => setUser(null);

  // 員工中央登入有啟用時，以伺服器回答的身分為準（蓋掉瀏覽器裡的舊登入）。
  useEffect(() => {
    if (USE_MOCK) return;
    fetchCentralSession().then(({ status, body }) => {
      if (!body?.centralLogin) return;
      if (status === 200) setUser(body.user);
      else if (status === 403 || (status === 401 && loadFromStorage()?.central)) setUser(null);
    });
  }, []);

  useEffect(() => {
    function onStorage(e) {
      if (e.key === STORAGE_KEY) setUserState(e.newValue ? JSON.parse(e.newValue) : null);
    }
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const value = useMemo(
    () => {
      // Task #90：venue_ids 為主，venue_id 是 read-only 第一筆 fallback
      const venueIds = Array.isArray(user?.venue_ids)
        ? user.venue_ids
        : (user?.venue_id ? [user.venue_id] : []);
      return {
        user,
        isAuthed: !!user,
        role: user?.role || null,
        isAdmin: user?.role === 'admin',
        isManager: user?.role === 'manager',
        isStaff: user?.role === 'staff',
        venueIds,
        setUser,
        logout,
      };
    },
    [user]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within <AuthProvider>');
  return ctx;
}
