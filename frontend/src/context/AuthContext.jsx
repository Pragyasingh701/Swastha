import React, { createContext, useContext, useState, useEffect } from 'react';
import { authService } from '../api/auth';
import { skipNextReturnPath } from '../utils/returnPath';

const AuthContext = createContext(null);

const getInitialAuth = () => {
  try {
    const remember = localStorage.getItem('swastha_remember');
    const localToken = localStorage.getItem('swastha_token');
    const localUser = localStorage.getItem('swastha_user');
    const sessionToken = sessionStorage.getItem('swastha_token');
    const sessionUser = sessionStorage.getItem('swastha_user');

    if (remember === 'true' && localToken) {
      return {
        token: localToken,
        user: localUser ? JSON.parse(localUser) : null,
      };
    }
    if (sessionToken) {
      return {
        token: sessionToken,
        user: sessionUser ? JSON.parse(sessionUser) : null,
      };
    }
    if (localToken && remember !== 'false') {
      return {
        token: localToken,
        user: localUser ? JSON.parse(localUser) : null,
      };
    }
  } catch (e) {
    console.error('Error parsing initial auth state:', e);
  }
  return { token: null, user: null };
};

export const AuthProvider = ({ children }) => {
  const initialAuth = getInitialAuth();
  const [user, setUser] = useState(initialAuth.user);
  const [token, setToken] = useState(initialAuth.token);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [authReady, setAuthReady] = useState(false);

  const saveAuthSession = (newToken, newUser, remember = false) => {
    setToken(newToken);
    setUser(newUser);

    if (newToken && newUser) {
      if (remember) {
        localStorage.setItem('swastha_token', newToken);
        localStorage.setItem('swastha_user', JSON.stringify(newUser));
        localStorage.setItem('swastha_remember', 'true');
        sessionStorage.removeItem('swastha_token');
        sessionStorage.removeItem('swastha_user');
      } else {
        sessionStorage.setItem('swastha_token', newToken);
        sessionStorage.setItem('swastha_user', JSON.stringify(newUser));
        localStorage.setItem('swastha_remember', 'false');
        localStorage.removeItem('swastha_token');
        localStorage.removeItem('swastha_user');
      }
    } else {
      localStorage.removeItem('swastha_token');
      localStorage.removeItem('swastha_user');
      localStorage.removeItem('swastha_remember');
      sessionStorage.removeItem('swastha_token');
      sessionStorage.removeItem('swastha_user');
    }
  };

  // Any authenticated request the server rejects with 401 (token expired or
  // revoked, account gone) announces it (api/client.js); sign out so the route
  // guards send the user to login instead of every page showing empty data.
  useEffect(() => {
    const onSessionExpired = () => {
      saveAuthSession(null, null, false);
    };
    window.addEventListener('swastha:session-expired', onSessionExpired);
    return () => window.removeEventListener('swastha:session-expired', onSessionExpired);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!token) return;
    const isRemembered = localStorage.getItem('swastha_remember') === 'true';
    if (isRemembered) {
      if (token) localStorage.setItem('swastha_token', token);
      if (user) localStorage.setItem('swastha_user', JSON.stringify(user));
    } else {
      if (token) sessionStorage.setItem('swastha_token', token);
      if (user) sessionStorage.setItem('swastha_user', JSON.stringify(user));
    }
  }, [user, token]);

  useEffect(() => {
    let cancelled = false;

    async function hydrateProfileFromDatabase() {
      if (!token) {
        if (!cancelled) {
          setAuthReady(true);
        }
        return;
      }

      try {
        const result = await authService.getProfile(token);
        if (!cancelled && result?.user) {
          setUser(result.user);
        }
      } catch (err) {
        // 401/404 means this token's session is dead (invalid/expired, or
        // the user it points to no longer exists — e.g. a stale token left
        // over from before a DB migration) — clear it so the app doesn't
        // stay stuck sending a doomed token to every other endpoint (the
        // clinic check-in send-otp 401s that motivated this fix). Any other
        // failure (network error, backend unreachable) keeps the cached
        // local auth state, same as before.
        if (!cancelled && (err?.status === 401 || err?.status === 404)) {
          saveAuthSession(null, null, false);
        }
      } finally {
        if (!cancelled) {
          setAuthReady(true);
        }
      }
    }

    hydrateProfileFromDatabase();

    return () => {
      cancelled = true;
    };
  }, [token]);

  const login = async (email, password, remember = false) => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await authService.login(email, password);
      if (result.token && result.user) {
        saveAuthSession(result.token, result.user, remember);
      }
      return result;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const register = async (userData, remember = true) => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await authService.register(userData);
      if (result.token && result.user) {
        saveAuthSession(result.token, result.user, remember);
      }
      return result;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const finishGoogleAuth = async ({ code, redirectUri, mode = 'login', role }) => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await authService.exchangeGoogleCode({ code, redirectUri, mode, role });
      if (result.token && result.user) {
        saveAuthSession(result.token, result.user, true);
      }
      return result;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // `remember` decides where the session is kept (localStorage vs. the tab);
  // `longSession` asks the server for the longer "Remember me" login, and is
  // only true when the box was ticked on the login screen.
  const verifyOTP = async (email, otpCode, remember = true, longSession = false) => {
    setIsLoading(true);
    setError(null);
    try {
      const result = await authService.verifyOTP(email, otpCode, longSession);
      if (result.token && result.user) {
        saveAuthSession(result.token, result.user, remember);
      }
      return result;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const logout = () => {
    skipNextReturnPath();
    saveAuthSession(null, null, false);
  };

  const setUserRole = (role) => {
    const currentUser = user || (() => {
      try {
        return JSON.parse(localStorage.getItem('swastha_user') || sessionStorage.getItem('swastha_user') || 'null');
      } catch (e) {
        return null;
      }
    })();
    if (currentUser) {
      const updated = { ...currentUser, role, hasSelectedRole: !!currentUser.hasSelectedRole };
      setUser(updated);
    }
  };

  // Swap in a fresh token for the session that is already running (same user, same remember-me
  // choice), e.g. after a password change, which ends every token issued before it.
  const replaceToken = (newToken) => {
    if (!newToken) return;
    setToken(newToken);
    const holder = localStorage.getItem('swastha_token')
      ? localStorage
      : (sessionStorage.getItem('swastha_token') ? sessionStorage : null);
    holder?.setItem('swastha_token', newToken);
  };

  const updateProfile = async (profileData) => {
    setIsLoading(true);
    setError(null);
    try {
      const currentUser = user || (() => {
        try {
          return JSON.parse(localStorage.getItem('swastha_user') || sessionStorage.getItem('swastha_user') || 'null');
        } catch (e) {
          return null;
        }
      })();
      const payload = {
        email: currentUser?.email || profileData?.email,
        userId: currentUser?.id,
        ...profileData,
      };
      const result = await authService.updateProfile(payload, token);
      // Role selection changes the account's role, and the server hands back a
      // fresh token that carries it (the old one still says 'none').
      if (result?.token) {
        setToken(result.token);
      }
      if (result?.user) {
        setUser(result.user);
      } else {
        setUser((prev) => ({ ...(prev || currentUser || {}), ...profileData, hasSelectedRole: true }));
      }
      return result;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const sendOTP = async (email) => {
    try {
      return await authService.sendOTP(email);
    } catch (err) {
      setError(err.message);
      throw err;
    }
  };

  const uploadDocument = async (file) => {
    try {
      return await authService.uploadDocument(file, token);
    } catch (err) {
      setError(err.message);
      throw err;
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        isAuthenticated: !!token,
        authReady,
        isLoading,
        error,
        login,
        register,
        finishGoogleAuth,
        verifyOTP,
        sendOTP,
        logout,
        setUserRole,
        replaceToken,
        updateProfile,
        uploadDocument,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

