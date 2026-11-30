import { useQuery } from '@tanstack/react-query';
import { Link, Navigate, Outlet } from '@tanstack/react-router';
import { profileQuery } from '../api/queries';
import '../settings/settings.css';

export function AdminLayout() {
  const { data: user } = useQuery(profileQuery);
  if (!user) return null;
  if (!user.is_admin) return <Navigate to="/mail" replace />;
  return (
    <>
      <header className="workspace-heading"><h1>Admin</h1></header>
      <nav className="account-nav" aria-label="Admin sections">
        <Link to="/admin" activeOptions={{ exact: true }}>Users</Link>
        <Link to="/admin/invites">Invites</Link>
        <Link to="/admin/general">General</Link>
        <Link to="/admin/storage">Storage</Link>
        <Link to="/admin/oidc">OIDC</Link>
      </nav>
      <div className="work-surface settings-surface account-page"><Outlet /></div>
    </>
  );
}
