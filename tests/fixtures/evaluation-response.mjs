/** Explicit Judge-role responses for offline workflow fixtures; no semantic calibration is implied. */
const role = 'You are the independent Lylflow Wiki Judge. Rubric version 1.'
const evidenceMarker = 'Quoted evidence JSON follows:\n\n'

/** Read only an actual Judge prompt, never a source paragraph mentioning evaluation. */
export function judgeInput(options) {
  const texts = options.messages.flatMap((message) =>
    typeof message.content === 'string'
      ? [message.content]
      : (message.content ?? [])
          .filter((block) => block.type === 'text')
          .map((block) => block.text),
  )
  const prompt = texts.find((text) => text.startsWith(role))
  if (!prompt) return undefined
  const start = prompt.indexOf(evidenceMarker)
  if (start < 0)
    throw Error('Judge fixture requires a complete evidence JSON prompt')
  return JSON.parse(prompt.slice(start + evidenceMarker.length))
}

/** Read actual Host tool observations from the model's accumulated conversation. */
export function judgeObservations(options) {
  const found = new Map()
  const visit = (value) => {
    if (typeof value === 'string') {
      if (value.startsWith('[') || value.startsWith('{')) {
        try {
          visit(JSON.parse(value))
        } catch {
          /* Ordinary text is not a tool JSON payload. */
        }
      }
    } else if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') {
      if (
        typeof value.evidenceId === 'string' &&
        typeof value.checkId === 'string' &&
        typeof value.excerpt === 'string'
      )
        found.set(value.evidenceId, value)
      else Object.values(value).forEach(visit)
    }
  }
  visit(options.messages)
  return [...found.values()]
}

/** Construct scores only after recognizing the dedicated Judge role and its exact evidence IDs. */
export function judgeResponse(options, fixture = {}) {
  const input = judgeInput(options)
  if (!input) return undefined
  const observations = judgeObservations(options)
  const sourceIds = observations
    .filter((item) => item.status === 'available' && item.complete)
    .map((item) => item.evidenceId)
  const checked = new Set(observations.map((item) => item.locator))
  const relevant = input.evidenceHandles.filter((handle) =>
    ['read_source', 'read_wiki', 'search_wiki'].includes(handle.kind),
  )
  const missing = relevant.filter((handle) => !checked.has(handle.locator))
  if (missing.length) {
    // Source results are observed before the fixture chooses comparison and rule checks.
    const firstSources = missing.filter(
      (handle) =>
        handle.kind === 'read_source' &&
        !handle.locator.startsWith('project-rules:'),
    )
    const selected = firstSources.length ? firstSources : missing
    return {
      __tool: 'judge_check',
      args: {
        requests: selected.map((handle, index) => ({
          checkId: 'fixture-check-' + observations.length + '-' + index,
          claimId:
            (handle.locator.startsWith('project-rules:')
              ? input.requiredChecks.find((claim) => claim.claimId === 'rules')
                  ?.claimId
              : handle.kind === 'search_wiki' || handle.kind === 'read_wiki'
                ? input.requiredChecks.find(
                    (claim) => claim.claimId === 'comparison',
                  )?.claimId
                : input.requiredChecks.find(
                    (claim) =>
                      claim.claimId.startsWith('source:') &&
                      claim.text.includes(handle.locator),
                  )?.claimId) ??
            input.requiredChecks[0]?.claimId ??
            'source',
          reason: firstSources.length
            ? 'Check candidate assertions against source bytes'
            : 'Check comparison scope after observing source evidence',
          kind: handle.kind,
          handle: handle.handle,
          ...(handle.kind === 'search_wiki'
            ? { query: input.candidate.title }
            : {}),
        })),
      },
    }
  }
  const scored = (score, evidenceIds = sourceIds) => ({
    status: 'scored',
    score,
    reason: 'Prespecified offline fixture assessment',
    evidenceIds,
  })
  const unavailable = (status, reason) => ({
    status,
    score: null,
    reason,
    evidenceIds: [],
  })
  const calls = input.evidenceRecords
    .filter((record) => record.kind === 'tool')
    .map((record) => ({ record, call: JSON.parse(record.body) }))
  const dimensions = {
    toolAccuracy: calls.length
      ? scored(
          100,
          calls.map((value) => value.record.id),
        )
      : unavailable(
          input.coverage.toolTrace.status === 'not_applicable'
            ? 'not_applicable'
            : 'unavailable',
          input.coverage.toolTrace.reason,
        ),
    resultQuality: scored(fixture.scores?.resultQuality ?? 90),
    contentDifference: scored(0),
    sourceCredibility: scored(fixture.scores?.sourceCredibility ?? 90),
    completeness: scored(fixture.scores?.completeness ?? 80),
    consistency:
      input.previous ||
      input.related.length ||
      observations.some((item) => item.comparisonScope?.pageIds.length)
        ? scored(fixture.scores?.consistency ?? 90)
        : unavailable(
            'not_applicable',
            'No previous or related comparison pages',
          ),
    retrievalQuality: input.retrievalIds.length
      ? scored(fixture.scores?.retrievalQuality ?? 100, input.retrievalIds)
      : unavailable('not_applicable', 'No retrieval in this fixture task'),
  }
  return {
    dimensions,
    toolCalls: calls.map(({ record, call }) => ({
      callId: record.id,
      judgment:
        call.status === 'pending' || call.status === 'unknown'
          ? 'unassessable'
          : (fixture.toolJudgment ?? 'correct'),
      reason: 'Prespecified fixture call judgment, independent of tool success',
      evidenceIds: [record.id],
    })),
    change: {
      kind: input.previous ? 'correction' : 'addition',
      effectiveIncrement: 'Documents the supplied source',
      evidenceIds: sourceIds,
    },
    findings: [],
    checks: input.requiredChecks.map((claim) => ({
      ...claim,
      status: sourceIds.length ? 'supported' : 'unresolved',
      supportingIds: sourceIds,
      refutingIds: [],
      reason: 'Explicit offline fixture conclusion after actual scoped reads',
    })),
  }
}
