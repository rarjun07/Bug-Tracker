import { useState, type FormEvent } from "react";
import { CircleAlert, LoaderCircle, X } from "lucide-react";
import api, { apiErrorMessage, isAssigneeMembershipError } from "../api";
import type { Issue, IssuePriority, IssueStatus, IssueType, Project, ProjectMember } from "../types";

type Props = {
  issue: Issue;
  project: Project;
  members: ProjectMember[];
  membersStatus: "loading" | "loaded" | "error";
  membersError?: string;
  onRefreshMembers: (projectId: number) => void;
  onClose: () => void;
  onUpdated: (issue: Issue) => void;
};

export default function IssueEditForm({
  issue,
  project,
  members,
  membersStatus,
  membersError,
  onRefreshMembers,
  onClose,
  onUpdated,
}: Props) {
  const [title, setTitle] = useState(issue.title);
  const [description, setDescription] = useState(issue.description ?? "");
  const [issueType, setIssueType] = useState<IssueType>(issue.issue_type);
  const [status, setStatus] = useState<IssueStatus>(issue.status);
  const [priority, setPriority] = useState<IssuePriority>(issue.priority);
  const [assigneeId, setAssigneeId] = useState(issue.assignee_id?.toString() ?? "");
  const [assigneeTouched, setAssigneeTouched] = useState(false);
  const [assignmentValidationError, setAssignmentValidationError] = useState(false);
  const [assignmentRecoveryRequired, setAssignmentRecoveryRequired] = useState(false);
  const currentMembers = membersStatus === "loaded" ? members : [];
  const listedAssignee = currentMembers.some((member) => member.user_id === Number(assigneeId));
  const selectedAssigneeId = membersStatus === "loaded" && assigneeId && !listedAssignee
    ? ""
    : assigneeId;
  const hasUnverifiedAssignee = Boolean(selectedAssigneeId && !listedAssignee);
  const needsExplicitAssigneeChoice = assignmentRecoveryRequired && membersStatus === "loaded" && !assigneeTouched;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || busy) return;
    if (needsExplicitAssigneeChoice) return;
    if (membersStatus !== "loaded" && assigneeTouched && selectedAssigneeId) return;
    setError("");
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        title: trimmedTitle,
        description: description.trim() || null,
        issue_type: issueType,
        status,
        priority,
      };
      if (membersStatus === "loaded" || assigneeTouched) {
        payload.assignee_id = selectedAssigneeId ? Number(selectedAssigneeId) : null;
      }
      const { data } = await api.patch<Issue>(
        `/projects/${project.id}/issues/${issue.id}`,
        payload,
      );
      onUpdated(data);
    } catch (requestError) {
      if (isAssigneeMembershipError(requestError)) {
        setError("");
        setAssignmentValidationError(true);
        setAssignmentRecoveryRequired(true);
        setAssigneeTouched(false);
        onRefreshMembers(project.id);
      } else {
        setError(apiErrorMessage(requestError));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <section className="issue-modal" role="dialog" aria-modal="true" aria-labelledby="edit-issue-title">
        <header className="modal-header">
          <div><span className="eyebrow">{issue.issue_key} · EDIT ISSUE</span><h2 id="edit-issue-title">Update issue</h2><p>Changes are shared with everyone in {project.name}.</p></div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close" disabled={busy}><X size={19} /></button>
        </header>
        {error && <div className="notice notice-error modal-notice" role="alert"><CircleAlert size={16} />{error}</div>}
        {assignmentValidationError && <div className="notice notice-error modal-notice" role="alert"><CircleAlert size={16} /><span>The selected assignee may no longer be a member of this project. {membersStatus === "loading" ? "Refreshing the current project members…" : membersStatus === "error" ? `${membersError || "Members could not be refreshed."} Retry the member refresh, or choose Unassigned.` : "Choose a current member or intentionally select Unassigned, then save again."}{membersStatus === "error" && <button type="button" className="button button-secondary" onClick={() => onRefreshMembers(project.id)}>Retry member refresh</button>}</span></div>}
        <form onSubmit={submit} className="issue-form">
          <label className="field"><span>Issue title <b>*</b></span><input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} maxLength={200} required /></label>
          <label className="field"><span>Description <em>Optional</em></span><textarea value={description} onChange={(event) => setDescription(event.target.value)} maxLength={20000} rows={4} /></label>
          <div className="form-row">
            <label className="field"><span>Issue type</span><select value={issueType} onChange={(event) => setIssueType(event.target.value as IssueType)}><option value="bug">Bug</option><option value="task">Task</option><option value="feature">Feature request</option></select></label>
            <label className="field"><span>Status</span><select value={status} onChange={(event) => setStatus(event.target.value as IssueStatus)}><option value="todo">To do</option><option value="in_progress">In progress</option><option value="done">Done</option></select></label>
          </div>
          <div className="form-row">
            <label className="field"><span>Priority</span><select value={priority} onChange={(event) => setPriority(event.target.value as IssuePriority)}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="urgent">Urgent</option></select></label>
            <label className="field"><span>Assignee <em>Optional</em></span><select value={needsExplicitAssigneeChoice ? "__choose_assignee__" : selectedAssigneeId} onChange={(event) => { setAssigneeId(event.target.value); setAssigneeTouched(true); setAssignmentValidationError(false); setAssignmentRecoveryRequired(false); }}>
              {needsExplicitAssigneeChoice && <option value="__choose_assignee__" disabled>Choose a current member or Unassigned</option>}
              <option value="">Unassigned</option>
            {hasUnverifiedAssignee && <option value={selectedAssigneeId}>{membersStatus === "loading" ? "Previous selection · checking membership" : "Previous selection · membership unavailable"}</option>}
              {currentMembers.map((member) => <option value={member.user_id} key={member.user_id}>{member.username} · {member.role}</option>)}
            </select></label>
          </div>
          {membersStatus === "loading" && <p className="assignee-load-hint" role="status">Loading team members. No assignment change will be sent unless you change this field.</p>}
          {membersStatus === "error" && !assignmentValidationError && <p className="assignee-load-hint" role="alert">{membersError || "Team members could not be loaded."} No assignment change will be sent unless you change this field; the server validates selected assignees.<button type="button" className="button button-secondary" onClick={() => onRefreshMembers(project.id)}>Retry member refresh</button></p>}
          <div className="modal-actions"><button type="button" className="button button-secondary" onClick={onClose} disabled={busy}>Cancel</button><button type="submit" className="button button-primary" disabled={busy || !title.trim() || needsExplicitAssigneeChoice || (membersStatus !== "loaded" && assigneeTouched && Boolean(selectedAssigneeId))}>{busy ? <><LoaderCircle className="spin" size={16} /> Saving…</> : "Save changes"}</button></div>
        </form>
      </section>
    </div>
  );
}
