import assert from "node:assert/strict";
import test from "node:test";
import { classifyConnectionNetworkError } from "../apps/web/src/connection-error-diagnosis.js";

test("classifies browser offline when navigator.onLine is false and error is not an HTTP RequestError", () => {
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: false,
      error: new TypeError("Failed to fetch"),
      isHttpRequestError: false,
    }),
    "browser-offline",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: false,
      errorMessage: "",
    }),
    "browser-offline",
  );
});

test("classifies browser network error messages as network-unreachable when online", () => {
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      error: new TypeError("Failed to fetch"),
    }),
    "network-unreachable",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      error: new Error("platform.bootstrap: Failed to fetch"),
    }),
    "network-unreachable",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      errorMessage: "Load failed",
    }),
    "network-unreachable",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      errorMessage: "NetworkError when attempting to fetch resource",
    }),
    "network-unreachable",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      errorMessage: "net::ERR_CONNECTION_RESET",
    }),
    "network-unreachable",
  );
});

test("does not misclassify HTTP RequestError or server status messages as offline/unreachable", () => {
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: false,
      error: new Error("Failed to fetch"),
      isHttpRequestError: true,
    }),
    "other",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      errorMessage: "502 Bad Gateway",
    }),
    "other",
  );
  assert.equal(
    classifyConnectionNetworkError({
      navigatorOnLine: true,
      errorMessage: "Workspace is waking up",
    }),
    "other",
  );
});
