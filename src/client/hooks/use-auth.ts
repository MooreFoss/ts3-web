import { useState, useEffect, useCallback } from "react";
import * as api from "@/lib/api";

export function useAuth() {
  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [authEnabled, setAuthEnabled] = useState(true);

  const checkStatus = useCallback(async () => {
    try {
      const status = await api.fetchAuthStatus();
      setAuthenticated(status.authenticated);
      setAuthEnabled(status.authEnabled);
    } catch {
      setAuthenticated(false);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    checkStatus();
  }, [checkStatus]);

  const signIn = useCallback(async (password: string, remember = true) => {
    await api.login(password, remember);
    setAuthenticated(true);
  }, []);

  const signOut = useCallback(async () => {
    await api.logout().catch(() => {});
    setAuthenticated(false);
  }, []);

  return { loading, authenticated, authEnabled, signIn, signOut };
}
