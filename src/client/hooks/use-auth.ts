import { useState, useEffect, useCallback } from "react";
import type { UserPublic } from "@shared/types";
import * as api from "@/lib/api";

export function useAuth() {
  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [authEnabled, setAuthEnabled] = useState(true);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [user, setUser] = useState<UserPublic | null>(null);

  const checkStatus = useCallback(async () => {
    try {
      const status = await api.fetchAuthStatus();
      setAuthenticated(status.authenticated);
      setAuthEnabled(status.authEnabled);
      setMustChangePassword(status.mustChangePassword);
      setUser(status.user);
    } catch {
      setAuthenticated(false);
      setMustChangePassword(false);
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    checkStatus();
  }, [checkStatus]);

  const signIn = useCallback(async (username: string, password: string, remember = true) => {
    const res = await api.login(username, password, remember);
    setUser(res.user);
    setMustChangePassword(res.mustChangePassword);
    setAuthenticated(!res.mustChangePassword);
  }, []);

  const updatePassword = useCallback(
    async (payload: {
      currentPassword?: string;
      newPassword: string;
      logoutOtherDevices?: boolean;
    }) => {
      const res = await api.changePassword(payload);
      setUser(res.user);
      setMustChangePassword(false);
      setAuthenticated(true);
    },
    []
  );

  const signOut = useCallback(async () => {
    await api.logout().catch(() => {});
    setAuthenticated(false);
    setMustChangePassword(false);
    setUser(null);
  }, []);

  return {
    loading,
    authenticated,
    authEnabled,
    mustChangePassword,
    user,
    signIn,
    updatePassword,
    signOut,
  };
}
