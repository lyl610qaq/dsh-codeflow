/** Score independent annotations, or compare paired task clusters from JSONL without starting a Host. */
import { readFile } from 'node:fs/promises'
import {
  evaluateWiki,
  pairedBootstrap,
  exactMcNemar,
} from '../src/wiki/evaluation.ts'

const flag = process.argv[2]
const comparison = flag === '--bootstrap' || flag === '--mcnemar'
const path = process.argv[comparison ? 3 : 2]
if (!path || (flag?.startsWith('--') && !comparison))
  throw new Error(
    'Usage: node scripts/evaluate-wiki.ts [--bootstrap | --mcnemar] observations.jsonl',
  )
const lines = (await readFile(path, 'utf8')).split(/\r?\n/)
const records = []
for (const [index, line] of lines.entries()) {
  if (!line.trim()) continue
  try {
    const value = JSON.parse(line)
    if (comparison) records.push(value)
    else
      process.stdout.write(
        JSON.stringify({ line: index + 1, ...evaluateWiki(value) }) + '\n',
      )
  } catch (cause) {
    throw new Error('Invalid evaluation record at line ' + (index + 1), {
      cause,
    })
  }
}
if (comparison)
  process.stdout.write(
    JSON.stringify(
      flag === '--bootstrap' ? pairedBootstrap(records) : exactMcNemar(records),
    ) + '\n',
  )
