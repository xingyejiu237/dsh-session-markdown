/**
 * dsh-session-markdown — export one Session as a readable Markdown file.
 *
 * The plugin owns one human command, `/md`, and writes the document on the
 * Host with `node:fs`. Nothing goes through the browser download manager, so
 * the file lands somewhere addressable and the command reports the exact
 * absolute path back into the conversation.
 *
 * Slash usage:
 *   /md                 export into the Session working directory (its root)
 *   /md <dir>           export into <dir> (created when missing)
 *
 * @module
 */
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { formatFileStamp, imageRefsOf, renderMarkdown, slugify, titleOf } from './lib/render.mjs'

export const name = 'session-markdown'
export const inject = ['commands']

/** Command name without its leading slash. */
const COMMAND_NAME = 'md'
/** Fallback directory, used only when the Session working directory is unknown. */
const FALLBACK_DIR_NAME = 'exports'
/** Subdirectory that receives the document's images. */
const ASSET_DIR_NAME = 'assets'

/** Media type to file extension, for images the store may not name usefully. */
const IMAGE_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
})

/**
 * Pick a file extension for one image reference.
 * @param {object} ref - image attachment reference.
 * @returns {string} lower-case extension without the dot.
 */
function imageExtension(ref) {
  const mediaType = typeof ref?.mediaType === 'string' ? ref.mediaType.toLowerCase() : ''
  const known = IMAGE_EXTENSIONS[mediaType]
  if (known !== undefined) return known
  const name = typeof ref?.name === 'string' ? ref.name : ''
  const match = /\.([A-Za-z0-9]{1,5})$/u.exec(name)
  return match === null ? 'png' : match[1].toLowerCase()
}

/**
 * Build a readable, collision-free file stem for one image: the display name
 * plus a short slice of its content hash.
 * @param {object} ref - image attachment reference.
 * @returns {string} file stem without an extension.
 */
function imageStem(ref) {
  const hex = String(ref?.attachmentId ?? '').replace(/^sha256:/u, '')
  const suffix = hex === '' ? '00000000' : hex.slice(0, 8)
  const name = typeof ref?.name === 'string' ? ref.name.replace(/\.[^.]+$/u, '') : ''
  const slug = slugify(name, 32)
  return `${slug === 'session' ? 'image' : slug}-${suffix}`
}

/**
 * Locate the stored bytes of one image: the mounted attachment backend's own
 * host path when it exposes one, else the content-addressed object path.
 * @param {object | undefined} attachments - attachment service, when mounted.
 * @param {object} ref - image attachment reference.
 * @returns {string | undefined} absolute host path to the stored image.
 */
function imageSourcePath(attachments, ref) {
  if (attachments !== undefined && typeof attachments.imageHostPath === 'function') {
    const hostPath = attachments.imageHostPath(ref)
    if (typeof hostPath === 'string' && hostPath !== '') return hostPath
  }
  const hex = String(ref?.attachmentId ?? '').replace(/^sha256:/u, '')
  if (hex === '') return undefined
  const home = process.env.DSH_HOME
  const root = home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
  return join(root, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex)
}

/**
 * Copy every image the document references into `<dir>/assets` and map each
 * attachment id to the relative link written into the Markdown.
 * @param {object | undefined} attachments - attachment service, when mounted.
 * @param {readonly unknown[]} events - session events.
 * @param {string} directory - export directory that owns the document.
 * @returns {Promise<{ paths: Map<string, string>, copied: number, missing: number }>} copy outcome.
 */
export async function copyImages(attachments, events, directory) {
  const refs = imageRefsOf(events)
  const paths = new Map()
  if (refs.length === 0) return { paths, copied: 0, missing: 0 }
  const assetDirectory = join(directory, ASSET_DIR_NAME)
  await mkdir(assetDirectory, { recursive: true })
  let copied = 0
  let missing = 0
  for (const ref of refs) {
    const id = typeof ref?.attachmentId === 'string' ? ref.attachmentId : ''
    if (id === '') continue
    const source = imageSourcePath(attachments, ref)
    if (source === undefined) {
      missing += 1
      continue
    }
    try {
      const info = await stat(source)
      if (!info.isFile()) {
        missing += 1
        continue
      }
    } catch {
      missing += 1
      continue
    }
    const name = `${imageStem(ref)}.${imageExtension(ref)}`
    await copyFile(source, join(assetDirectory, name))
    paths.set(id, `${ASSET_DIR_NAME}/${name}`)
    copied += 1
  }
  return { paths, copied, missing }
}

/**
 * Resolve the fallback directory under DSH_HOME.
 * @returns {string} absolute fallback directory.
 */
function fallbackDirectory() {
  const home = process.env.DSH_HOME
  const root = home !== undefined && home !== '' ? home : join(homedir(), '.dsh')
  return join(root, FALLBACK_DIR_NAME)
}

/**
 * Read the Session id of one receiving Agent.
 * @param {unknown} agent - the command's receiving agent.
 * @returns {string} Session id, or an empty string when unavailable.
 */
function sessionIdOf(agent) {
  if (agent === null || typeof agent !== 'object') return ''
  const session = agent.session
  if (session !== null && typeof session === 'object' && typeof session.id === 'string') return session.id
  if (typeof agent.id === 'string') return agent.id
  return ''
}

/**
 * Strip one pair of surrounding quotes from a user-supplied path argument.
 * @param {string} value - raw argument text.
 * @returns {string} unquoted value.
 */
function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Resolve the export directory: an explicit argument wins, otherwise the
 * Session's current working directory, otherwise the DSH_HOME fallback.
 * @param {object} ctx - host context.
 * @param {unknown} agent - the receiving Agent.
 * @param {string} requested - unquoted argument text.
 * @returns {Promise<{ directory: string, source: string }>} directory and why it was chosen.
 */
async function resolveDirectory(ctx, agent, requested) {
  if (requested !== '') return { directory: resolve(requested), source: 'argument' }
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function') {
    try {
      const cwd = await workingDirectory.ensure(agent, undefined)
      if (typeof cwd === 'string' && cwd !== '') return { directory: cwd, source: 'session working directory' }
    } catch {
      // fall through to the DSH_HOME fallback
    }
  }
  return { directory: fallbackDirectory(), source: 'fallback: $DSH_HOME/exports' }
}

/**
 * Export one Session as Markdown and report the written path.
 * @param {object} ctx - host context.
 * @param {unknown} agent - the receiving Agent whose Session is exported.
 * @param {string} rawInput - text typed after `/md`.
 * @returns {Promise<{ kind: string, text: string }>} command result.
 */
async function exportSession(ctx, agent, rawInput) {
  const sessionId = sessionIdOf(agent)
  if (sessionId === '') return { kind: 'error', text: '无法确定当前会话：命令没有关联到 Agent Session。' }

  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') {
    return { kind: 'error', text: '无法读取会话：缺少 sessionQuery 服务。' }
  }

  try {
    const snapshot = await sessionQuery.readSession(sessionId)
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    const title = titleOf(events)
    const exportedAt = new Date()

    const { directory, source } = await resolveDirectory(ctx, agent, unquote(rawInput ?? ''))
    await mkdir(directory, { recursive: true })
    const images = await copyImages(ctx.get('attachments'), events, directory)
    const { markdown, turns } = renderMarkdown({
      events,
      sessionId,
      title,
      createdAt: snapshot?.createdAt ?? snapshot?.header?.createdAt,
      exportedAt,
      imagePath: (ref) => images.paths.get(ref?.attachmentId),
    })

    const file = join(directory, `${slugify(title)}-${formatFileStamp(exportedAt)}.md`)
    await writeFile(file, markdown, 'utf8')

    const lines = [`已导出 ${String(turns)} 轮（${String(markdown.length)} 字符）`, file]
    if (images.copied > 0) lines.push(`图片 ${String(images.copied)} 张 → ${ASSET_DIR_NAME}/`)
    if (images.missing > 0) lines.push(`有 ${String(images.missing)} 张图片在附件库中找不到，已用占位文字代替`)
    if (source.startsWith('fallback')) lines.push('（未能确定会话工作目录，已退回 $DSH_HOME/exports）')
    return { kind: 'success', text: lines.join('\n') }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { kind: 'error', text: `导出失败：${detail}` }
  }
}

/**
 * Register the `/md` command.
 * @param {object} ctx - host context carrying the command registry.
 */
export function apply(ctx) {
  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: '把当前会话导出为 Markdown（每轮问答与图片，不含思考链与工具调用）',
    input: { hint: '[目录] 可选，默认当前会话的项目根目录' },
    handler: (invocation) => exportSession(ctx, invocation.agent, invocation.rawInput),
  }), 'session-markdown: /md command')
}