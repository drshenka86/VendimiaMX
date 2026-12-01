import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { doc, getDoc } from "firebase/firestore";
import { useAuth } from "../context/AuthContext";
import { db } from "../firebase";
import LoadError from "./LoadError";

export default function AdminRoute({ children }) {
  const { currentUser } = useAuth();
  const [check, setCheck] = useState({ uid: null, status: "checking" });
  const [attempt, setAttempt] = useState(0);
  const status = check.uid === currentUser?.uid ? check.status : "checking";

  useEffect(() => {
    let mounted = true;

    async function validateAdmin() {
      if (!currentUser) {
        if (mounted) setCheck({ uid: null, status: "denied" });
        return;
      }

      try {
        const snapshot = await getDoc(doc(db, "usuarios", currentUser.uid));
        const profile = snapshot.exists() ? snapshot.data() : null;
        const role = String(profile?.rol || "").trim().toLowerCase();
        const isActive = profile?.activo === true;

        if (mounted) {
          setCheck({
            uid: currentUser.uid,
            status: ["admin", "administrador"].includes(role) && isActive ? "authorized" : "denied",
          });
        }
      } catch (error) {
        console.error("No se pudo validar el acceso administrativo:", error);
        if (mounted) setCheck({ uid: currentUser.uid, status: "error" });
      }
    }

    validateAdmin();

    return () => {
      mounted = false;
    };
  }, [currentUser, attempt]);

  if (status === "checking") {
    return <div className="business-loading" role="status">Verificando permisos...</div>;
  }

  if (status === "error") {
    return (
      <main className="dashboard-main">
        <LoadError
          message="No se pudieron verificar tus permisos. Revisa tu conexión e inténtalo de nuevo."
          onRetry={() => {
            setCheck({ uid: currentUser?.uid || null, status: "checking" });
            setAttempt((currentAttempt) => currentAttempt + 1);
          }}
        />
      </main>
    );
  }

  return status === "authorized" ? children : <Navigate to="/" replace />;
}