/* section-links.js — links that jump to a section (heading) or a paragraph of the same article.
 *
 * A heading gets a stable `anchor` attr (data-anchor) the first time something links to
 * it, so renaming the heading never breaks the link. The link itself is an ordinary link
 * mark with href "#<anchor>"; publish.js turns data-anchor into the heading's id.
 * Paragraphs work the same way ("p-" + their first words); on the published page a link
 * to one shows the paragraph in a small card, and clicking that goes there (paraPeek).
 */

import { Extension } from '../vendor/lib.bundle.js'
import { $ } from './dom.js'
import { revealPos } from './nodes/collapsible.js'

export const HeadingAnchor = Extension.create({
  name: 'headingAnchor',
  addGlobalAttributes() {
    return [{
      types: ['heading'],
      attributes: {
        anchor: {
          default: null,
          parseHTML: (el) => el.getAttribute('data-anchor') || null,
          renderHTML: (attrs) => (attrs.anchor ? { 'data-anchor': attrs.anchor } : {}),
        },
        // a poem's own date (Style → Dates → Under each poem), shown under its heading
        date: {
          default: null,
          parseHTML: (el) => el.getAttribute('data-date') || null,
          renderHTML: (attrs) => (attrs.date ? { 'data-date': attrs.date } : {}),
        },
        // "In progress" (Contents panel): publish.js sends readers the heading and a short
        // note instead of the section's text
        inProgress: {
          default: false,
          parseHTML: (el) => el.hasAttribute('data-in-progress'),
          renderHTML: (attrs) => (attrs.inProgress ? { 'data-in-progress': '' } : {}),
        },
        // "Methodology" (Contents panel, detail.js): readers who pick "Argument only" get the
        // one-line summary below instead of the section (publish.js)
        detail: {
          default: false,
          keepOnSplit: false,
          parseHTML: (el) => el.hasAttribute('data-detail'),
          renderHTML: (attrs) => (attrs.detail ? { 'data-detail': '' } : {}),
        },
        detailSum: {
          default: '',
          keepOnSplit: false,
          parseHTML: (el) => el.getAttribute('data-detail-sum') || '',
          renderHTML: (attrs) => (attrs.detail && attrs.detailSum ? { 'data-detail-sum': attrs.detailSum } : {}),
        },
      },
    }, {
      types: ['paragraph'],
      attributes: {
        // not carried onto the next paragraph on Enter: the link points at this one
        anchor: {
          default: null,
          keepOnSplit: false,
          parseHTML: (el) => el.getAttribute('data-anchor') || null,
          renderHTML: (attrs) => (attrs.anchor ? { 'data-anchor': attrs.anchor } : {}),
        },
      },
    }]
  },
})

// Every non-empty paragraph: [{ pos, node, text, anchor, para: true }]
export function docParagraphs(editor) {
  const out = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'paragraph') {
      const text = node.textContent.replace(/\s+/g, ' ').trim()
      if (text) out.push({ pos, node, text, anchor: node.attrs.anchor, para: true })
      return false
    }
    return node.isBlock
  })
  return out
}

// Every non-empty heading in the doc: [{ pos, node, text, level, anchor }]
export function docHeadings(editor) {
  const out = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'heading' || (node.type.name === 'collapsibleTitle' && node.attrs.level)) {
      const text = node.textContent.trim()
      if (text) out.push({ pos, node, text, level: node.attrs.level, anchor: node.attrs.anchor })
    }
    return node.isBlock && node.type.name !== 'heading'
  })
  return out
}

export const anchorOf = (href) => (/^#[\w-]+$/.test(href || '') ? href.slice(1) : null)

// The heading or paragraph an "#anchor" href points at
export function headingForHref(editor, href) {
  const a = anchorOf(href)
  if (!a) return null
  return docHeadings(editor).find((h) => h.anchor === a) || docParagraphs(editor).find((p) => p.anchor === a) || null
}

// The heading's anchor, or a fresh one for it ("sec-" + its text, deduped) if it has none
// yet — the caller stores a fresh one on the heading in the same transaction as the link.
export function anchorFor(editor, heading) {
  if (heading.anchor) return heading.anchor
  const used = new Set(docHeadings(editor).concat(docParagraphs(editor)).map((h) => h.anchor).filter(Boolean))
  const words = heading.para ? heading.text.split(' ').slice(0, 6).join(' ') : heading.text
  const base = words.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || (heading.para ? 'paragraph' : 'section')
  const pre = heading.para ? 'p-' : 'sec-'
  let a = pre + base
  for (let i = 2; used.has(a); i++) a = pre + base + '-' + i
  return a
}

// Scroll the editor to the heading an "#anchor" href points at and flash it.
export function jumpToSection(editor, href) {
  const h = headingForHref(editor, href)
  if (h) revealPos(editor.view, h.pos)
  const el = h && editor.view.nodeDOM(h.pos)
  const scroll = $('scrollArea')
  if (!el || !scroll) return false
  const top = el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
  scroll.scrollTo({ top: Math.max(0, top - 90), behavior: 'smooth' })
  // a Web Animation, not a class: an attribute change on a heading would read to
  // ProseMirror's DOM observer as an edit of it
  if (el.animate) {
    el.animate([{ backgroundColor: 'rgba(15, 122, 229, 0.16)' }, { backgroundColor: 'rgba(15, 122, 229, 0)' }],
      { duration: 1800, delay: 250, easing: 'ease-out', fill: 'backwards' })
  }
  return true
}
