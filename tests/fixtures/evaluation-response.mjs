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

/** Construct scores only after recognizing the dedicated Judge role and its exact evidence IDs. */
export function judgeResponse(options, fixture = {}) {
  const input = judgeInput(options)
  if (!input) return undefined
  const sourceIds = input.sources.map((source) => source.ref.id)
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
      input.previous || input.related.length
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
  }
}
