import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import api from "./api";
import App from "./App";

type MockReply = { status: number; data: unknown };
type MockHandler = (config: InternalAxiosRequestConfig) => MockReply;

const originalAdapter = api.defaults.adapter;

function useMockAdapter(handler: MockHandler, calls: InternalAxiosRequestConfig[] = []) {
  const adapter: AxiosAdapter = async (config) => {
    calls.push(config);
    const reply = handler(config);
    const response: AxiosResponse = {
      data: reply.data,
      status: reply.status,
      statusText: reply.status === 200 ? "OK" : "Mock response",
      headers: {},
      config,
    };
    if (reply.status >= 400) {
      throw Object.assign(new Error(`Request failed with status code ${reply.status}`), {
        isAxiosError: true,
        config,
        response,
      });
    }
    return response;
  };
  api.defaults.adapter = adapter;
  return calls;
}

function renderApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

afterEach(() => {
  api.defaults.adapter = originalAdapter;
});

describe("centralized authentication session handling", () => {
  it("clears an expired token, resets protected state, redirects once, and permits login again", async () => {
    const calls: InternalAxiosRequestConfig[] = [];
    let sessionExpired = false;
    useMockAdapter((config) => {
      if (config.url === "/auth/token") {
        return { status: 200, data: { access_token: "fresh-token", token_type: "bearer" } };
      }
      if (config.url === "/auth/me") {
        return sessionExpired
          ? { status: 200, data: { id: 1 } }
          : { status: 401, data: { detail: "Could not validate credentials" } };
      }
      if (config.url === "/projects") return { status: 200, data: [] };
      return { status: 401, data: { detail: "Could not validate credentials" } };
    }, calls);
    window.localStorage.setItem("access_token", "expired-token");
    let expirationEvents = 0;
    window.addEventListener("bugtracker:session-expired", () => { expirationEvents += 1; });

    renderApp("/dashboard");

    expect(await screen.findByRole("heading", { name: "Sign in to your workspace" })).toBeInTheDocument();
    expect(window.localStorage.getItem("access_token")).toBeNull();
    expect(calls.filter((config) => config.url !== "/auth/token").length).toBeGreaterThan(1);
    expect(expirationEvents).toBe(1);

    sessionExpired = true;
    await userEvent.type(screen.getByLabelText("Username or email"), "arjun@example.test");
    await userEvent.type(screen.getByLabelText("Password"), "valid-password");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => expect(window.localStorage.getItem("access_token")).toBe("fresh-token"));
    expect(await screen.findByText("Create your first project")).toBeInTheDocument();
  });

  it.each([403, 422])("does not clear a valid session for HTTP %i", async (status) => {
    useMockAdapter(() => ({ status, data: { detail: "Request rejected" } }));
    window.localStorage.setItem("access_token", `valid-token-${status}`);
    const expirationListener = vi.fn();
    window.addEventListener("bugtracker:session-expired", expirationListener);

    await expect(api.get("/protected-resource")).rejects.toMatchObject({ response: { status } });

    expect(window.localStorage.getItem("access_token")).toBe(`valid-token-${status}`);
    expect(expirationListener).not.toHaveBeenCalled();
  });

  it("keeps registration public and leaves the session untouched on success", async () => {
    const calls: InternalAxiosRequestConfig[] = [];
    useMockAdapter((config) => config.url === "/auth/register"
      ? { status: 202, data: { detail: "If registration was available for these details, you can now try to sign in." } }
      : { status: 200, data: { access_token: "unused" } }, calls);
    window.localStorage.setItem("access_token", "existing-token");
    const user = userEvent.setup();
    renderApp("/login");

    await user.click(screen.getByRole("button", { name: "Create an account" }));
    await user.type(screen.getByLabelText("Username"), "arjun07");
    await user.type(screen.getByLabelText("Email"), "arjun@example.test");
    await user.type(screen.getByLabelText("Password"), "valid-password");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByText("If registration was available for these details, you can now try to sign in.")).toBeInTheDocument();
    expect(window.localStorage.getItem("access_token")).toBe("existing-token");
    expect(calls.find((config) => config.url === "/auth/register")?.headers.Authorization).toBeUndefined();
  });
});
