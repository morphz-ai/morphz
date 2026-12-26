export type ReasoningEffortSetting =
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export const REASONING_EFFORT_ORDER: readonly ReasoningEffortSetting[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const DEFAULT_EFFORT_PREFERENCE: readonly ReasoningEffortSetting[] = [
  'medium',
  'low',
  'high',
]

/** Resolve a concrete, supported effort without exposing an ambiguous default tier. */
export function resolveReasoningEffort(
  levels: readonly ReasoningEffortSetting[],
  preferred?: ReasoningEffortSetting | null,
): ReasoningEffortSetting | undefined {
  const ordered = REASONING_EFFORT_ORDER.filter(level => levels.includes(level))
  if (ordered.length === 0) return undefined
  if (preferred) {
    if (ordered.includes(preferred)) return preferred
    const targetIndex = REASONING_EFFORT_ORDER.indexOf(preferred)
    let best = ordered[0]
    let bestDistance = Math.abs(REASONING_EFFORT_ORDER.indexOf(best) - targetIndex)
    for (const candidate of ordered.slice(1)) {
      const distance = Math.abs(REASONING_EFFORT_ORDER.indexOf(candidate) - targetIndex)
      if (distance < bestDistance) {
        best = candidate
        bestDistance = distance
      }
    }
    return best
  }
  for (const fallback of DEFAULT_EFFORT_PREFERENCE) {
    if (ordered.includes(fallback)) return fallback
  }
  return ordered[0]
}
