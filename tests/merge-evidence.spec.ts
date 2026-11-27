import { expect, test } from 'vitest'
import { readMergeEvidence } from '../src/github/merge-evidence.ts'
test('Wiki evidence reads actual merged files at the recorded merge SHA', async () => {
  const requests: string[] = []
  const api = {
    async request(path: string) {
      requests.push(path)
      if (path.includes('/files?'))
        return [
          { filename: 'feature.ts', status: 'modified', patch: 'old PR patch' },
        ]
      return {
        type: 'file',
        path: 'feature.ts',
        encoding: 'base64',
        size: 6,
        content: Buffer.from('merged').toString('base64'),
      }
    },
  }
  const files = await readMergeEvidence(
    api,
    'o/r',
    7,
    'a'.repeat(40),
    1,
    4096,
    new AbortController().signal,
  )
  expect(files[0]?.content).toBe('merged')
  expect(requests[1]).toContain('ref=' + 'a'.repeat(40))
  await expect(
    readMergeEvidence(
      api,
      'o/r',
      7,
      'a'.repeat(40),
      2,
      4096,
      new AbortController().signal,
    ),
  ).rejects.toThrow()
})
