import axios from "axios";

export type ApiError = Error & {
  status?: number;
  detail?: unknown;
  fieldErrors?: Record<string, string[]>;
  retryAfterSeconds?: number;
};

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || "http://localhost:8000",
});

const SESSION_EXPIRED_EVENT = "bugtracker:session-expired";
let handledExpiredToken: string | null = null;

api.interceptors.request.use((config) => {
  const token = localStorage.getItem("access_token");
  const isAuthRequest = config.url === "/auth/token" || config.url === "/auth/register";
  if (token && !isAuthRequest) {
    if (handledExpiredToken !== token) handledExpiredToken = null;
    config.headers.Authorization = `Bearer ${token}`;
  } else {
    delete config.headers.Authorization;
  }
  return config;
});

api.interceptors.response.use(
  (response) => {
    if (response.config.url === "/auth/token") handledExpiredToken = null;
    return response;
  },
  (error: unknown) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      const requestConfig = error.config;
      const requestUrl = requestConfig?.url;
      const authorization = requestConfig?.headers?.Authorization;
      const isAuthRequest = requestUrl === "/auth/token" || requestUrl === "/auth/register";
      const token = typeof authorization === "string" ? authorization.replace(/^Bearer\s+/i, "") : "";

      if (!isAuthRequest && token && localStorage.getItem("access_token") === token && handledExpiredToken !== token) {
        handledExpiredToken = token;
        localStorage.removeItem("access_token");
        window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
      }
    }
    return Promise.reject(error);
  },
);

function responseHeader(headers: unknown, name: string): string | undefined {
  if (typeof headers !== "object" || headers === null) return undefined;
  const maybeHeaders = headers as { get?: (key: string) => unknown } & Record<string, unknown>;
  const value = maybeHeaders.get?.(name) ?? maybeHeaders[name] ?? maybeHeaders[name.toLowerCase()];
  return typeof value === "string" ? value : undefined;
}

function retryAfterSeconds(value: string | undefined, nowMs: number): number | undefined {
  if (!value?.trim()) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const dateMs = Date.parse(value);
  if (!Number.isFinite(dateMs)) return undefined;
  const remaining = Math.ceil((dateMs - nowMs) / 1000);
  return remaining > 0 ? remaining : undefined;
}

function safeDetailMessage(detail: unknown): string | undefined {
  if (typeof detail === "string" && detail.trim()) return detail.trim();
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) return undefined;
  const detailObject = detail as Record<string, unknown>;
  for (const key of ["message", "error"]) {
    const value = detailObject[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function validationErrors(detail: unknown): Record<string, string[]> | undefined {
  const items = Array.isArray(detail)
    ? detail
    : typeof detail === "object" && detail !== null && !Array.isArray(detail) && Array.isArray((detail as Record<string, unknown>).errors)
      ? (detail as Record<string, unknown>).errors as unknown[]
      : null;
  if (!items) return undefined;
  const fields: Record<string, string[]> = {};
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.msg !== "string" || !entry.msg.trim()) continue;
    const location = Array.isArray(entry.loc)
      ? entry.loc.filter((part) => typeof part === "string" || typeof part === "number").map(String).filter((part) => !["body", "query", "path"].includes(part))
      : [];
    const field = location.join(".") || "request";
    (fields[field] ??= []).push(entry.msg.trim());
  }
  return Object.keys(fields).length ? fields : undefined;
}

function validationMessage(fields: Record<string, string[]> | undefined): string | undefined {
  if (!fields) return undefined;
  return Object.entries(fields).map(([field, messages]) => `${field}: ${messages.join(", ")}`).join("; ");
}

export function normalizeApiError(error: unknown, nowMs = Date.now()): ApiError {
  if (error instanceof Error && "status" in error && typeof (error as ApiError).message === "string") {
    return error as ApiError;
  }

  if (!axios.isAxiosError(error)) {
    return Object.assign(new Error("Something went wrong. Please try again."), {}) as ApiError;
  }

  const response = error.response;
  const status = response?.status;
  if (status === undefined) {
    const message = error.code === "ERR_NETWORK"
      ? "Can't reach the API. Check that the backend is running."
      : error.code === "ECONNABORTED"
        ? "The request timed out. Please try again."
        : "The request could not be completed. Please try again.";
    return Object.assign(new Error(message), { status, detail: undefined }) as ApiError;
  }

  const body: unknown = response?.data;
  const detail = typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>).detail
    : undefined;
  const fields = status === 422 ? validationErrors(detail) : undefined;
  const safeDetail = safeDetailMessage(detail);
  let message: string;
  let retrySeconds: number | undefined;

  switch (status) {
    case 400: message = safeDetail ?? "The request could not be processed. Check the provided information."; break;
    case 401: message = "Your session has expired. Please sign in again."; break;
    case 403: message = "You don't have permission to do that."; break;
    case 404: message = "The requested resource is unavailable."; break;
    case 409: message = safeDetail ?? "This request conflicts with existing data."; break;
    case 422: message = validationMessage(fields) ?? safeDetail ?? "Some submitted information is invalid."; break;
    case 429:
      retrySeconds = retryAfterSeconds(responseHeader(response?.headers, "Retry-After"), nowMs);
      message = retrySeconds === undefined
        ? "Too many requests. Please try again later."
        : `Too many requests. Try again in ${retrySeconds} second${retrySeconds === 1 ? "" : "s"}.`;
      break;
    case 503: message = "The service is temporarily unavailable. Please try again later."; break;
    default: message = status >= 500 ? "The server could not complete the request. Please try again later." : safeDetail ?? "The request could not be completed.";
  }

  return Object.assign(new Error(message), {
    status,
    detail,
    fieldErrors: fields,
    retryAfterSeconds: retrySeconds,
  }) as ApiError;
}

export function apiErrorMessage(error: unknown): string {
  return normalizeApiError(error).message;
}

export function isAssigneeMembershipError(error: unknown): boolean {
  if (!axios.isAxiosError(error) || error.response?.status !== 422) return false;
  const responseData: unknown = error.response.data;
  if (typeof responseData !== "object" || responseData === null || !("detail" in responseData)) {
    return false;
  }
  return responseData.detail === "Assignee must be a member of this project";
}

export default api;
