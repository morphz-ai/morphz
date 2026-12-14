/** RFC 7232 weak/strong ETag comparison supporting `*` and comma-separated lists. */
export function etagMatches(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const normalizedTarget = etag.startsWith("W/") ? etag.slice(2) : etag;
  for (const part of raw.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    const normalizedCandidate = candidate.startsWith("W/")
      ? candidate.slice(2)
      : candidate;
    if (normalizedCandidate === normalizedTarget) return true;
  }
  return false;
}
