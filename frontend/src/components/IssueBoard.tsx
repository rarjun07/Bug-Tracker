import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import {
  Bug,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  CirclePlus,
  ClipboardList,
  FolderKanban,
  LogOut,
  Menu,
  MessageSquare,
  Pencil,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import api, { apiErrorMessage } from "../api";
import type { Issue, Project, ProjectIssueStats, ProjectMember } from "../types";
import DashboardOverview from "./DashboardOverview";
import IssueForm from "./IssueForm";
import IssueEditForm from "./IssueEditForm";
import KanbanBoard from "./KanbanBoard";
import IssueDiscussion from "./IssueDiscussion";

const ISSUE_PAGE_SIZE = 25;
type MembersLoadStatus = "loading" | "loaded" | "error";
type MembersState = {
  projectId: number | null;
  status: MembersLoadStatus;
  members: ProjectMember[];
  error: string;
};
type IssueDataState = {
  projectId: number | null;
  requestId: number;
  status: "idle" | "loading" | "loaded" | "error";
  issues: Issue[];
  totalIssues: number;
  stats: ProjectIssueStats | null;
  error: string;
};
type Props = { view: "dashboard" | "issues" | "kanban"; onLogout: () => void };

export default function IssueBoard({ view, onLogout }: Props) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<number | null>(() => Number(localStorage.getItem("active_project_id")) || null);
  const [issueData, setIssueData] = useState<IssueDataState>({
    projectId: null,
    requestId: 0,
    status: "idle",
    issues: [],
    totalIssues: 0,
    stats: null,
    error: "",
  });
  const [membersState, setMembersState] = useState<MembersState>({
    projectId: null,
    status: "loading",
    members: [],
    error: "",
  });
  const [currentUserId, setCurrentUserId] = useState<number | null>(null);
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [discussionIssue, setDiscussionIssue] = useState<Issue | null>(null);
  const [editingIssue, setEditingIssue] = useState<Issue | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [sort, setSort] = useState("newest");
  const [offset, setOffset] = useState(0);
  const [refreshKey, setRefreshKey] = useState(0);
  const [error, setError] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const navigate = useNavigate();
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const memberRequestSequence = useRef(0);
  const issueRequestSequence = useRef(0);
  const lastMembersEffectProjectId = useRef<number | null | undefined>(undefined);
  const activeProject = projects.find((project) => project.id === projectId) ?? null;
  const activeIssueData: IssueDataState = issueData.projectId === projectId
    ? issueData
    : { projectId, requestId: issueRequestSequence.current, status: projectId === null ? "idle" : "loading", issues: [], totalIssues: 0, stats: null, error: "" };
  const issues = activeIssueData.issues;
  const totalIssues = activeIssueData.stats?.total ?? activeIssueData.totalIssues;
  const loadingIssues = activeIssueData.status === "loading";
  const activeMembersState: MembersState = projectId === null
    ? { projectId: null, status: "loaded", members: [], error: "" }
    : membersState.projectId === projectId
      ? membersState
      : { projectId, status: "loading", members: [], error: "" };
  const members = activeMembersState.members;
  const membersStatus = activeMembersState.status;
  const currentMember = members.find((member) => member.user_id === currentUserId);
  const canEditIssues = currentMember?.role === "admin" || currentMember?.role === "developer";
  const canDeleteIssues = currentMember?.role === "admin";

  const loadProjectMembers = useCallback((requestedProjectId: number) => {
    if (activeProjectIdRef.current !== requestedProjectId) return;
    const requestId = ++memberRequestSequence.current;
    setMembersState({ projectId: requestedProjectId, status: "loading", members: [], error: "" });
    api.get<ProjectMember[]>(`/projects/${requestedProjectId}/members`)
      .then(({ data }) => {
        if (
          activeProjectIdRef.current !== requestedProjectId ||
          memberRequestSequence.current !== requestId
        ) return;
        setMembersState({ projectId: requestedProjectId, status: "loaded", members: data, error: "" });
      })
      .catch((requestError) => {
        if (
          activeProjectIdRef.current !== requestedProjectId ||
          memberRequestSequence.current !== requestId
        ) return;
        const message = apiErrorMessage(requestError);
        setMembersState({ projectId: requestedProjectId, status: "error", members: [], error: message });
        setError(message);
      });
  }, []);

  useEffect(() => {
    let alive = true;
    api.get<{ id: number }>("/auth/me")
      .then(({ data }) => alive && setCurrentUserId(data.id))
      .catch((requestError) => alive && setError(apiErrorMessage(requestError)));
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    let alive = true;
    api.get<Project[]>("/projects")
      .then(({ data }) => {
        if (!alive) return;
        setProjects(data);
        const savedId = Number(localStorage.getItem("active_project_id"));
        const selectedId = data.some((project) => project.id === savedId) ? savedId : data[0]?.id ?? null;
        setProjectId(selectedId);
        if (selectedId === null) localStorage.removeItem("active_project_id");
        else localStorage.setItem("active_project_id", String(selectedId));
      })
      .catch((requestError) => {
        if (alive) setError(apiErrorMessage(requestError));
      })
      .finally(() => alive && setLoadingProjects(false));
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (projectId === null) {
      if (lastMembersEffectProjectId.current === null) return;
      lastMembersEffectProjectId.current = null;
      memberRequestSequence.current += 1;
      setMembersState({ projectId: null, status: "loaded", members: [], error: "" });
      return;
    }
    if (lastMembersEffectProjectId.current === projectId) return;
    lastMembersEffectProjectId.current = projectId;
    loadProjectMembers(projectId);
  }, [projectId, loadProjectMembers]);

  useEffect(() => {
    if (projectId === null) {
      issueRequestSequence.current += 1;
      setIssueData({ projectId: null, requestId: issueRequestSequence.current, status: "idle", issues: [], totalIssues: 0, stats: null, error: "" });
      return;
    }
    let alive = true;
    const requestId = ++issueRequestSequence.current;
    const params: Record<string, string | number | boolean> = {
      limit: view === "kanban" || view === "dashboard" ? 100 : ISSUE_PAGE_SIZE,
      offset: view === "kanban" ? 0 : offset,
      sort,
    };
    if (view !== "dashboard") {
      if (search.trim()) params.search = search.trim();
      if (statusFilter) params.status = statusFilter;
      if (typeFilter) params.issue_type = typeFilter;
      if (priorityFilter) params.priority = priorityFilter;
      if (assigneeFilter === "unassigned") params.unassigned = true;
      else if (assigneeFilter) params.assignee_id = Number(assigneeFilter);
    }
    setIssueData({ projectId, requestId, status: "loading", issues: [], totalIssues: 0, stats: null, error: "" });
    setError("");
    const timer = window.setTimeout(() => {
      const issuesRequest = api.get<Issue[]>(`/projects/${projectId}/issues`, { params });
      const statsRequest = view === "dashboard"
        ? api.get<ProjectIssueStats>(`/projects/${projectId}/issues/stats`)
        : Promise.resolve(null);
      Promise.all([issuesRequest, statsRequest])
        .then(([{ data, headers }, statsResponse]) => {
          if (!alive || activeProjectIdRef.current !== projectId || issueRequestSequence.current !== requestId) return;
          if (view === "dashboard" && !statsResponse?.data) {
            throw new Error("Dashboard statistics could not be loaded. Please try again.");
          }
          setIssueData({
            projectId,
            requestId,
            status: "loaded",
            issues: data,
            totalIssues: Number(headers["x-total-count"] ?? data.length),
            stats: statsResponse?.data ?? null,
            error: "",
          });
        })
        .catch((requestError) => {
          if (!alive || activeProjectIdRef.current !== projectId || issueRequestSequence.current !== requestId) return;
          const message = apiErrorMessage(requestError);
          setIssueData({ projectId, requestId, status: "error", issues: [], totalIssues: 0, stats: null, error: message });
          if (view !== "dashboard") setError(message);
        })
    }, search.trim() && view !== "dashboard" ? 300 : 0);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [projectId, view, search, statusFilter, typeFilter, priorityFilter, assigneeFilter, sort, offset, refreshKey]);

  const statusCounts = activeIssueData.stats?.status_counts;
  const hasActiveFilters = Boolean(search.trim() || statusFilter || typeFilter || priorityFilter || assigneeFilter || sort !== "newest");

  function retryIssueLoad() {
    setError("");
    setRefreshKey((key) => key + 1);
  }

  function logout() {
    localStorage.removeItem("access_token");
    onLogout();
    navigate("/login");
  }

  function addIssue(issue: Issue) {
    setIssueData((existing) => ({ ...existing, issues: [issue, ...existing.issues] }));
    setOffset(0);
    setRefreshKey((key) => key + 1);
    setShowForm(false);
  }

  async function updateIssueStatus(issueId: number, status: Issue["status"]) {
    if (!canEditIssues) return;
    const previous = issues.find((issue) => issue.id === issueId);
    if (!previous || previous.status === status) return;
    setIssueData((existing) => ({ ...existing, issues: existing.issues.map((issue) => issue.id === issueId ? { ...issue, status } : issue) }));
    try {
      await api.patch(`/projects/${previous.project_id}/issues/${issueId}`, { status });
      setRefreshKey((key) => key + 1);
    } catch (requestError) {
      setIssueData((existing) => ({ ...existing, issues: existing.issues.map((issue) => issue.id === issueId && issue.status === status ? { ...issue, status: previous.status } : issue) }));
      throw requestError;
    }
  }

  function updateIssue(issue: Issue) {
    setIssueData((existing) => ({ ...existing, issues: existing.issues.map((item) => item.id === issue.id ? issue : item) }));
    setEditingIssue(null);
    setRefreshKey((key) => key + 1);
  }

  async function deleteIssue(issue: Issue) {
    if (!canDeleteIssues || !window.confirm(`Delete ${issue.issue_key} “${issue.title}”? This cannot be undone.`)) return;
    setError("");
    try {
      await api.delete(`/projects/${issue.project_id}/issues/${issue.id}`);
      setIssueData((existing) => ({ ...existing, totalIssues: Math.max(0, existing.totalIssues - 1) }));
      if (issues.length === 1 && offset > 0) setOffset(Math.max(0, offset - ISSUE_PAGE_SIZE));
      else setRefreshKey((key) => key + 1);
    } catch (requestError) {
      setError(apiErrorMessage(requestError));
    }
  }

  return (
    <div className="workspace-shell">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      {sidebarOpen && <button className="sidebar-scrim" aria-label="Close navigation" onClick={() => setSidebarOpen(false)} />}
      <aside className={`sidebar ${sidebarOpen ? "sidebar-open" : ""}`}>
        <div className="brand-lockup sidebar-brand">
          <span className="brand-mark"><Bug size={20} strokeWidth={2.4} /></span>
          <span>bugtracker</span>
        </div>
        <div className="workspace-switcher">
          <span className="workspace-avatar">{activeProject?.key.slice(0, 2) ?? "BT"}</span>
          <label className="workspace-select-wrap">
            <span className="workspace-label">WORKSPACE</span>
            <select aria-label="Choose project" value={projectId ?? ""} onChange={(event) => {
              const selectedId = Number(event.target.value) || null;
              if (selectedId !== projectId) {
                setEditingIssue(null);
                setDiscussionIssue(null);
              }
              setProjectId(selectedId);
              setOffset(0);
              if (selectedId === null) localStorage.removeItem("active_project_id");
              else localStorage.setItem("active_project_id", String(selectedId));
            }} disabled={!projects.length}>
              {projects.length === 0 ? <option value="">No project yet</option> : projects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}
            </select>
            <ChevronDown className="select-chevron" size={14} />
          </label>
        </div>
        <div className="nav-section-label">WORKSPACE</div>
        <nav className="side-nav" aria-label="Main navigation">
          <NavLink onClick={() => setSidebarOpen(false)} className={({ isActive }) => `nav-item ${isActive ? "nav-item-active" : ""}`} to="/dashboard"><FolderKanban size={17} /><span>Dashboard</span></NavLink>
          <NavLink onClick={() => setSidebarOpen(false)} className={({ isActive }) => `nav-item ${isActive ? "nav-item-active" : ""}`} to="/issues"><ClipboardList size={17} /><span>Issues</span><span className="nav-count">{totalIssues}</span></NavLink>
          <NavLink onClick={() => setSidebarOpen(false)} className={({ isActive }) => `nav-item ${isActive ? "nav-item-active" : ""}`} to="/kanban"><FolderKanban size={17} /><span>Kanban</span></NavLink>
        </nav>
        <div className="sidebar-bottom">
          <div className="sidebar-tip"><Sparkles size={16} /><span>Keep your team's next step in sight.</span></div>
          <button className="profile-button" onClick={logout}>
            <span className="profile-avatar">{currentMember?.username.slice(0, 1).toUpperCase() ?? "U"}</span>
            <span className="profile-meta"><strong>{currentMember?.username ?? "Your account"}</strong><small>{currentMember ? `${currentMember.role} · project role` : "Signed in"}</small></span>
            <LogOut size={16} />
          </button>
        </div>
      </aside>

      <main className="workspace-main" id="main-content" tabIndex={-1}>
        <header className="topbar">
          <button className="icon-button mobile-menu" aria-label="Open navigation" onClick={() => setSidebarOpen(true)}><Menu size={19} /></button>
          <div className="breadcrumb"><span>Workspace</span><span className="breadcrumb-separator">/</span><strong>{activeProject?.name ?? "Issues"}</strong></div>
          <div className="topbar-actions"><span className="sync-indicator"><span /> Connected</span><button className="top-logout" onClick={logout} aria-label="Sign out"><LogOut size={17} /></button></div>
        </header>

        <div className="page-content">
          <div className="page-heading-row">
            <div>
              <div className="eyebrow page-eyebrow">PROJECT TRACKER <span className="heading-dot">•</span> {activeProject?.key ?? "YOUR WORKSPACE"}</div>
              <h1>{view === "dashboard" ? "Project dashboard" : view === "kanban" ? "Kanban board" : "Issues"} <span className="heading-count">{totalIssues}</span></h1>
              <p className="page-subtitle">{view === "dashboard" ? "A clear view of your team's work and what's next." : view === "kanban" ? "See every issue and move work through the project." : "Keep the details clear and the work moving."}</p>
            </div>
            {canEditIssues && <button className="button button-primary create-button" disabled={!activeProject} onClick={() => setShowForm(true)}><CirclePlus size={17} /> New issue</button>}
          </div>

          {view === "dashboard" && activeIssueData.status === "loaded" && <div className="summary-grid">
            <div className="summary-card"><span className="summary-icon summary-icon-blue"><ClipboardList size={17} /></span><div><span>Total issues</span><strong>{totalIssues}</strong></div><span className="summary-caption">in this project</span></div>
            <div className="summary-card"><span className="summary-icon summary-icon-amber"><CircleDashed size={17} /></span><div><span>In progress</span><strong>{statusCounts?.in_progress ?? 0}</strong></div><span className="summary-caption">currently active</span></div>
            <div className="summary-card"><span className="summary-icon summary-icon-green"><CheckCircle2 size={17} /></span><div><span>Completed</span><strong>{statusCounts?.done ?? 0}</strong></div><span className="summary-caption">across the team</span></div>
          </div>}

          {error && <div className="notice notice-error page-notice"><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss error"><X size={16} /></button></div>}

          {view !== "dashboard" && activeProject && <div className="filter-toolbar" aria-label="Filter issues">
            <label className="search-box filter-search"><Search size={16} /><input value={search} onChange={(event) => { setSearch(event.target.value); setOffset(0); }} placeholder="Search key, title, description" aria-label="Search issues" /></label>
            <select aria-label="Filter by status" value={statusFilter} onChange={(event) => { setStatusFilter(event.target.value); setOffset(0); }}>
              <option value="">All statuses</option><option value="todo">To do</option><option value="in_progress">In progress</option><option value="done">Done</option>
            </select>
            <select aria-label="Filter by issue type" value={typeFilter} onChange={(event) => { setTypeFilter(event.target.value); setOffset(0); }}>
              <option value="">All types</option><option value="bug">Bug</option><option value="task">Task</option><option value="feature">Feature</option>
            </select>
            <select aria-label="Filter by priority" value={priorityFilter} onChange={(event) => { setPriorityFilter(event.target.value); setOffset(0); }}>
              <option value="">All priorities</option><option value="urgent">Urgent</option><option value="high">High</option><option value="medium">Medium</option><option value="low">Low</option>
            </select>
            <select aria-label="Filter by assignee" value={assigneeFilter} onChange={(event) => { setAssigneeFilter(event.target.value); setOffset(0); }}>
              <option value="">Anyone</option><option value="unassigned">Unassigned</option>{members.map((member) => <option value={member.user_id} key={member.user_id}>{member.username}</option>)}
            </select>
            <select aria-label="Sort issues" value={sort} onChange={(event) => { setSort(event.target.value); setOffset(0); }}>
              <option value="newest">Newest</option><option value="oldest">Oldest</option>
            </select>
            {hasActiveFilters && <button className="clear-filters" onClick={() => { setSearch(""); setStatusFilter(""); setTypeFilter(""); setPriorityFilter(""); setAssigneeFilter(""); setSort("newest"); setOffset(0); }}>Clear</button>}
          </div>}

          {view === "dashboard" && activeProject && !loadingProjects && activeIssueData.status === "loaded" && activeIssueData.stats ? (
            <DashboardOverview project={activeProject} issues={issues} members={members} totalIssues={totalIssues} statusCounts={activeIssueData.stats.status_counts} />
          ) : view === "dashboard" && loadingProjects ? (
            <section className="issues-panel"><div className="loading-state"><span className="loading-spinner" />Loading your dashboard…</div></section>
          ) : view === "dashboard" && !projects.length ? (
            <section className="issues-panel"><div className="empty-state"><span className="empty-icon"><FolderKanban size={22} /></span><h3>Create your first project</h3><p>Projects organize issues and teams. Create one from the API docs, then come back here.</p><a className="button button-secondary" href={`${import.meta.env.VITE_API_URL || "http://localhost:8000"}/docs`} target="_blank" rel="noreferrer">Open API docs</a></div></section>
          ) : view === "dashboard" && activeProject && activeIssueData.status === "error" ? (
            <section className="issues-panel"><div className="empty-state"><span className="empty-icon"><FolderKanban size={22} /></span><h3>Dashboard could not be loaded</h3><p>{activeIssueData.error}</p><button className="button button-secondary" onClick={retryIssueLoad}>Retry</button></div></section>
          ) : view === "dashboard" ? (
            <section className="issues-panel"><div className="loading-state"><span className="loading-spinner" />Loading project details…</div></section>
          ) : view === "kanban" ? (
            <>
              {totalIssues > 100 && <div className="kanban-result-limit">Showing the first 100 of {totalIssues} matching issues. Add filters to narrow the board.</div>}
              <KanbanBoard issues={issues} members={members} loading={loadingProjects || loadingIssues} canEdit={Boolean(canEditIssues)} onStatusChange={updateIssueStatus} onCreateIssue={() => setShowForm(true)} />
            </>
          ) : <section className="issues-panel">
            <div className="panel-header">
              <div><h2>Issues</h2><p>{activeProject ? `${totalIssues} matching ${totalIssues === 1 ? "issue" : "issues"} in ${activeProject.name}` : "Choose a project to get started"}</p></div>
            </div>

            {loadingProjects || loadingIssues ? (
              <div className="loading-state"><span className="loading-spinner" />Loading your issues…</div>
            ) : activeIssueData.status === "error" ? (
              <div className="empty-state"><h3>Issues could not be loaded</h3><p>{activeIssueData.error}</p><button className="button button-secondary" onClick={retryIssueLoad}>Retry</button></div>
            ) : !projects.length ? (
              <div className="empty-state">
                <span className="empty-icon"><FolderKanban size={22} /></span>
                <h3>Create your first project</h3>
                <p>Projects organize issues and teams. Create one from the API docs, then come back here.</p>
                <a className="button button-secondary" href={`${import.meta.env.VITE_API_URL || "http://localhost:8000"}/docs`} target="_blank" rel="noreferrer">Open API docs</a>
              </div>
            ) : !issues.length ? (
              <div className="empty-state">
                <span className="empty-icon"><ClipboardList size={22} /></span>
                <h3>{hasActiveFilters ? "No matching issues" : "A clean slate"}</h3>
                <p>{hasActiveFilters ? "Try changing or clearing your filters." : "Create the first issue for this project and give the work a clear starting point."}</p>
                {!hasActiveFilters && canEditIssues && <button className="button button-secondary" onClick={() => setShowForm(true)}><CirclePlus size={16} /> Create first issue</button>}
              </div>
            ) : (
              <div className="issue-table-wrap">
                <table className="issue-table">
                  <caption className="sr-only">Issues in {activeProject?.name ?? "the selected project"}</caption>
                  <thead><tr><th>Issue</th><th>Type</th><th>Status</th><th>Priority</th><th>Assignee</th><th>Discussion</th>{canEditIssues && <th>Actions</th>}</tr></thead>
                  <tbody>{issues.map((issue) => {
                    const assignee = members.find((member) => member.user_id === issue.assignee_id);
                    return <tr key={issue.id}>
                      <td><div className="issue-title-cell"><span className={`issue-type-mark type-${issue.issue_type}`}><Bug size={14} /></span><span><strong>{issue.title}</strong><small>{issue.issue_key}{issue.description ? ` · ${issue.description}` : ""}</small></span></div></td>
                      <td><span className="type-label">{issue.issue_type}</span></td>
                      <td><span className={`status-pill status-${issue.status}`}><i />{issue.status.replace("_", " ")}</span></td>
                      <td><span className={`priority-label priority-${issue.priority}`}><i />{issue.priority}</span></td>
                      <td>{assignee ? <span className="assignee-cell"><span className="mini-avatar">{assignee.username.slice(0, 1).toUpperCase()}</span>{assignee.username}</span> : <span className="unassigned">Unassigned</span>}</td>
                      <td><button className="discussion-open-button" onClick={() => setDiscussionIssue(issue)}><MessageSquare size={14} /> Open</button></td>
                      {canEditIssues && <td><div className="issue-row-actions"><button className="issue-row-action" aria-label={`Edit ${issue.issue_key}`} title="Edit issue" onClick={() => setEditingIssue(issue)}><Pencil size={14} /></button>{canDeleteIssues && <button className="issue-row-action issue-row-delete" aria-label={`Delete ${issue.issue_key}`} title="Delete issue" onClick={() => void deleteIssue(issue)}><Trash2 size={14} /></button>}</div></td>}
                    </tr>;
                  })}</tbody>
                </table>
              </div>
            )}
            {totalIssues > 0 && <div className="panel-footer"><span>Showing {offset + 1}–{Math.min(offset + ISSUE_PAGE_SIZE, totalIssues)} of {totalIssues} issues</span><div className="pagination-controls"><button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - ISSUE_PAGE_SIZE))}>Previous</button><span>{Math.floor(offset / ISSUE_PAGE_SIZE) + 1} / {Math.ceil(totalIssues / ISSUE_PAGE_SIZE)}</span><button disabled={offset + ISSUE_PAGE_SIZE >= totalIssues} onClick={() => setOffset(offset + ISSUE_PAGE_SIZE)}>Next</button></div><span className="footer-project"><span className="footer-project-dot" /> {activeProject?.key}</span></div>}
          </section>}
          <footer className="page-footer"><span>Built for thoughtful teamwork.</span><span>Bug Tracker <span className="footer-divider">·</span> Day 14</span></footer>
        </div>
      </main>

      {showForm && activeProject && <IssueForm project={activeProject} members={members} membersStatus={membersStatus} membersError={activeMembersState.error} onRefreshMembers={loadProjectMembers} onClose={() => setShowForm(false)} onCreated={addIssue} />}
      {editingIssue && activeProject && <IssueEditForm issue={editingIssue} project={activeProject} members={members} membersStatus={membersStatus} membersError={activeMembersState.error} onRefreshMembers={loadProjectMembers} onClose={() => setEditingIssue(null)} onUpdated={updateIssue} />}
      {discussionIssue && <IssueDiscussion issue={discussionIssue} canComment={Boolean(canEditIssues)} onClose={() => setDiscussionIssue(null)} />}
    </div>
  );
}
