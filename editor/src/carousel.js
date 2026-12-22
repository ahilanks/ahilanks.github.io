/* carousel.js — image carousels in the editor.
 *
 * A figure with `carousel` set (its layout control → Carousel) gathers itself and every
 * figure straight after it into one carousel: only one shows at a time, with a row of small
 * dots under it to move between them. Nothing changes in the document — the figures stay
 * ordinary sibling nodes, so captions, crop, resize and drag all keep working; this plugin
 * only decorates them (hides all but one, draws the dots). Publishing turns the same run of
 * figures into a swipeable carousel (publish.js wrapCarousels / crSlide).
 *
 * Which figure shows: the one the caret (or a node selection) is in, so arrowing or
 * clicking into a hidden caption brings its picture up; otherwise the last one picked
 * with a dot (kept per carousel, by its order in the article). */

import { Extension, Plugin, PluginKey, Decoration, DecorationSet, NodeSelection } from '../vendor/lib.bundle.js'

const key = new PluginKey('carousel')

// every carousel in the doc: [{ members: [{ pos, node }] }] (2+ figures each)
function findGroups(doc) {
  const groups = []
  const used = new Set()
  doc.descendants((node, pos, parent, index) => {
    if (node.type.name !== 'figure' || !node.attrs.carousel || used.has(pos)) return node.type.name !== 'figure'
    const members = [{ pos, node }]
    let p = pos + node.nodeSize
    for (let i = index + 1; i < parent.childCount; i++) {
      const n = parent.child(i)
      if (n.type.name !== 'figure') break
      members.push({ pos: p, node: n }); used.add(p)
      p += n.nodeSize
    }
    if (members.length > 1) groups.push({ members })
    return false
  })
  return groups
}

function shownIndex(group, k, picked, sel) {
  const at = group.members.findIndex(({ pos, node }) =>
    sel instanceof NodeSelection ? sel.from === pos : sel.from > pos && sel.to < pos + node.nodeSize)
  if (at >= 0) return at
  return Math.min(picked.get(k) || 0, group.members.length - 1)
}

export const Carousel = Extension.create({
  name: 'carousel',
  addProseMirrorPlugins() {
    return [new Plugin({
      key,
      state: {
        init: () => new Map(), // carousel order → index picked with a dot
        apply(tr, picked) {
          const m = tr.getMeta(key)
          if (!m) return picked
          const next = new Map(picked); next.set(m.k, m.i)
          return next
        },
      },
      props: {
        decorations(state) {
          const groups = findGroups(state.doc)
          if (!groups.length) return null
          const picked = key.getState(state)
          const decos = []
          groups.forEach((g, k) => {
            const shown = shownIndex(g, k, picked, state.selection)
            g.members.forEach(({ pos, node }, i) => {
              decos.push(Decoration.node(pos, pos + node.nodeSize, {
                class: 'cr-member' + (i === 0 ? ' cr-first' : '') + (i === shown ? ' cr-shown' : ' cr-hide'),
              }))
            })
            const last = g.members[g.members.length - 1]
            const end = last.pos + last.node.nodeSize
            decos.push(Decoration.widget(end, (view) => dots(view, k, g.members.length, shown), {
              side: -1, key: 'cr-' + k + '-' + shown + '-' + g.members.length, ignoreSelection: true,
              stopEvent: () => true,
            }))
          })
          return DecorationSet.create(state.doc, decos)
        },
      },
    })]
  },
})

function dots(view, k, n, shown) {
  const row = document.createElement('div')
  row.className = 'cr-dots'
  row.setAttribute('contenteditable', 'false')
  for (let i = 0; i < n; i++) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'cr-dot' + (i === shown ? ' on' : '')
    b.setAttribute('aria-label', 'Image ' + (i + 1) + ' of ' + n)
    b.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation() })
    b.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation()
      const { state } = view
      const g = findGroups(state.doc)[k]
      if (!g) return
      const tr = state.tr.setMeta(key, { k, i })
      // a caret inside this carousel would keep its own figure up: move it onto the pick
      if (g.members.some(({ pos, node }) => state.selection.from >= pos && state.selection.to <= pos + node.nodeSize)) {
        tr.setSelection(NodeSelection.create(state.doc, g.members[i].pos))
      }
      view.dispatch(tr)
    })
    row.appendChild(b)
  }
  return row
}
