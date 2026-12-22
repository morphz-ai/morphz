export type ConnectionNetworkDiagnosis =
  | "browser-offline"
  | "network-unreachable"
  | "other";

const BROWSER_NETWORK_ERROR_RE =
  /\b(?:failed to fetch|load failed|networkerror when attempting to fetch resource|fetch failed|err_internet_disconnected|err_network_changed|err_name_not_resolved|err_quic_protocol_error|err_connection_[a-z_]+)\b/i;

export function classifyConnectionNetworkError(input: {
  error?: unknown;
  errorMessage?: string | null;
  navigatorOnLine?: boolean;
  isHttpRequestError?: boolean;
}): ConnectionNetworkDiagnosis {
  if (input.isHttpRequestError === true) {
    return "other";
  }
  if (input.navigatorOnLine === false) {
    return "browser-offline";
  }
  const errorText = input.error instanceof Error ? input.error.message : "";
  const messageText = input.errorMessage ?? "";
  if (
    BROWSER_NETWORK_ERROR_RE.test(errorText) ||
    BROWSER_NETWORK_ERROR_RE.test(messageText)
  ) {
    return "network-unreachable";
  }
  return "other";
}
