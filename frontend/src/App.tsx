import { useEffect, useState, type ReactNode } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import AuthPage from "./components/AuthPage";
import IssueBoard from "./components/IssueBoard";

function Protected({ children }: { children: ReactNode }) {
  return localStorage.getItem("access_token") ? <>{children}</> : <Navigate to="/login" replace />;
}

export default function App() {
  const [, setSessionVersion] = useState(0);
  const navigate = useNavigate();
  const refreshSession = () => setSessionVersion((version) => version + 1);

  useEffect(() => {
    function expireSession() {
      localStorage.removeItem("access_token");
      refreshSession();
      navigate("/login", { replace: true });
    }
    window.addEventListener("bugtracker:session-expired", expireSession);
    return () => window.removeEventListener("bugtracker:session-expired", expireSession);
  }, [navigate]);

  return (
    <Routes>
      <Route path="/login" element={<AuthPage onAuthenticated={refreshSession} />} />
      <Route
        path="/dashboard"
        element={
          <Protected>
            <IssueBoard view="dashboard" onLogout={refreshSession} />
          </Protected>
        }
      />
      <Route
        path="/issues"
        element={
          <Protected>
            <IssueBoard view="issues" onLogout={refreshSession} />
          </Protected>
        }
      />
      <Route
        path="/kanban"
        element={
          <Protected>
            <IssueBoard view="kanban" onLogout={refreshSession} />
          </Protected>
        }
      />
      <Route path="*" element={<Navigate to={localStorage.getItem("access_token") ? "/dashboard" : "/login"} replace />} />
    </Routes>
  );
}
