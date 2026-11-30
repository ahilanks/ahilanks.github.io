/* detail.js — "Methodology" sections, for readers who pick "Argument only".
 *
 * A top-level heading tagged in the Contents panel (toc.js) carries `detail` plus a one-line
 * `detailSum` (section-links.js attrs). Here the editor shows that: under the heading, a box
 * with one quiet line for the summary readers get instead of the section in Argument only
 * (tagging and untagging live in the Contents panel). The section is the heading and what follows it, up to the next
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
  box.title = 'Methodology: readers on “Argument only” see this line in its place (untag it in Contents)'
  box.innerHTML =
    '<svg class="detail-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2"/><path d="M6.453 15h11.094"/><path d="M8.5 2h7"/></svg>' +
    '<input class="detail-input" type="text" spellcheck="true" aria-label="One-line summary for Argument only" placeholder="One-line summary for Argument only" />'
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
