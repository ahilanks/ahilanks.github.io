/* meta-preview.js — under the subtitle, what readers see there on the published page:
 * the byline (author · date · reading time) and, when the article has methodology sections,
 * the Argument only / Full switch with both reading times. A preview only (not editable,
 * never saved); the numbers come from the same word counts the publish step uses.
 * The date is the one the Publish dialog will use (today, unless changed there). */

import { $, todayLong, debounce } from './dom.js'
import { CONFIG } from './config.js'

export function setupMetaPreview(editor, wordCount) {
  const sub = $('docSubtitle')
  if (!sub || !wordCount) return
  const row = document.createElement('div')
  row.className = 'doc-meta'
  row.setAttribute('contenteditable', 'false')
  row.setAttribute('aria-hidden', 'true') // a preview; the real controls are on the page
  sub.after(row)

  function render() {
    const mins = (n) => Math.max(1, Math.round(n / 200))
    const full = mins(wordCount())
    let hasDetail = false
    editor.state.doc.forEach((n) => { if (n.type.name === 'heading' && n.attrs.detail) hasDetail = true })
    const date = (($('pubDate') && $('pubDate').value) || '').trim() || todayLong()
    const name = CONFIG.author && CONFIG.author.name
    const bits = []
    if (name) bits.push(name)
    bits.push(hasDetail ? date : date + ' · ' + full + ' min')
    let html = '<div class="dm-line">' + bits.map(esc).join('<span class="dm-dot">·</span>') + '</div>'
    if (hasDetail) {
      html += '<div class="dm-switch"><span class="on">Argument only · ' + mins(wordCount(true)) + ' min</span><span>Full · ' + full + ' min</span></div>'
    }
    if (row.innerHTML !== html) row.innerHTML = html
  }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  editor.on('update', debounce(render, 400))
  editor.on('create', render)
  const d = $('pubDate')
  if (d) d.addEventListener('input', render)
  render()
}
