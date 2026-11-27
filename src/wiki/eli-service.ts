/** Eli-compatible views enumerate metadata without loading every page body. */
import type { Wiki } from './eli.ts'
interface TreeNode {
  name: string
  path: string
  entries: { id: string; title: string }[]
  children: TreeNode[]
}
export function eliService(
  wiki: Wiki,
  repositories: string[],
  maxRows: number,
) {
  function metadata() {
    const entries: { id: string; title: string; links: string[] }[] = []
    for (const repo of repositories) {
      let cursor = ''
      while (entries.length < maxRows) {
        const page = wiki.listPage(
          repo,
          cursor,
          Math.min(wiki.limits.pageSize, maxRows - entries.length),
        )
        if (!page.length) break
        entries.push(...page)
        cursor = page.at(-1)!.id
      }
    }
    return entries
  }
  return {
    async read(id: string) {
      const entry = await wiki.read(id)
      if (!entry) return null
      const all = metadata()
      const links = [...entry.body.matchAll(/\[\[([^\]]+)\]\]/g)].map(
        (match) => ({
          id: match[1]!,
          title: all.find((row) => row.id === match[1])?.title ?? match[1]!,
        }),
      )
      return {
        ...entry,
        content: '# ' + entry.title + '\n\n' + entry.body,
        links,
        backlinks: all
          .filter((row) => row.links.includes(id))
          .map(({ id, title }) => ({ id, title })),
      }
    },
    write: (id: string, title: string, content: string) =>
      wiki.write(id, title, content.replace(/^# [^\n]*\n\n/, '')),
    async remove(id: string) {
      return wiki.remove(id)
    },
    async list() {
      return metadata().map(({ id, title }) => ({ id, title }))
    },
    async tree() {
      const root: TreeNode = { name: '', path: '', entries: [], children: [] }
      for (const entry of metadata()) {
        const parts = entry.id.split('/')
        let node = root
        for (let i = 0; i < parts.length - 1; i++) {
          const path = parts.slice(0, i + 1).join('/')
          let child = node.children.find((item) => item.path === path)
          if (!child) {
            child = { name: parts[i]!, path, entries: [], children: [] }
            node.children.push(child)
          }
          node = child
        }
        node.entries.push({ id: entry.id, title: entry.title })
      }
      return root
    },
    async index() {
      return (
        '# Eli knowledge base\n\n' +
        metadata()
          .map((page) => '- ' + page.id + ' — ' + page.title)
          .join('\n')
      )
    },
    async search(query: string) {
      const q = query.toLowerCase()
      return metadata()
        .filter((page) =>
          (page.id + ' ' + page.title).toLowerCase().includes(q),
        )
        .map((page) => ({ ...page, excerpt: page.title }))
    },
    async getBalance() {
      return {
        ok: false,
        error: 'Balance lookup is provided by the configured model account',
      }
    },
  }
}
