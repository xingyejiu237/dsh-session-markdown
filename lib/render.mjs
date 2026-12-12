/**
 * Pure Session-event renderer for dsh-session-markdown.
 *
 * Input is the lossless JSON event array of one Session log, so this module
 * imports nothing and can be unit-tested offline against real logs.
 *
 * Output shape (one document per Session):
 *
 *   # <title>
 *
 *   > 会话 `session-…` · 2026-12-12 17:12 · 5 轮 · 导出 2026-12-12 17:40
 *
 *   ---
 *
 *   # 第 1 轮
 *
 *   ## 我
 *
 *   <user text>
 *
 *   ## AI
 *
 *   <assistant text, its own headings shifted below this speaker level>
 *
 * Structural labels own the top of the outline; message prose is demoted so
 * its own `##`/`###` sections can never compete with them.
 *
 * Only what a human wrote and what the assistant answered survives:
 * reasoning blocks, tool calls and their results, system/developer messages,
 * injected user-role context, bookkeeping events and streaming deltas are all
 * dropped.
 */

/** Fallback document title when the Session log carries no title. */
const UNTITLED = '未命名会话'

/** Largest number of characters kept from one user or assistant block. */
const MAX_BLOCK_CHARS = 60000

/** Deepest heading level Markdown allows. */
const MAX_HEADING_LEVEL = 6

/**
 * Shift every ATX heading in a message down so it stays below the structural
 * headings. Assistant prose routinely uses `##`/`###` for its own sections;
 * left alone they compete with the turn and speaker headings in a document
 * outline. Fenced code, indented code and inline backticks are untouched.
 * @param {string} text - message text.
 * @param {number} minimumLevel - shallowest level any message heading may take.
 * @returns {string} text with demoted headings.
 */
function demoteHeadings(text, minimumLevel) {
  const lines = text.split('\n')
  const out = []
  let fence
  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/u.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]
      if (fence === undefined) fence = { char: marker[0], length: marker.length }
      else if (marker[0] === fence.char && marker.length >= fence.length) fence = undefined
      out.push(line)
      continue
    }
    if (fence !== undefined) {
      out.push(line)
      continue
    }
    const heading = /^ {0,3}(#{1,6})(\s+.*)$/u.exec(line)
    if (heading === null) {
      out.push(line)
      continue
    }
    const level = heading[1].length
    const shifted = Math.max(minimumLevel, Math.min(MAX_HEADING_LEVEL, level + 1))
    out.push(`${'#'.repeat(shifted)}${heading[2]}`)
  }
  return out.join('\n')
}

/**
 * Alt text for one image attachment: its display name without the extension.
 * @param {object} ref - image attachment reference.
 * @returns {string} alt text safe inside `[...]`.
 */
function imageAlt(ref) {
  const name = typeof ref?.name === 'string' ? ref.name.trim() : ''
  const stem = name === '' ? '' : name.replace(/\.[^.]+$/u, '')
  const label = stem === '' || stem === 'image' ? '图片' : stem
  return label.replace(/[[\]]/gu, '')
}

/**
 * Collect the readable text of one content-block array.
 * @param {readonly unknown[]} content - message content blocks.
 * @param {(ref: object) => string | undefined} [imagePath] - maps one image
 *   attachment to a path written in the document; omit to keep a text label.
 * @returns {string} concatenated text and image links.
 */
function blocksToText(content, imagePath) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const type = block.type
    if (type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text)
    else if (type === 'image') {
      const ref = block.attachment
      const path = typeof imagePath === 'function' ? imagePath(ref) : undefined
      if (typeof path === 'string' && path !== '') parts.push(`![${imageAlt(ref)}](${path})`)
      else parts.push(`[图片${typeof ref?.name === 'string' && ref.name !== '' ? `: ${imageAlt(ref)}` : ''}]`)
    } else if (type === 'file') {
      parts.push(`[文件${typeof block.name === 'string' ? `: ${block.name}` : ''}]`)
    }
  }
  return parts.join('\n\n')
}

/**
 * Clip one block to the renderer budget.
 * @param {string} text - raw text.
 * @returns {string} text with a truncation marker when it was longer.
 */
function clip(text) {
  const normalized = text.replace(/\r\n?/gu, '\n')
  if (normalized.length <= MAX_BLOCK_CHARS) return normalized
  return `${normalized.slice(0, MAX_BLOCK_CHARS)}\n\n…（内容过长，已截断）`
}

/**
 * Trim blank edge lines without touching interior formatting.
 * @param {string} text - raw text.
 * @returns {string} trimmed text.
 */
function trimEdges(text) {
  const lines = text.split('\n')
  let start = 0
  let end = lines.length
  while (start < end && (lines[start] ?? '').trim() === '') start += 1
  while (end > start && (lines[end - 1] ?? '').trim() === '') end -= 1
  return lines.slice(start, end).join('\n')
}

/** @param {number} value - any number. @returns {string} two-digit pad. */
function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * Format one instant as `YYYY-MM-DD HH:mm` in the host's local zone.
 * @param {number | Date} value - epoch milliseconds or Date.
 * @returns {string} formatted local timestamp.
 */
export function formatStamp(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + ` ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * Format one instant as a file-name-safe `YYYYMMDD-HHmmss` stamp.
 * @param {Date} date - instant to stamp.
 * @returns {string} compact local timestamp.
 */
export function formatFileStamp(date) {
  return `${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * Human title of one Session: latest `session/title`, else the first human
 * message, else the fallback.
 * @param {readonly unknown[]} events - session events.
 * @returns {string} title text.
 */
export function titleOf(events) {
  let title
  let firstUser
  for (const event of events ?? []) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'session/title') {
      const value = event.data?.title
      if (typeof value === 'string' && value.trim() !== '') title = value.trim()
    } else if (firstUser === undefined && event.type === 'user/message'
      && (event.data?.source?.kind ?? 'user') === 'user') {
      const text = blocksToText(event.data?.content)
      if (text.trim() !== '') firstUser = text.trim().split('\n')[0]
    }
  }
  const fallback = firstUser ?? UNTITLED
  return (title ?? fallback).replace(/\r?\n/gu, ' ').trim()
}

/** Windows device names that can never be a file stem. */
const DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Derive a cross-platform safe file stem from a title.
 * @param {string} title - raw title.
 * @param {number} [maxLength] - maximum stem length.
 * @returns {string} safe stem.
 */
export function slugify(title, maxLength = 40) {
  const flat = String(title ?? '')
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[\\/:*?"<>|]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .trim()
  const sized = (flat.length > maxLength ? flat.slice(0, maxLength) : flat).replace(/[. ]+$/gu, '')
  if (sized === '') return 'session'
  const base = sized.split('.')[0] ?? sized
  return DEVICE_NAMES.test(base) ? `_${sized}` : sized
}

/**
 * Collect every image attachment the rendered document can reference.
 * Mirrors the renderer's event and block selection, so the caller copies
 * exactly the images that appear in the document and nothing else.
 * @param {readonly unknown[]} events - session events.
 * @returns {object[]} unique image attachment references in document order.
 */
export function imageRefsOf(events) {
  const seen = new Map()
  for (const event of events ?? []) {
    if (event === null || typeof event !== 'object') continue
    const type = event.type
    if (type !== 'user/message' && type !== 'assistant/message') continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    if (type === 'user/message' && (event.data?.source?.kind ?? 'user') !== 'user') continue
    const content = type === 'user/message' ? event.data?.content : event.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block === null || typeof block !== 'object' || block.type !== 'image') continue
      const ref = block.attachment
      const id = typeof ref?.attachmentId === 'string' ? ref.attachmentId : ''
      if (id === '' || seen.has(id)) continue
      seen.set(id, ref)
    }
  }
  return [...seen.values()]
}

/**
 * Render one Session log as a readable Markdown document.
 * @param {object} input - render input.
 * @param {readonly unknown[]} input.events - complete committed log events.
 * @param {string} input.sessionId - Session id shown in the meta line.
 * @param {string} input.title - document title.
 * @param {number | Date} [input.createdAt] - Session creation instant.
 * @param {number | Date} [input.exportedAt] - export instant.
 * @returns {{ markdown: string, turns: number }} document text and turn count.
 */
export function renderMarkdown(input) {
  const events = input?.events ?? []
  const title = input?.title ?? UNTITLED
  const imagePath = input?.imagePath
  const turns = []
  let current = null
  let opening = null

  const bucket = () => {
    if (current !== null) return current
    if (opening === null) opening = { index: 0, segments: [] }
    return opening
  }

  // Adjacent segments of the same kind merge into one block, so a turn reads as
  // one "我" block followed by one "AI" block even when the model emitted
  // narration before and after its tool calls.
  const pushSegment = (target, kind, text) => {
    const last = target.segments[target.segments.length - 1]
    if (last !== undefined && last.kind === kind) {
      last.text = `${last.text}\n\n${text}`
      return
    }
    target.segments.push({ kind, text })
  }

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const type = event.type
    if (type === 'turn/start') {
      current = { index: turns.length + 1, segments: [] }
      turns.push(current)
      continue
    }
    if (type === 'turn/end') {
      current = null
      continue
    }
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue

    if (type === 'user/message') {
      if ((event.data?.source?.kind ?? 'user') !== 'user') continue
      const text = trimEdges(clip(blocksToText(event.data?.content, imagePath)))
      if (text !== '') pushSegment(bucket(), 'user', text)
      continue
    }
    if (type === 'assistant/message') {
      const text = trimEdges(clip(blocksToText(event.data?.message?.content, imagePath)))
      if (text !== '') pushSegment(bucket(), 'assistant', text)
    }
  }

  const sections = [`# ${title}`]
  const meta = []
  if (input?.sessionId !== undefined && input.sessionId !== '') meta.push(`会话 \`${input.sessionId}\``)
  if (input?.createdAt !== undefined) {
    const created = formatStamp(input.createdAt)
    if (created !== '') meta.push(created)
  }
  const roundCount = turns.filter((turn) => turn.segments.length > 0).length
  meta.push(`${String(roundCount)} 轮`)
  if (input?.exportedAt !== undefined) {
    const exported = formatStamp(input.exportedAt)
    if (exported !== '') meta.push(`导出 ${exported}`)
  }
  if (meta.length > 0) sections.push(`> ${meta.join(' · ')}`)

  const blocks = []
  const emit = (heading, segments) => {
    const rendered = []
    for (const segment of segments) {
      const label = segment.kind === 'user' ? '我' : 'AI'
      // Outline: `# 第 N 轮` (turn) → `## 我` / `## AI` (speaker) → `###`+ (message headings).
      rendered.push(`## ${label}\n\n${demoteHeadings(segment.text, 3)}`)
    }
    if (rendered.length === 0) return
    blocks.push(`---\n\n# ${heading}\n\n${rendered.join('\n\n')}`)
  }

  if (opening !== null && opening.segments.length > 0) emit('开场', opening.segments)
  for (const turn of turns) emit(`第 ${String(turn.index)} 轮`, turn.segments)

  return { markdown: `${[...sections, ...blocks].join('\n\n').trimEnd()}\n`, turns: roundCount }
}