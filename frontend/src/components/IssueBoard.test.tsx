import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import api from "../api";
import App from "../App";
import type { Issue, IssueComment, Project, ProjectIssueStats, ProjectMember } from "../types";
import IssueBoard from "./IssueBoard";
import IssueEditForm from "./IssueEditForm";

const apiMock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
}));

const queuedResponses = new Map<string, Promise<unknown>[]>();

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    default: apiMock,
    apiErrorMessage: (error: unknown) => error instanceof Error ? error.message : actual.apiErrorMessage(error),
  };
});

type ApiResponse<T> = { data: T; headers: Record<string, string> };

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const projectA: Project = {
  id: 1,
  name: "Project A",
  key: "PA",
  description: null,
  created_by_id: 1,
  created_at: "2026-01-01T00:00:00Z",
};

const projectB: Project = { ...projectA, id: 2, name: "Project B", key: "PB" };
const projectC: Project = { ...projectA, id: 3, name: "Project C", key: "PC" };

const adminMember: ProjectMember = {
  user_id: 1,
  username: "admin",
  email: "admin@example.test",
  role: "admin",
  joined_at: "2026-01-01T00:00:00Z",
};

function makeMember(userId: number, username: string, role: ProjectMember["role"] = "developer"): ProjectMember {
  return {
    user_id: userId,
    username,
    email: `${username}@example.test`,
    role,
    joined_at: "2026-01-01T00:00:00Z",
  };
}

function makeIssue(
  id: number,
  projectId: number,
  title: string,
  status: Issue["status"] = "todo",
  priority: Issue["priority"] = "medium",
): Issue {
  return {
    id,
    issue_key: `${projectId === 1 ? "PA" : projectId === 2 ? "PB" : "PC"}-${id}`,
    project_id: projectId,
    issue_number: id,
    title,
    description: null,
    issue_type: "bug",
    status,
    priority,
    reporter_id: 1,
    assignee_id: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  };
}

function makeStats(total: number, todo: number, inProgress: number, done: number): ProjectIssueStats {
  return { total, status_counts: { todo, in_progress: inProgress, done } };
}

function axios422(detail: string) {
  return { isAxiosError: true, response: { status: 422, data: { detail } } };
}

function response<T>(data: T, total = Array.isArray(data) ? data.length : 0): ApiResponse<T> {
  return { data, headers: { "x-total-count": String(total) } };
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function installApi(options?: {
  projects?: Project[];
  issuesByProject?: Record<number, Issue[]>;
  issueTotalsByProject?: Record<number, number>;
  statsByProject?: Record<number, ProjectIssueStats>;
  membersByProject?: Record<number, ProjectMember[][]>;
}) {
  queuedResponses.clear();
  const projects = options?.projects ?? [projectA, projectB, projectC];
  const issueSamples = options?.issuesByProject ?? { 1: [], 2: [], 3: [] };
  const issueTotals = options?.issueTotalsByProject ?? {};
  const stats = options?.statsByProject ?? {
    1: makeStats(0, 0, 0, 0),
    2: makeStats(0, 0, 0, 0),
    3: makeStats(0, 0, 0, 0),
  };
  const members = options?.membersByProject ?? {};
  const memberResponseIndexes = new Map<number, number>();

  apiMock.get.mockImplementation((url: string) => {
    const queued = queuedResponses.get(url);
    if (queued?.length) return queued.shift();
    if (url === "/auth/me") return Promise.resolve(response({ id: 1 }));
    if (url === "/projects") return Promise.resolve(response(projects));
    const membersMatch = url.match(/^\/projects\/(\d+)\/members$/);
    if (membersMatch) {
      const projectId = Number(membersMatch[1]);
      const index = memberResponseIndexes.get(projectId) ?? 0;
      memberResponseIndexes.set(projectId, index + 1);
      const projectResponses = members[projectId] ?? [];
      return Promise.resolve(response(projectResponses[index] ?? projectResponses.at(-1) ?? [adminMember]));
    }
    const statsMatch = url.match(/^\/projects\/(\d+)\/issues\/stats$/);
    if (statsMatch) return Promise.resolve(response(stats[Number(statsMatch[1])] ?? makeStats(0, 0, 0, 0)));
    if (/^\/projects\/\d+\/issues\/\d+\/comments$/.test(url)) return Promise.resolve(response([]));
    const issuesMatch = url.match(/^\/projects\/(\d+)\/issues$/);
    if (issuesMatch) {
      const projectId = Number(issuesMatch[1]);
      const projectIssues = issueSamples[projectId] ?? [];
      return Promise.resolve(response(projectIssues, issueTotals[projectId] ?? projectIssues.length));
    }
    throw new Error(`Unexpected GET ${url}`);
  });
  apiMock.post.mockImplementation(async () => response(makeIssue(90, 1, "Created issue")));
  apiMock.patch.mockImplementation(async (_url: string, payload: Partial<Issue>) => response({ ...makeIssue(1, 1, "Updated issue"), ...payload }));
  apiMock.delete.mockResolvedValue({ data: null, headers: {} });
}

function queueGet<T>(url: string, requests: Deferred<T>[]) {
  queuedResponses.set(url, [...(queuedResponses.get(url) ?? []), ...requests.map((item) => item.promise)]);
}

function renderBoard(view: "dashboard" | "issues" = "dashboard") {
  const path = view === "dashboard" ? "/dashboard" : "/issues";
  return render(
    <MemoryRouter initialEntries={[path]}>
      <IssueBoard view={view} onLogout={vi.fn()} />
    </MemoryRouter>,
  );
}

function renderRoutedApp(path: string) {
  localStorage.setItem("access_token", "test-session");
  return render(<MemoryRouter initialEntries={[path]}><App /></MemoryRouter>);
}

function summaryCardValue(label: string): string {
  const labelElement = screen.getAllByText(label, { exact: true })
    .find((element) => element.parentElement?.querySelector("strong"));
  return labelElement?.parentElement?.querySelector("strong")?.textContent ?? "";
}

function getCallCount(url: string): number {
  return (apiMock.get.mock.calls as unknown[][]).filter((call) => call[0] === url).length;
}

async function resolveDeferred<T>(item: Deferred<T>, value: T) {
  await act(async () => {
    item.resolve(value);
    await item.promise;
  });
}

function setInitialProject(projectId = 1) {
  window.localStorage.setItem("active_project_id", String(projectId));
}

beforeEach(() => {
  setInitialProject();
  installApi();
});

describe("dashboard route navigation", () => {
  it.each(["/issues", "/kanban"])("loads statistics on the first Dashboard click from %s", async (path) => {
    const stats = deferred<ApiResponse<ProjectIssueStats>>();
    queueGet("/projects/1/issues/stats", [stats]);
    renderRoutedApp(path);
    await screen.findByRole("heading", { level: 1, name: path === "/issues" ? /Issues/ : /Kanban board/ });
    await waitFor(() => expect(getCallCount("/projects/1/issues")).toBeGreaterThan(0));
    expect(getCallCount("/projects/1/issues/stats")).toBe(0);
    await userEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    expect(await screen.findByText("Loading project details…")).toBeInTheDocument();
    await waitFor(() => expect(getCallCount("/projects/1/issues/stats")).toBe(1));
    await resolveDeferred(stats, response(makeStats(12, 4, 5, 3)));
    expect(await screen.findByText("12 issues total")).toBeInTheDocument();
    expect(summaryCardValue("In progress")).toBe("5");
  });

  it("renders Dashboard when opened directly", async () => {
    renderRoutedApp("/dashboard");
    expect(await screen.findByText("0 issues total")).toBeInTheDocument();
  });

  it("offers retry after a statistics failure", async () => {
    const stats = deferred<ApiResponse<ProjectIssueStats>>();
    queueGet("/projects/1/issues/stats", [stats]);
    renderRoutedApp("/issues");
    await userEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    await waitFor(() => expect(getCallCount("/projects/1/issues/stats")).toBe(1));
    await act(async () => { stats.reject(new Error("Statistics unavailable")); await stats.promise.catch(() => {}); });
    expect(await screen.findByText("Dashboard could not be loaded")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("0 issues total")).toBeInTheDocument();
    expect(getCallCount("/projects/1/issues/stats")).toBe(2);
  });

  it("ignores a pending project's statistics after rapid navigation and switching", async () => {
    const oldStats = deferred<ApiResponse<ProjectIssueStats>>();
    installApi({ statsByProject: { 2: makeStats(7, 2, 3, 2) } });
    queueGet("/projects/1/issues/stats", [oldStats]);
    renderRoutedApp("/kanban");
    await userEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    await waitFor(() => expect(getCallCount("/projects/1/issues/stats")).toBe(1));
    await userEvent.selectOptions(await screen.findByLabelText("Choose project"), "2");
    await userEvent.click(screen.getByRole("link", { name: /Issues/ }));
    await userEvent.click(screen.getByRole("link", { name: "Dashboard" }));
    expect(await screen.findByText("7 issues total")).toBeInTheDocument();
    await resolveDeferred(oldStats, response(makeStats(99, 99, 0, 0)));
    expect(screen.getByText("7 issues total")).toBeInTheDocument();
    expect(screen.queryByText("99 issues total")).not.toBeInTheDocument();
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dashboard statistics", () => {
  it("renders complete API totals and status counts when the issue list is capped at 100", async () => {
    const sample = Array.from({ length: 100 }, (_, index) => makeIssue(
      index + 1,
      1,
      `Sample issue ${index + 1}`,
      index < 10 ? "todo" : index < 17 ? "in_progress" : "done",
      index === 0 ? "urgent" : "low",
    ));
    installApi({
      issuesByProject: { 1: sample, 2: [], 3: [] },
      issueTotalsByProject: { 1: 100, 2: 0, 3: 0 },
      statsByProject: { 1: makeStats(137, 10, 7, 120), 2: makeStats(0, 0, 0, 0), 3: makeStats(0, 0, 0, 0) },
    });
    renderBoard();

    await waitFor(() => expect(summaryCardValue("Total issues")).toBe("137"));
    expect(summaryCardValue("In progress")).toBe("7");
    expect(summaryCardValue("Completed")).toBe("120");
    expect(screen.getByRole("img", { name: "To do: 10 issues" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "In progress: 7 issues" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Done: 120 issues" })).toBeInTheDocument();
    expect(screen.getByText("Latest 100 issues")).toBeInTheDocument();
    expect(screen.getByText("Urgent").parentElement?.querySelector(".priority-bar"))
      .toHaveStyle({ width: "1%" });
    expect(screen.getByText("Low").parentElement?.querySelector(".priority-bar"))
      .toHaveStyle({ width: "99%" });
    expect(api.get).toHaveBeenCalledWith("/projects/1/issues", expect.objectContaining({ params: expect.objectContaining({ limit: 100 }) }));
    expect(api.get).toHaveBeenCalledWith("/projects/1/issues/stats");
    expect(summaryCardValue("Total issues")).toBe("137");
  });

  it("renders zero counts and empty-state copy for an empty project", async () => {
    installApi({
      statsByProject: { 1: makeStats(0, 0, 0, 0), 2: makeStats(0, 0, 0, 0), 3: makeStats(0, 0, 0, 0) },
    });
    renderBoard();

    expect(await screen.findByText("No issues yet. Create the first one to get work moving.")).toBeInTheDocument();
    expect(summaryCardValue("Total issues")).toBe("0");
    expect(screen.getByRole("img", { name: "To do: 0 issues" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "In progress: 0 issues" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Done: 0 issues" })).toBeInTheDocument();
    expect(screen.getByText("Urgent").parentElement?.parentElement?.querySelector(".priority-bar"))
      .toHaveStyle({ width: "0%" });
  });
});

describe("project switching and request ordering", () => {
  it("keeps the latest selected project when old project responses resolve after repeated switches", async () => {
    const aIssues = deferred<ApiResponse<Issue[]>>();
    const aStats = deferred<ApiResponse<ProjectIssueStats>>();
    const bIssues = deferred<ApiResponse<Issue[]>>();
    const bStats = deferred<ApiResponse<ProjectIssueStats>>();
    const cIssues = deferred<ApiResponse<Issue[]>>();
    const cStats = deferred<ApiResponse<ProjectIssueStats>>();
    installApi();
    queueGet("/projects/1/issues", [aIssues as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/1/issues/stats", [aStats as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/2/issues", [bIssues as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/2/issues/stats", [bStats as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/3/issues", [cIssues as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/3/issues/stats", [cStats as Deferred<ApiResponse<unknown>>]);
    const user = userEvent.setup();
    renderBoard();
    const projectPicker = await screen.findByRole("combobox", { name: "Choose project" });

    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/projects/1/issues", expect.any(Object)));
    await user.selectOptions(projectPicker, "2");
    expect(await screen.findByText("Loading project details…")).toBeInTheDocument();
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/projects/2/issues", expect.any(Object)));
    await user.selectOptions(projectPicker, "3");
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/projects/3/issues", expect.any(Object)));

    await resolveDeferred(cIssues, response([makeIssue(30, 3, "Project C current issue")], 3));
    await resolveDeferred(cStats, response(makeStats(3, 1, 1, 1)));
    expect(await screen.findByText("Project C current issue")).toBeInTheDocument();
    expect(summaryCardValue("Total issues")).toBe("3");
    expect(screen.getByText(/People working in Project C/)).toBeInTheDocument();

    await resolveDeferred(aIssues, response([makeIssue(10, 1, "Stale Project A issue")], 1));
    await resolveDeferred(aStats, response(makeStats(1, 1, 0, 0)));
    await resolveDeferred(bIssues, response([makeIssue(20, 2, "Stale Project B issue")], 2));
    await resolveDeferred(bStats, response(makeStats(2, 0, 2, 0)));

    expect(summaryCardValue("Total issues")).toBe("3");
    expect(screen.getByText("Project C current issue")).toBeInTheDocument();
    expect(screen.queryByText("Stale Project A issue")).not.toBeInTheDocument();
    expect(screen.queryByText("Stale Project B issue")).not.toBeInTheDocument();
  });

  it("does not let an older same-project success overwrite a newer result", async () => {
    const oldIssues = deferred<ApiResponse<Issue[]>>();
    const oldStats = deferred<ApiResponse<ProjectIssueStats>>();
    const newIssues = deferred<ApiResponse<Issue[]>>();
    const newStats = deferred<ApiResponse<ProjectIssueStats>>();
    installApi();
    queueGet("/projects/1/issues", [oldIssues as Deferred<ApiResponse<unknown>>, newIssues as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/1/issues/stats", [oldStats as Deferred<ApiResponse<unknown>>, newStats as Deferred<ApiResponse<unknown>>]);
    apiMock.post.mockResolvedValue(response(makeIssue(90, 1, "Created during refresh")));
    const user = userEvent.setup();
    renderBoard();
    await screen.findByRole("button", { name: /New issue/ });
    await user.click(screen.getByRole("button", { name: /New issue/ }));
    await user.type(screen.getByPlaceholderText("What needs attention?"), "Create a trigger issue");
    await user.click(screen.getByRole("button", { name: "Create issue" }));
    expect(api.post).toHaveBeenCalledWith("/projects/1/issues", expect.objectContaining({ title: "Create a trigger issue", assignee_id: null }));
    await waitFor(() => expect(getCallCount("/projects/1/issues")).toBe(2));

    await resolveDeferred(newIssues, response([makeIssue(2, 1, "Newest issue")], 2));
    await resolveDeferred(newStats, response(makeStats(2, 1, 0, 1)));
    expect(await screen.findByText("Newest issue")).toBeInTheDocument();

    await resolveDeferred(oldIssues, response([makeIssue(1, 1, "Older issue")], 1));
    await resolveDeferred(oldStats, response(makeStats(1, 1, 0, 0)));
    expect(summaryCardValue("Total issues")).toBe("2");
    expect(screen.getByText("Newest issue")).toBeInTheDocument();
    expect(screen.queryByText("Older issue")).not.toBeInTheDocument();
  });

  it("ignores a failed older same-project request after a newer response succeeds", async () => {
    const oldIssues = deferred<ApiResponse<Issue[]>>();
    const oldStats = deferred<ApiResponse<ProjectIssueStats>>();
    const newIssues = deferred<ApiResponse<Issue[]>>();
    const newStats = deferred<ApiResponse<ProjectIssueStats>>();
    installApi();
    queueGet("/projects/1/issues", [oldIssues as Deferred<ApiResponse<unknown>>, newIssues as Deferred<ApiResponse<unknown>>]);
    queueGet("/projects/1/issues/stats", [oldStats as Deferred<ApiResponse<unknown>>, newStats as Deferred<ApiResponse<unknown>>]);
    apiMock.post.mockResolvedValue(response(makeIssue(90, 1, "Created during retry")));
    const user = userEvent.setup();
    renderBoard();
    await screen.findByRole("button", { name: /New issue/ });
    await user.click(screen.getByRole("button", { name: /New issue/ }));
    await user.type(screen.getByPlaceholderText("What needs attention?"), "Create another issue");
    await user.click(screen.getByRole("button", { name: "Create issue" }));
    await waitFor(() => expect(getCallCount("/projects/1/issues")).toBe(2));

    await resolveDeferred(newIssues, response([makeIssue(2, 1, "New successful data")], 2));
    await resolveDeferred(newStats, response(makeStats(2, 0, 1, 1)));
    expect(await screen.findByText("New successful data")).toBeInTheDocument();
    await resolveDeferred(oldIssues, response([], 0));
    await act(async () => {
      oldStats.reject(new Error("Late old request failed"));
      await oldStats.promise.catch(() => undefined);
    });

    expect(screen.queryByText("Dashboard could not be loaded")).not.toBeInTheDocument();
    expect(summaryCardValue("Total issues")).toBe("2");
    expect(screen.getByText("New successful data")).toBeInTheDocument();
  });
});

describe("dashboard loading, failures, and retry", () => {
  it("shows initial loading, reports a statistics failure, and retries the active project", async () => {
    const projectsRequest = deferred<ApiResponse<Project[]>>();
    let statsCalls = 0;
    setInitialProject(2);
    installApi();
    apiMock.get.mockImplementation((url: string) => {
      if (url === "/projects") return projectsRequest.promise;
      if (url === "/auth/me") return Promise.resolve(response({ id: 1 }));
      if (/\/members$/.test(url)) return Promise.resolve(response([adminMember]));
      if (url === "/projects/2/issues") return Promise.resolve(response([], 0));
      if (url === "/projects/2/issues/stats") {
        statsCalls += 1;
        return statsCalls === 1
          ? Promise.reject(new Error("Statistics service unavailable"))
          : Promise.resolve(response(makeStats(0, 0, 0, 0)));
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    const user = userEvent.setup();
    renderBoard();

    expect(await screen.findByText("Loading your dashboard…")).toBeInTheDocument();
    await resolveDeferred(projectsRequest, response([projectA, projectB, projectC]));
    expect(await screen.findByText("Dashboard could not be loaded")).toBeInTheDocument();
    expect(screen.getByText("Statistics service unavailable")).toBeInTheDocument();
    expect(screen.queryByText("No issues yet. Create the first one to get work moving.")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No issues yet. Create the first one to get work moving.")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/projects/2/issues/stats");
    expect(statsCalls).toBe(2);
    expect(summaryCardValue("Total issues")).toBe("0");
  });
});

describe("issue workflow regressions", () => {
  it("keeps server-side status filters connected to the issue list API", async () => {
    installApi({ issuesByProject: { 1: [makeIssue(1, 1, "Done issue", "done")], 2: [], 3: [] } });
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Done issue");
    await user.selectOptions(screen.getByRole("combobox", { name: "Filter by status" }), "done");

    await waitFor(() => {
      expect(api.get).toHaveBeenLastCalledWith(
        "/projects/1/issues",
        expect.objectContaining({ params: expect.objectContaining({ status: "done" }) }),
      );
    });
  });

  it("keeps editing and deletion wired to their existing API methods", async () => {
    const issue = makeIssue(1, 1, "Original title");
    installApi({ issuesByProject: { 1: [issue], 2: [], 3: [] }, statsByProject: { 1: makeStats(1, 1, 0, 0), 2: makeStats(0, 0, 0, 0), 3: makeStats(0, 0, 0, 0) } });
    apiMock.patch.mockResolvedValue(response({ ...issue, title: "Renamed title" }));
    apiMock.delete.mockResolvedValue({ data: null, headers: {} });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Original title");

    await user.click(screen.getByRole("button", { name: "Edit PA-1" }));
    await user.clear(screen.getByLabelText(/Issue title/));
    await user.type(screen.getByLabelText(/Issue title/), "Renamed title");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith("/projects/1/issues/1", expect.objectContaining({ title: "Renamed title" })));

    await user.click(await screen.findByRole("button", { name: "Delete PA-1" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/projects/1/issues/1"));
  });

  it("closes the Project A editor when switching to Project B with a matching issue ID", async () => {
    const issueA = makeIssue(1, 1, "Project A issue");
    const issueB = makeIssue(1, 2, "Project B issue");
    installApi({ issuesByProject: { 1: [issueA], 2: [issueB], 3: [] } });
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Project A issue");
    await user.click(screen.getByRole("button", { name: "Edit PA-1" }));
    expect(screen.getByRole("dialog", { name: "Update issue" })).toBeInTheDocument();

    await user.selectOptions(screen.getByRole("combobox", { name: "Choose project" }), "2");

    expect(screen.queryByRole("dialog", { name: "Update issue" })).not.toBeInTheDocument();
    expect(await screen.findByText("Project B issue")).toBeInTheDocument();
    expect(api.patch).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalledWith("/projects/2/issues/1", expect.anything());
  });

  it("closes the Project A discussion on project switch and preserves normal same-project commenting", async () => {
    const issueA = makeIssue(1, 1, "Project A issue");
    const issueB = makeIssue(1, 2, "Project B issue");
    const savedComment: IssueComment = {
      id: 10,
      issue_id: 1,
      author_id: 1,
      author_username: "admin",
      parent_id: null,
      content: "A project A update",
      created_at: "2026-01-01T00:00:00Z",
    };
    installApi({ issuesByProject: { 1: [issueA], 2: [issueB], 3: [] } });
    apiMock.post.mockResolvedValue(response(savedComment));
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Project A issue");
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(await screen.findByRole("dialog", { name: "Project A issue" })).toBeInTheDocument();

    await user.type(screen.getByRole("textbox", { name: "Write a comment" }), "A project A update");
    await user.click(screen.getByRole("button", { name: "Send comment" }));
    expect(await screen.findByText("A project A update")).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/projects/1/issues/1/comments", {
      content: "A project A update",
      parent_id: null,
    });

    await user.selectOptions(screen.getByRole("combobox", { name: "Choose project" }), "2");

    expect(screen.queryByRole("dialog", { name: "Project A issue" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Write a comment" })).not.toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Project B issue")).toBeInTheDocument();
  });

  it("preserves an existing assignee when editing unrelated fields while members are loading", async () => {
    const assignedIssue = { ...makeIssue(1, 1, "Assigned issue"), assignee_id: 7 };
    const user = userEvent.setup();
    render(
      <IssueEditForm
        issue={assignedIssue}
        project={projectA}
        members={[]}
        membersStatus="loading"
        onRefreshMembers={vi.fn()}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    await user.clear(screen.getByLabelText(/Issue title/));
    await user.type(screen.getByLabelText(/Issue title/), "Updated without assignment change");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalled());
    const payload = vi.mocked(api.patch).mock.calls[0][1] as Record<string, unknown>;
    expect(payload.title).toBe("Updated without assignment change");
    expect(payload).not.toHaveProperty("assignee_id");
  });

  it("refreshes membership after the exact stale-assignee 422 and lets the user choose a current member", async () => {
    const formerMember = makeMember(7, "former-member");
    const currentMember = makeMember(8, "current-member");
    const issue = { ...makeIssue(1, 1, "Assigned issue"), assignee_id: formerMember.user_id };
    installApi({
      issuesByProject: { 1: [issue], 2: [], 3: [] },
      statsByProject: { 1: makeStats(1, 1, 0, 0), 2: makeStats(0, 0, 0, 0), 3: makeStats(0, 0, 0, 0) },
      membersByProject: { 1: [[adminMember, formerMember], [adminMember, currentMember]] },
    });
    apiMock.patch.mockRejectedValueOnce(axios422("Assignee must be a member of this project"));
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Assigned issue");
    await user.click(screen.getByRole("button", { name: "Edit PA-1" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText(/selected assignee may no longer be a member/)).toBeInTheDocument();
    await waitFor(() => expect(getCallCount("/projects/1/members")).toBe(2));
    const assigneeSelect = screen.getByRole("combobox", { name: /Assignee/ });
    await waitFor(() => expect(assigneeSelect).toHaveValue("__choose_assignee__"));
    expect(screen.getByRole("option", { name: "current-member · developer" })).toBeInTheDocument();

    await user.selectOptions(assigneeSelect, "8");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch).toHaveBeenLastCalledWith("/projects/1/issues/1", expect.objectContaining({ assignee_id: 8 }));
  });

  it("allows intentional Unassigned recovery after the stale-assignee membership refresh", async () => {
    const formerMember = makeMember(7, "former-member");
    const issue = { ...makeIssue(1, 1, "Assigned issue"), assignee_id: formerMember.user_id };
    installApi({
      issuesByProject: { 1: [issue], 2: [], 3: [] },
      statsByProject: { 1: makeStats(1, 1, 0, 0), 2: makeStats(0, 0, 0, 0), 3: makeStats(0, 0, 0, 0) },
      membersByProject: { 1: [[adminMember, formerMember], [adminMember, makeMember(8, "current-member")]] },
    });
    apiMock.patch.mockRejectedValueOnce(axios422("Assignee must be a member of this project"));
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Assigned issue");
    await user.click(screen.getByRole("button", { name: "Edit PA-1" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/selected assignee may no longer be a member/);

    const assigneeSelect = screen.getByRole("combobox", { name: /Assignee/ });
    await waitFor(() => expect(assigneeSelect).toHaveValue("__choose_assignee__"));
    await user.selectOptions(assigneeSelect, "");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2));
    expect(api.patch).toHaveBeenLastCalledWith("/projects/1/issues/1", expect.objectContaining({ assignee_id: null }));
  });

  it("keeps unrelated 422 errors on the ordinary error path without refreshing membership", async () => {
    const member = makeMember(7, "member");
    const issue = { ...makeIssue(1, 1, "Assigned issue"), assignee_id: member.user_id };
    installApi({
      issuesByProject: { 1: [issue], 2: [], 3: [] },
      membersByProject: { 1: [[adminMember, member]] },
    });
    apiMock.patch.mockRejectedValueOnce(axios422("Title must be unique"));
    const user = userEvent.setup();
    renderBoard("issues");
    await screen.findByText("Assigned issue");
    await user.click(screen.getByRole("button", { name: "Edit PA-1" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("Title must be unique")).toBeInTheDocument();
    expect(screen.queryByText(/selected assignee may no longer be a member/)).not.toBeInTheDocument();
    expect(getCallCount("/projects/1/members")).toBe(1);
  });
});
