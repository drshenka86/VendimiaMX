import { createContext, useContext, useEffect, useState } from "react";
import {
  browserSessionPersistence,
  onAuthStateChanged,
  setPersistence,
  signInWithEmailAndPassword,
  signOut,
} from "firebase/auth";
import { auth } from "../firebase";

const AuthContext = createContext(null);
let sessionPersistencePromise;

function configureSessionPersistence() {
  if (!sessionPersistencePromise) {
    sessionPersistencePromise = setPersistence(auth, browserSessionPersistence).catch((error) => {
      sessionPersistencePromise = undefined;
      throw error;
    });
  }
  return sessionPersistencePromise;
}

export function AuthProvider({ children }) {
  const [currentUser, setCurrentUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [initializationAttempt, setInitializationAttempt] = useState(0);

  useEffect(() => {
    let mounted = true;
    let unsubscribe;

    async function initializeAuth() {
      try {
        await configureSessionPersistence();
        if (!mounted) return;
        unsubscribe = onAuthStateChanged(
          auth,
          (user) => {
            setCurrentUser(user);
            setAuthError("");
            setLoading(false);
          },
          (error) => {
            console.error("No se pudo observar el estado de autenticación:", error);
            if (mounted) {
              setCurrentUser(null);
              setAuthError("No se pudo verificar la sesión. Revisa tu conexión e inténtalo de nuevo.");
              setLoading(false);
            }
          },
        );
      } catch (error) {
        console.error("No se pudo configurar la sesión de autenticación:", error);
        if (mounted) {
          setAuthError("No se pudo configurar la sesión. Revisa la configuración del navegador e inténtalo de nuevo.");
          setLoading(false);
        }
      }
    }

    initializeAuth();
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [initializationAttempt]);

  function retryAuthInitialization() {
    setCurrentUser(null);
    setAuthError("");
    setLoading(true);
    setInitializationAttempt((attempt) => attempt + 1);
  }

  function login(email, password) {
    if (authError) return Promise.reject(new Error(authError));
    return signInWithEmailAndPassword(auth, email, password);
  }

  function logout() {
    return signOut(auth);
  }

  const value = { currentUser, login, logout, authError, retryAuthInitialization };

  return (
    <AuthContext.Provider value={value}>
      {loading ? <div className="business-loading" role="status">Cargando sesión...</div> : children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
