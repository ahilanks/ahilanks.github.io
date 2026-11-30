/* detail.js — "Methodology" sections, for readers who pick "Argument only".
 *
 * A top-level heading tagged in the Contents panel (toc.js) carries `detail` plus a one-line
 * `detailSum` (section-links.js attrs). Here the editor shows that: under the heading, a box
 * with the line readers get instead of the section in Argument only, and a faint rule down
 * the section's left edge. The section is the heading and what follows it, up to the next
 * heading of the same or a higher level. publish.js builds the reader's switch.
 */

import { Extension, Plugin, PluginKey, Decoration, DecorationSet } from '../vendor/lib.bundle.js'

const key = new PluginKey('detailSections')

// [{ pos, node, end }] for every tagged top-level heading
export function detailSections(doc) {
  const heads = []
  doc.forEach((node, pos) => { if (node.type.name === 'heading') heads.push({ node, pos }) })
  return heads.filter((h) => h.node.attrs.detail).map((h) => {
    const next = heads.find((o) => o.pos > h.pos && o.node.attrs.level <= h.node.attrs.level)
    return { pos: h.pos, node: h.node, end: next ? next.pos : doc.content.size }
  })
}

function summaryBox(view, getPos, value) {
  const box = document.createElement('div')
  box.className = 'detail-box'
  box.contentEditable = 'false'
  box.innerHTML =
    '<span class="detail-tag">Methodology</span>' +
    '<span class="detail-hint">In “Argument only”, readers see this line instead of the section:</span>' +
    '<input class="detail-input" type="text" spellcheck="true" placeholder="One line on what this section shows (e.g. “We tried three reward signals; curiosity won.”)" />' +
    '<button type="button" class="detail-untag" title="Not methodology: always show this section">Untag</button>'
  const input = box.querySelector('input')
  input.value = value || ''
  const heading = () => {
    const at = getPos()
    if (at == null) return null
    const $p = view.state.doc.resolve(at)
    const node = $p.nodeBefore
    return node && node.type.name === 'heading' ? { node, pos: at - node.nodeSize } : null
  }
  input.addEventListener('input', () => {
    const h = heading()
    if (h) view.dispatch(view.state.tr.setNodeMarkup(h.pos, null, { ...h.node.attrs, detailSum: input.value.replace(/\s+/g, ' ') }))
  })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); input.blur(); view.focus() }
  })
  box.querySelector('.detail-untag').addEventListener('click', () => {
    const h = heading()
    if (h) view.dispatch(view.state.tr.setNodeMarkup(h.pos, null, { ...h.node.attrs, detail: false }))
  })
  return box
}

function build(doc) {
  const decos = []
  detailSections(doc).forEach((s, i) => {
    const after = s.pos + s.node.nodeSize
    decos.push(Decoration.node(s.pos, after, { class: 'detail-head' }))
    decos.push(Decoration.widget(after, (view, getPos) => summaryBox(view, getPos, s.node.attrs.detailSum), {
      key: 'detail-' + i, side: -1, ignoreSelection: true, stopEvent: () => true,
    }))
    doc.nodesBetween(after, s.end, (n, pos) => {
      if (pos >= after && pos + n.nodeSize <= s.end) decos.push(Decoration.node(pos, pos + n.nodeSize, { class: 'detail-sec' }))
      return false
    })
  })
  return DecorationSet.create(doc, decos)
}

export const DetailSections = Extension.create({
  name: 'detailSections',
  addProseMirrorPlugins() {
    return [new Plugin({
      key,
      state: {
        init: (_, { doc }) => build(doc),
        apply: (tr, old) => (tr.docChanged ? build(tr.doc) : old),
      },
      props: { decorations: (state) => key.getState(state) },
      // a reused summary box shows the saved line after undo/redo (unless it's being typed in)
      view: () => ({
        update(view) {
          const secs = detailSections(view.state.doc)
          view.dom.querySelectorAll('.detail-box .detail-input').forEach((inp, i) => {
            if (document.activeElement !== inp && secs[i] && inp.value !== secs[i].node.attrs.detailSum) inp.value = secs[i].node.attrs.detailSum
          })
        },
      }),
    })]
  },
})
