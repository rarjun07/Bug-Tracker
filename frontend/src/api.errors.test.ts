import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { afterEach, describe, expect, it } from "vitest";
import api, { isAssigneeMembershipError, normalizeApiError } from "./api";

const originalAdapter = api.defaults.adapter;

function axiosFailure(status: number, data?: unknown, headers: Record<string, string> = {}) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data, headers },
  });
}

afterEach(() => {
  api.defaults.adapter = originalAdapter;
  localStorage.clear();
});

describe("API error normalization", () => {
  it("uses safe string details for client errors", () => {
    expect(normalizeApiError(axiosFailure(400, { detail: "Invalid project key" })).message).toBe("Invalid project key");
  });

  it("formats Pydantic validation arrays and preserves field errors", () => {
    const normalized = normalizeApiError(axiosFailure(422, { detail: [
      { loc: ["body", "email"], msg: "value is not a valid email", type: "value_error" },
      { loc: ["body", "password"], msg: "too short", type: "value_error" },
    ] }));
    expect(normalized.message).toBe("email: value is not a valid email; password: too short");
    expect(normalized.fieldErrors).toEqual({ email: ["value is not a valid email"], password: ["too short"] });
  });

  it("uses known safe message fields from object details without stringifying arbitrary objects", () => {
    expect(normalizeApiError(axiosFailure(409, { detail: { message: "Membership already exists", internal: "hidden" } })).message)
      .toBe("Membership already exists");
    expect(normalizeApiError(axiosFailure(400, { detail: { internal: "hidden" } })).message)
      .toBe("The request could not be processed. Check the provided information.");
  });

  it.each([undefined, null, "bad body", { detail: [null, 5] }])("handles malformed error bodies safely: %s", (body) => {
    expect(normalizeApiError(axiosFailure(422, body)).message).toBe("Some submitted information is invalid.");
  });

  it("gives a clear message for network failures without an HTTP response", () => {
    const networkError = Object.assign(new Error("network"), { isAxiosError: true, code: "ERR_NETWORK" });
    expect(normalizeApiError(networkError).message).toBe("Can't reach the API. Check that the backend is running.");
  });

  it.each([
    [403, "You don't have permission to do that."],
    [404, "The requested resource is unavailable."],
    [409, "Already exists"],
    [422, "title: cannot be blank"],
    [503, "The service is temporarily unavailable. Please try again later."],
    [500, "The server could not complete the request. Please try again later."],
  ])("maps HTTP %i safely", (status, expected) => {
    const detail = status === 422
      ? [{ loc: ["body", "title"], msg: "cannot be blank" }]
      : status === 500 || status === 503
        ? "private SQL exception"
        : status === 409
          ? "Already exists"
          : "backend detail";
    expect(normalizeApiError(axiosFailure(status, { detail })).message).toBe(expected);
  });

  it("supports delay-seconds and HTTP-date Retry-After values", () => {
    const now = Date.parse("2026-12-19T12:00:00Z");
    expect(normalizeApiError(axiosFailure(429, {}, { "Retry-After": "7" }), now)).toMatchObject({
      message: "Too many requests. Try again in 7 seconds.",
      retryAfterSeconds: 7,
    });
    expect(normalizeApiError(axiosFailure(429, {}, { "Retry-After": "Fri, 19 Dec 2026 12:00:05 GMT" }), now)).toMatchObject({
      message: "Too many requests. Try again in 5 seconds.",
      retryAfterSeconds: 5,
    });
  });

  it.each([undefined, "not-a-date", "Thu, 01 Jan 1970 00:00:00 GMT"]) (
    "does not invent a retry delay for Retry-After=%s",
    (retryAfter) => {
      const headers: Record<string, string> = retryAfter === undefined ? {} : { "Retry-After": retryAfter };
      expect(normalizeApiError(axiosFailure(429, {}, headers), Date.now())).toMatchObject({
        message: "Too many requests. Please try again later.",
        retryAfterSeconds: undefined,
      });
    },
  );

  it("retains the exact stale-assignee matcher and does not retry non-idempotent requests", async () => {
    const exactAssignmentError = axiosFailure(422, { detail: "Assignee must be a member of this project" });
    expect(isAssigneeMembershipError(exactAssignmentError)).toBe(true);
    expect(isAssigneeMembershipError(axiosFailure(422, { detail: "Title must be unique" }))).toBe(false);

    let requestCount = 0;
    const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
      requestCount += 1;
      throw Object.assign(new Error("limited"), {
        isAxiosError: true,
        config,
        response: { status: 429, data: { detail: "Rate limited" }, headers: { "Retry-After": "1" }, config },
      });
    };
    api.defaults.adapter = adapter;
    await expect(api.post("/projects/1/issues", { title: "Do not retry" })).rejects.toBeDefined();
    expect(requestCount).toBe(1);
  });
});
