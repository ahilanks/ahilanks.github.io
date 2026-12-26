/* footnote.js — footnote references + the footnotes region.
 *
 * A footnote reference is an inline atom node rendered as <sup class="fn-ref" data-fn="id">N</sup>.
 * The footnote BODIES live in a region below the article (`#fnList`, a contenteditable list),
 * OUTSIDE the ProseMirror doc — mirroring v1 so the stored `footnotes` field (fnList.innerHTML)
 * round-trips unchanged. The number N is NOT stored in the doc; `reconcileFootnotes()` walks the
 * refs in document order on every update, numbers them, and reorders the body list to match;
 * bodies whose ref was deleted stay in the list, gray and unnumbered (see "orphaned bodies" below).
 */

import { Node } from '../../vendor/lib.bundle.js'
import { $, uid, debounce, toast } from '../dom.js'
import { cleanPastedHTML, insertCleanHTML, insertPlain } from '../paste.js'
import { visibleRect } from './collapsible.js'

/* ----------------------------------------------------------------- the node */
export const FootnoteRef = Node.create({
  name: 'footnoteRef',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return { fnId: { default: '', parseHTML: (el) => el.getAttribute('data-fn') || '' } }
  },
  parseHTML() {
    return [{ tag: 'sup.fn-ref' }]
  },
  renderHTML({ node }) {
    // number is filled in by reconcileFootnotes at render time; storage keeps a placeholder.
    return ['sup', { class: 'fn-ref', 'data-fn': node.attrs.fnId }, '•']
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('sup')
      dom.className = 'fn-ref'
      dom.setAttribute('contenteditable', 'false')
      dom.dataset.fn = node.attrs.fnId
      dom.textContent = '•' // reconcileFootnotes sets the actual number
      return {
        dom,
        update(next) { // keep our dom (and its number); follow an id change (splitSharedRefs)
          if (next.type !== node.type) return false
          if (next.attrs.fnId !== node.attrs.fnId) dom.dataset.fn = next.attrs.fnId
          node = next
          return true
        },
        ignoreMutation() { return true },
      }
    }
  },
  addCommands() {
    return {
      insertFootnoteRef: (fnId) => ({ chain }) =>
        chain().insertContent({ type: this.name, attrs: { fnId } }).run(),
    }
  },
})

/* ----------------------------------------------------- the footnotes region */
// Footnote bodies keep inline formatting plus images (<img> embedded as a data-URI, the
// same way body figures store theirs; publish.js splits them out to media/ files).
const FN_ALLOW = new Set(['P', 'DIV', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'A', 'SUP', 'SUB', 'IMG'])
const FN_ATTRS = { A: ['href', 'target', 'rel'], IMG: ['src', 'alt'] }
const FN_IMG_SRC = /^(https?:|data:image\/|media\/|\.\.?\/|\/)/i
// A comment's anchor in a footnote (comments.js) is kept too: <span class="cmt" data-comment>.
const isCommentSpan = (el) => el.tagName === 'SPAN' && el.hasAttribute('data-comment')
function normalizeFnBody(root) {
  root.querySelectorAll('*').forEach((el) => {
    if (!root.contains(el)) return
    if (isCommentSpan(el)) {
      Array.from(el.attributes).forEach((a) => { if (a.name !== 'class' && a.name !== 'data-comment') el.removeAttribute(a.name) })
      el.className = el.classList.contains('cmt-on') ? 'cmt cmt-on' : 'cmt'
      return
    }
    if (!FN_ALLOW.has(el.tagName)) { el.replaceWith(...el.childNodes); return }
    const keep = FN_ATTRS[el.tagName] || []
    Array.from(el.attributes).forEach((a) => { if (!keep.includes(a.name.toLowerCase())) el.removeAttribute(a.name) })
    // an image we can't show (file:// from a drag, a stripped/blocked src) is just noise
    if (el.tagName === 'IMG' && !FN_IMG_SRC.test(el.getAttribute('src') || '')) el.remove()
  })
}

/* ------------------------------------------------------- images in footnotes
 * A footnote body is a raw contenteditable, so an image is a plain <img> in its HTML
 * (block-styled by CSS). Three ways in — the toolbar image button while a body has
 * focus, pasting an image from the clipboard, dropping an image file — all land here. */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result)
    r.onerror = reject
    r.readAsDataURL(file)
  })
}

// The footnote body that currently owns the caret, or null.
export function activeFootnoteBody() {
  const a = document.activeElement
  return a && a.closest ? a.closest('.fn-body') : null
}

// Snapshot the caret inside `body` so it can be restored after a file dialog stole focus.
function saveRange(body) {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return null
  const r = sel.getRangeAt(0)
  return body.contains(r.commonAncestorContainer) ? r.cloneRange() : null
}

/* Insert an image file into a footnote body. If `range` (or the live caret) is inside the
 * body it goes there via execCommand so Cmd-Z undoes it; otherwise it's appended. */
export async function insertImageIntoFootnote(body, file, range) {
  if (!body || !file || !file.type.startsWith('image/')) return false
  let src
  try { src = await fileToDataUrl(file) } catch (e) { toast("Couldn't read that image"); return false }
  const img = document.createElement('img')
  img.src = src
  img.alt = ''
  const sel = window.getSelection()
  if (!range) range = saveRange(body) // the live caret, if it's already in this body
  if (range && sel) {
    body.focus()
    sel.removeAllRanges(); sel.addRange(range)
    insertCleanHTML(img.outerHTML)
  } else {
    // no caret in the body → append, then park the caret after the image
    body.appendChild(img)
    body.focus()
    if (sel) { const r = document.createRange(); r.setStartAfter(img); r.collapse(true); sel.removeAllRanges(); sel.addRange(r) }
  }
  body.dispatchEvent(new Event('input', { bubbles: true })) // → save
  return true
}

// First image file in a clipboard/drag DataTransfer, or null.
function imageFileFrom(dt) {
  if (!dt) return null
  for (const f of Array.from(dt.files || [])) if (f.type && f.type.startsWith('image/')) return f
  for (const it of Array.from(dt.items || [])) {
    if (it.kind === 'file' && it.type && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) return f }
  }
  return null
}

/* -------------------------------------------------------- links in footnotes
 * A footnote body is a raw contenteditable, so a link is a plain <a href> in its HTML
 * (normalizeFnBody keeps href/target/rel; publish.js copies them out verbatim). links.js
 * owns the popover + preview chip and calls in here whenever a footnote body owns the
 * caret. The edits are the browser's own createLink / unlink: they keep the surrounding
 * <b>/<i> structure intact (an insertHTML wrap splits it and sprinkles &nbsp;) and sit
 * on the native undo stack, so Cmd-Z undoes them like typing. New links then get
 * target=_blank / rel=noopener like the article's link mark. */

// The <a href> enclosing `node` inside `body`, or null (never walks past the body).
function anchorIn(body, node) {
  if (node && node.nodeType === 3) node = node.parentNode
  while (node && node !== body) {
    if (node.tagName === 'A' && node.getAttribute('href')) return node
    node = node.parentNode
  }
  return null
}

function restoreSelection(body, range) {
  body.focus()
  const sel = window.getSelection()
  if (sel && range) { sel.removeAllRanges(); sel.addRange(range) }
}

/* What ⌘K / the link button acts on: the footnote body that owns the caret, the selection
 * inside it, and — if the selection sits inside a link — that link (→ edit instead of
 * wrap). Null when the caret isn't in a footnote body at all. Must be taken BEFORE the
 * popover's input steals focus, since that drops the body's selection. */
export function footnoteLinkContext() {
  const body = activeFootnoteBody()
  if (!body) return null
  const range = saveRange(body)
  const anchor = range ? anchorIn(body, range.commonAncestorContainer) : null
  return { body, range, anchor }
}

// The footnote link the caret currently sits in (drives the preview chip), or null.
export function footnoteAnchorAtSelection() {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return null
  const node = sel.getRangeAt(0).commonAncestorContainer
  const el = node && node.nodeType === 3 ? node.parentNode : node
  const body = el && el.closest ? el.closest('.fn-body') : null
  return body ? anchorIn(body, node) : null
}

// Put the caret back where the popover found it (Escape / cancelled edit).
export function focusFootnoteLinkContext(ctx) { restoreSelection(ctx.body, ctx.range) }

// After a link edit: park the caret just AFTER `after` (the link, so typing on doesn't
// extend it) or else collapse to the selection's end, then tell the draft it changed.
function finishFootnoteLinkEdit(body, after) {
  const sel = window.getSelection()
  if (sel && sel.rangeCount) {
    if (after) { const r = document.createRange(); r.setStartAfter(after); r.collapse(true); sel.removeAllRanges(); sel.addRange(r) }
    else sel.collapseToEnd()
  }
  body.dispatchEvent(new Event('input', { bubbles: true })) // → save
}

/* Apply the popover to a footnote: an empty href unlinks; a selection inside an existing
 * link re-targets that whole link; otherwise the selection is linked (one <a> per inline
 * run when it crosses formatting, as the browser does). Returns whether anything changed. */
export function applyFootnoteLink(ctx, href) {
  const { body, range, anchor } = ctx
  if (!href) return removeFootnoteLink(ctx)
  let r = range
  if (anchor) { r = document.createRange(); r.selectNodeContents(anchor) }
  else if (!r || r.collapsed) return false
  restoreSelection(body, r)
  document.execCommand('createLink', false, href)
  // the link(s) just made carry only href — match the article's link mark
  let last = null
  body.querySelectorAll('a[href]').forEach((a) => {
    if (a.getAttribute('href') !== href) return
    a.setAttribute('target', '_blank')
    a.setAttribute('rel', 'noopener')
    last = a
  })
  finishFootnoteLinkEdit(body, last)
  return true
}

// Unwrap the link the popover was opened on (keeps its text). No link → just refocus.
export function removeFootnoteLink(ctx) {
  const { body, range, anchor } = ctx
  if (!anchor) { restoreSelection(body, range); return false }
  const r = document.createRange(); r.selectNodeContents(anchor)
  restoreSelection(body, r)
  document.execCommand('unlink')
  finishFootnoteLinkEdit(body, null)
  return true
}

function createFnEntry(id) {
  const li = document.createElement('li')
  li.dataset.fn = id
  const num = document.createElement('span'); num.className = 'fn-num'; num.textContent = '.'
  const body = document.createElement('div'); body.className = 'fn-body fn-blank'; body.setAttribute('contenteditable', 'true')
  li.append(num, body)
  return li
}

/* ---------------------------------------------------------- orphaned bodies
 * Footnote BODIES live outside the ProseMirror doc, so deleting a reference must not
 * destroy its text: the <li> stays in the list, gray with a bullet instead of a number
 * ("orphan"), below the numbered notes. Undoing the deletion re-attaches it by fnId;
 * clicking its bullet (shown as × on hover) deletes it for good. An orphan with no text
 * has nothing worth keeping, so it's dropped instead. Orphans are part of
 * fnList.innerHTML, so they persist with the draft — but are skipped at publish time. */

// No words and no image — nothing worth keeping.
function isEmptyBody(body) {
  return !body || (!(body.textContent || '').trim() && !body.querySelector('img'))
}
// The "Footnote text…" placeholder shows on .fn-blank. Kept in JS: CSS can't tell an empty
// body from one whose text sits next to a lone <br> (a line break inside the note).
const markBlank = (body) => { if (body) body.classList.toggle('fn-blank', isEmptyBody(body)) }

/* Enter in a note always starts a new paragraph.
 * Left alone, the browser makes Enter inconsistent in a raw contenteditable: loose text
 * gets a bare <br>, or a <div> after unwrapped text (no gap), so paragraphs only sometimes
 * look like paragraphs. Instead: wrap the body's loose lines into <p>s (a top-level <br>
 * ends one), then split the caret's <p>. Shift+Enter stays a plain line break. */
const BLOCKS = new Set(['P', 'DIV'])
function wrapLooseLines(body) {
  const sel = window.getSelection()
  let caretNode = null, caretOff = 0
  if (sel && sel.rangeCount && body.contains(sel.anchorNode)) {
    caretNode = sel.anchorNode; caretOff = sel.anchorOffset
    if (caretNode === body) { // caret between the body's children → pin it to a node
      const at = body.childNodes[caretOff]
      if (at) { caretNode = at; caretOff = 0 } else { caretNode = null }
    }
  }
  let run = null
  Array.from(body.childNodes).forEach((n) => {
    if (n.nodeType === 1 && BLOCKS.has(n.tagName)) { run = null; return }
    if (n.nodeType === 1 && n.tagName === 'BR') { // a line ends here
      if (!run) { run = document.createElement('p'); body.insertBefore(run, n) }
      if (caretNode === n) { caretNode = run; caretOff = run.childNodes.length }
      n.remove(); run = null; return
    }
    if (!run) { run = document.createElement('p'); body.insertBefore(run, n) }
    run.appendChild(n)
  })
  body.querySelectorAll(':scope > p:empty, :scope > div:empty').forEach((b) => b.appendChild(document.createElement('br')))
  if (!body.firstChild) body.appendChild(document.createElement('p')).appendChild(document.createElement('br'))
  if (!sel) return
  const r = document.createRange()
  if (caretNode && caretNode.isConnected && body.contains(caretNode)) {
    const len = caretNode.nodeType === 3 ? caretNode.length : caretNode.childNodes.length
    r.setStart(caretNode, Math.min(caretOff, len))
  } else {
    r.selectNodeContents(body.lastChild); r.collapse(false)
  }
  r.collapse(true)
  sel.removeAllRanges(); sel.addRange(r)
}
function enterMakesParagraph(e) {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
  const body = e.target.closest && e.target.closest('.fn-body')
  if (!body) return
  e.preventDefault()
  wrapLooseLines(body)
  document.execCommand('defaultParagraphSeparator', false, 'p')
  document.execCommand('insertParagraph') // fires input → save
}

// Delete a footnote entry outright (an orphan's × / Backspace) and save.
function removeFnEntry(li) {
  const fnList = li.parentNode
  if (!fnList) return
  // Removing the focused body fires a synchronous focusout, whose handler (below) may remove
  // this same entry first — so blur up front and bail if that already did the job.
  if (li.contains(document.activeElement)) document.activeElement.blur()
  if (!li.isConnected) return
  li.remove()
  const section = $('footnotes')
  if (section) section.hidden = fnList.children.length === 0
  fnList.dispatchEvent(new Event('input', { bubbles: true })) // → save
}

// Scroll the one scroller (#scrollArea) so `el` sits in the middle of the screen.
function centerOnScreen(el) {
  const area = $('scrollArea')
  if (!area) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); return }
  const a = area.getBoundingClientRect(); const r = el.getBoundingClientRect()
  const top = area.scrollTop + (r.top + r.height / 2) - (a.top + a.height / 2)
  area.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
}

// The highlight on a note (going out) or its marker (coming back). It lights up as the
// glide comes in to land — once the target is near the middle of the screen, or the scroll
// has stopped — rather than at the click, so it's lit when you actually arrive, then holds
// a while after the scroll stops before fading out.
const FLASH_HOLD = 1800 // ms lit after the scroll stops
function flash(el) {
  const area = $('scrollArea')
  const token = (el._fnFlash = {})
  el.classList.remove('fn-flash', 'fn-flash-fade')
  let lit = false
  const light = () => {
    if (lit || el._fnFlash !== token) return
    lit = true
    void el.offsetWidth // restart, if it was already lit
    el.classList.add('fn-flash')
  }
  const near = () => {
    const r = el.getBoundingClientRect()
    const v = area ? area.getBoundingClientRect() : { top: 0, height: window.innerHeight }
    return Math.abs(r.top + r.height / 2 - (v.top + v.height / 2)) < v.height * 0.25
  }
  watchScroll(() => (area ? area.scrollTop : window.scrollY), () => { if (near()) light() }, () => {
    light()
    setTimeout(() => {
      if (el._fnFlash !== token) return // flashed again meanwhile
      el.classList.add('fn-flash-fade')
      setTimeout(() => { if (el._fnFlash === token) el.classList.remove('fn-flash', 'fn-flash-fade') }, 1200)
    }, FLASH_HOLD)
  })
}

// Run `frame` on every animation frame while the scroll moves, then `done` once the position
// has held still for a few frames (a smooth scroll has landed), or after 3s regardless.
function watchScroll(pos, frame, done) {
  let last = pos(); let still = 0; const t0 = performance.now()
  const tick = () => {
    frame()
    const p = pos()
    still = p === last ? still + 1 : 0
    last = p
    if (still >= 8 || performance.now() - t0 > 3000) done()
    else requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

// Take the caret to footnote `id`'s body, centred on screen, with a brief highlight. A note
// in the margin is already beside its marker, so the page only moves if it's out of view.
function revealFootnote(id) {
  const li = document.querySelector(`#fnList li[data-fn="${id}"]`)
  if (!li) return
  li.querySelector('.fn-body').focus({ preventScroll: true })
  if (inMargin()) requestAnimationFrame(() => keepInView(li)) // after the layout places it
  else centerOnScreen(li)
  flash(li)
}

/* ------------------------------------------------------------ notes in the margin
 * Style → Footnotes → Right margin. The notes stay in #fnList, so editing and saving work as
 * usual; CSS moves the list beside the column and each note joins the comment cards' margin
 * layout (comments.js addSource), so notes and comments stack without covering each other.
 * Needs the same room as comment cards: on a narrower window the notes stay at the bottom. */
const MARGIN_ROOM = '(min-width: 1300px)'
let marginWanted = false
let marginRoom = null
let relayout = () => {}

function inMargin() {
  const s = $('surface')
  return !!s && s.classList.contains('fn-side')
}
function keepInView(el) {
  const area = $('scrollArea')
  if (!area) return
  const a = area.getBoundingClientRect(); const r = el.getBoundingClientRect()
  if (r.top < a.top || r.bottom > a.bottom) centerOnScreen(el)
}
function syncMargin() {
  const s = $('surface'); const list = $('fnList')
  if (!s || !list) return
  const on = marginWanted && !!marginRoom && marginRoom.matches
  s.classList.toggle('fn-side', on)
  // back at the bottom: drop everything the margin layout put on the notes (a leftover
  // max-height cap made long notes spill over the ones below)
  if (!on) Array.from(list.children).forEach((li) => {
    clearTimeout(li._fnT)
    li.style.top = ''; li.style.maxHeight = ''; li.style.removeProperty('--fn-ell')
    li.classList.remove('fn-clip', 'fn-sep', 'fn-open', 'fn-closing')
  })
  if (on) endTrip() // a way back is only for the trip down to the bottom of the page
  relayout()
}
export function setFootnotePlacement(place) {
  marginWanted = place === 'margin'
  syncMargin()
}
export function setupFootnoteMargin(editor, comments) {
  marginRoom = window.matchMedia(MARGIN_ROOM)
  marginRoom.addEventListener('change', syncMargin)
  relayout = comments.layout
  // hovering a marker darkens its note. A style rule, since #fnList's HTML is what gets saved.
  const hot = document.createElement('style')
  document.head.appendChild(hot)
  editor.view.dom.addEventListener('mouseover', (e) => {
    const ref = e.target.closest && e.target.closest('.fn-ref')
    hot.textContent = ref ? '.surface.fn-side #fnList li[data-fn="' + CSS.escape(ref.dataset.fn) + '"] { color: var(--text); }' : ''
  })
  editor.view.dom.addEventListener('mouseleave', () => { hot.textContent = '' })
  // a cut-off note opens while you're on it (hover, or editing it) and closes after
  const list = $('fnList')
  const sync = (li) => { if (li) setNoteOpen(li, !!li._peek || li.matches(':hover') || li.contains(document.activeElement)) }
  // resting on a marker in the text for half a second opens its note too
  let peekT = 0
  editor.view.dom.addEventListener('mouseover', (e) => {
    const ref = e.target.closest && e.target.closest('.fn-ref')
    if (!ref || !inMargin()) return
    const li = list.querySelector('li[data-fn="' + CSS.escape(ref.dataset.fn) + '"]')
    if (!li) return
    clearTimeout(peekT)
    peekT = setTimeout(() => { li._peek = true; sync(li) }, 500)
  })
  editor.view.dom.addEventListener('mouseout', (e) => {
    const ref = e.target.closest && e.target.closest('.fn-ref')
    if (!ref || (e.relatedTarget && ref.contains(e.relatedTarget))) return
    clearTimeout(peekT)
    const li = list.querySelector('li[data-fn="' + CSS.escape(ref.dataset.fn) + '"]')
    if (li && li._peek) { li._peek = false; setTimeout(() => sync(li), 250) }
  })
  list.addEventListener('mouseover', (e) => sync(e.target.closest && e.target.closest('li')))
  list.addEventListener('mouseout', (e) => { const li = e.target.closest && e.target.closest('li'); if (li && !li.contains(e.relatedTarget)) setTimeout(() => sync(li), 0) })
  list.addEventListener('focusin', (e) => sync(e.target.closest && e.target.closest('li')))
  list.addEventListener('focusout', (e) => { const li = e.target.closest && e.target.closest('li'); if (li) setTimeout(() => sync(li), 0) })
  comments.addSource({
    deactivate() {},
    entries(sRect) {
      if (!inMargin()) return []
      // orphans have no marker: they wait at the end of the text
      const end = editor.view.dom.getBoundingClientRect().bottom - sRect.top
      // (a note hidden by Focus on section has no box, and no place in the margin)
      return Array.from($('fnList').children).filter((li) => li.getClientRects().length).map((li) => {
        const ref = !li.classList.contains('fn-orphan') && editor.view.dom.querySelector(`.fn-ref[data-fn="${li.dataset.fn}"]`)
        const r = ref ? visibleRect(ref) : null
        return { card: li, active: false, top: r ? r.top - sRect.top : end, bottom: r ? r.bottom - sRect.top : end, left: 0,
          fold: noteLineH(li), fit: (room) => fitNote(li, room) }
      })
    },
  })
  syncMargin()
}

/* A margin note fills the room down to the next card and, if it's longer, stops on a whole
 * line with "…" (CSS); the shared layout gives it one line's worth of room to work with
 * (`fold`), then hands it the room it got (`fit`). Open, it slides to full length over the
 * cards below. None of this is saved: footnotesHTML() strips it. */
function noteLineH(li) {
  const cs = getComputedStyle(li)
  return parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.45 || 20
}
// the bottom of the last whole line of `li` that ends within `room`
function lastLine(li, room) {
  const r = document.createRange()
  r.selectNodeContents(li)
  const top = li.getBoundingClientRect().top
  let best = 0
  for (const b of r.getClientRects()) {
    const y = b.bottom - top
    if (b.height > 0 && y <= room + 0.5 && y > best) best = y
  }
  return Math.ceil(best)
}
function fitNote(li, room) {
  const full = li.scrollHeight
  const lineH = noteLineH(li)
  const cap = Number.isFinite(room) && full > room + 1 ? lastLine(li, room) || lineH : 0
  li._full = full
  li._cap = cap
  li.classList.toggle('fn-clip', !!cap)
  // the next note starts right under this one: a faint rule between them (CSS)
  li.classList.toggle('fn-sep', Number.isFinite(room) && room - (cap || full) < lineH)
  if (!cap) { li.style.maxHeight = ''; li.classList.remove('fn-open', 'fn-closing'); return }
  li.style.setProperty('--fn-ell', (cap - lineH) + 'px')
  if (li.classList.contains('fn-open')) { if (li.style.maxHeight !== 'none') li.style.maxHeight = full + 'px' }
  else li.style.maxHeight = cap + 'px'
}
function setNoteOpen(li, on) {
  if (!li.classList.contains('fn-clip') || on === li.classList.contains('fn-open')) return
  clearTimeout(li._fnT)
  li.classList.toggle('fn-open', on)
  li.classList.toggle('fn-closing', !on)
  if (on) {
    li.style.maxHeight = li.scrollHeight + 'px'
    // settled open: no ceiling, so typing in it never runs out of room
    li._fnT = setTimeout(() => { if (li.classList.contains('fn-open')) li.style.maxHeight = 'none' }, 420)
  } else {
    if (li.style.maxHeight === 'none') { li.style.maxHeight = li.scrollHeight + 'px'; void li.offsetHeight } // slide from where it is
    li.style.maxHeight = li._cap + 'px'
    li._fnT = setTimeout(() => li.classList.remove('fn-closing'), 420)
  }
}

// Caret just after footnote `id`'s marker in the text → the marker's element, or null.
function caretAfterRef(editor, id) {
  let at = -1
  editor.state.doc.descendants((n, p) => {
    if (at < 0 && n.type.name === 'footnoteRef' && n.attrs.fnId === id) at = p
    return at < 0
  })
  if (at < 0) return null
  editor.commands.setTextSelection(at + 1)
  editor.view.focus()
  return editor.view.dom.querySelector(`.fn-ref[data-fn="${id}"]`)
}

// And back from note `id`: home to where you were if you came from there (below), else to
// its marker, centred on screen.
function revealRef(editor, id) {
  if (trip && trip.id === id) { goHome(editor); return }
  endTrip()
  const ref = caretAfterRef(editor, id)
  if (ref) { if (inMargin()) keepInView(ref); else centerOnScreen(ref); flash(ref) }
}

/* ---------------------------------------------------------- the round trip
 * As on the published page (publish.js fnTrip): going to a note — clicking its marker, or
 * inserting a new footnote — remembers where you were and raises a "Back to reading" pill.
 * The pill, the note's number, or Escape in the note brings you back to that exact spot,
 * caret after the marker. The pill drops away if you scroll back up to the text yourself. */
let trip = null // { top, id, left } while you're away at note `id`
let pill = null

function startTrip(id) {
  const area = $('scrollArea')
  trip = { top: area ? area.scrollTop : 0, id, left: false }
  if (pill) pill.hidden = false
}
function endTrip() {
  trip = null
  if (pill) pill.hidden = true
}
function goHome(editor) {
  const t = trip
  endTrip()
  if (!t) return
  const ref = caretAfterRef(editor, t.id)
  const area = $('scrollArea')
  if (area) area.scrollTo({ top: t.top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  if (ref) flash(ref)
}
function setupTrip(editor) {
  pill = document.createElement('button')
  pill.type = 'button'
  pill.className = 'fn-return'
  pill.hidden = true
  pill.innerHTML = '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M6 10.5v-9M2 5.5l4-4 4 4" ' +
    'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>Back to reading'
  pill.addEventListener('mousedown', (e) => e.preventDefault()) // the note keeps focus until we move it
  pill.addEventListener('click', () => goHome(editor))
  document.body.appendChild(pill)
  const area = $('scrollArea')
  if (area) {
    area.addEventListener('scroll', () => {
      if (!trip) return
      if (Math.abs(area.scrollTop - trip.top) > area.clientHeight * 0.6) trip.left = true
      else if (trip.left) endTrip() // back at the text on your own
    }, { passive: true })
  }
}

/* Copying text that holds a footnote marker (copy + paste, not cut) brings the marker's id
 * along, so two markers would share one note: the list can hold it at only one of their
 * numbers, and the other number goes missing (10 → 14). The first marker in the text keeps
 * the note; each later copy gets a new id and its own copy of the note's text, the way a
 * word processor duplicates a copied footnote. Kept out of undo history, so undoing the
 * paste removes the copy (its note then waits as an orphan) instead of re-sharing the id. */
function splitSharedRefs(editor, fnList) {
  const seen = new Set(), dupes = []
  editor.state.doc.descendants((n, pos) => {
    if (n.type.name !== 'footnoteRef') return
    if (seen.has(n.attrs.fnId)) dupes.push({ pos, node: n }); else seen.add(n.attrs.fnId)
  })
  if (!dupes.length) return
  const tr = editor.state.tr
  dupes.forEach(({ pos, node }) => {
    const id = uid()
    tr.setNodeMarkup(pos, null, { ...node.attrs, fnId: id })
    const li = createFnEntry(id)
    const src = fnList.querySelector('li[data-fn="' + CSS.escape(node.attrs.fnId) + '"] .fn-body')
    const body = li.querySelector('.fn-body')
    if (src) body.innerHTML = src.innerHTML
    markBlank(body)
    fnList.appendChild(li)
  })
  tr.setMeta('addToHistory', false)
  editor.view.dispatch(tr)
}

let lastSig = null // null, not '': a draft with no refs must still get one full pass
export function reconcileFootnotes(editor) {
  const fnList = $('fnList'); const section = $('footnotes')
  if (!fnList || !section) return
  splitSharedRefs(editor, fnList)
  fnList.querySelectorAll('.fn-body').forEach((b) => { normalizeFnBody(b); markBlank(b) })
  const refs = Array.from(editor.view.dom.querySelectorAll('.fn-ref'))
  const seen = new Set(refs.map((r) => r.dataset.fn))
  // Number refs before any fast-path bail: a rebuilt nodeview (undo, paste, paragraph
  // redraw) re-renders as the '•' placeholder even when the ref ORDER is unchanged.
  refs.forEach((ref, i) => { ref.textContent = i + 1 })
  // two notes back to back (no text between) read "4,5": a comma before the second (CSS)
  refs.forEach((ref) => {
    const prev = ref.previousSibling
    ref.classList.toggle('fn-after-fn', !!(prev && prev.nodeType === 1 && prev.classList.contains('fn-ref')))
  })
  const sig = refs.map((r) => r.dataset.fn).join('|')
  const entryIds = new Set(Array.from(fnList.children, (li) => li.dataset.fn))
  if (sig === lastSig && refs.every((r) => entryIds.has(r.dataset.fn))) {
    section.hidden = fnList.children.length === 0
    return
  }
  lastSig = sig

  const entries = {}
  Array.from(fnList.children).forEach((li) => (entries[li.dataset.fn] = li))
  // ref gone → keep the body, gray and unnumbered (undo re-attaches it) — unless it's empty
  Object.values(entries).forEach((li) => {
    if (seen.has(li.dataset.fn)) return
    if (isEmptyBody(li.querySelector('.fn-body')) && !li.contains(document.activeElement)) {
      li.remove(); delete entries[li.dataset.fn]; return
    }
    li.classList.add('fn-orphan')
    li.querySelector('.fn-num').textContent = '•'
  })
  refs.forEach((ref, i) => {
    let li = entries[ref.dataset.fn]
    if (!li) { li = createFnEntry(ref.dataset.fn); entries[ref.dataset.fn] = li }
    li.classList.remove('fn-orphan')
    li.querySelector('.fn-num').textContent = (i + 1) + '.'
    fnList.appendChild(li) // append in ref order → correct ordering
  })
  // orphans sink below the numbered notes, keeping their relative order
  fnList.querySelectorAll('li.fn-orphan').forEach((li) => fnList.appendChild(li))
  section.hidden = fnList.children.length === 0
}

export function insertFootnote(editor) {
  const id = uid()
  const fnList = $('fnList')
  if (fnList) fnList.appendChild(createFnEntry(id))
  // No .focus() in the chain: when the article isn't focused (the toolbar button took it),
  // TipTap's focus() re-focuses it a frame later — pulling the caret back out of the new
  // footnote body and scrolling back up to the marker.
  editor.chain().insertContent({ type: 'footnoteRef', attrs: { fnId: id } }).run()
  reconcileFootnotes(editor)
  if (!inMargin()) startTrip(id)
  revealFootnote(id)
}

// Called by main.js: wire buttons, reconcile on updates, click-ref-to-body, and save on body edits.
export function setupFootnotes(editor, onFootnoteEdit) {
  const reconcile = () => reconcileFootnotes(editor)
  editor.on('update', debounce(reconcile, 120))
  const fnList = $('fnList')
  if (fnList) {
    fnList.addEventListener('input', (e) => {
      markBlank(e.target.closest && e.target.closest('.fn-body'))
      if (onFootnoteEdit) onFootnoteEdit()
    })
    // An orphan emptied of its text goes away once the caret leaves it, or straight away on
    // Backspace/Delete (caret then lands at the end of the footnote above).
    fnList.addEventListener('focusout', (e) => {
      const li = e.target.closest && e.target.closest('li.fn-orphan')
      if (li && li.isConnected && isEmptyBody(li.querySelector('.fn-body'))) removeFnEntry(li)
    })
    fnList.addEventListener('keydown', enterMakesParagraph)
    fnList.addEventListener('keydown', (e) => {
      // Escape in the note you came to → back to where you were reading
      if (e.key === 'Escape' && trip) {
        const li = e.target.closest && e.target.closest('li')
        if (li && li.dataset.fn === trip.id) { e.preventDefault(); goHome(editor) }
        return
      }
      // a note in the margin has no trip to come back from: Escape returns to its marker
      if (e.key === 'Escape' && inMargin()) {
        const li = e.target.closest && e.target.closest('li')
        if (li && !li.classList.contains('fn-orphan')) { e.preventDefault(); revealRef(editor, li.dataset.fn) }
        return
      }
      if (e.key !== 'Backspace' && e.key !== 'Delete') return
      const li = e.target.closest && e.target.closest('li.fn-orphan')
      if (!li || !isEmptyBody(li.querySelector('.fn-body'))) return
      e.preventDefault()
      const prev = li.previousElementSibling && li.previousElementSibling.querySelector('.fn-body')
      if (prev) {
        prev.focus({ preventScroll: true })
        const sel = window.getSelection()
        if (sel) { sel.selectAllChildren(prev); sel.collapseToEnd() }
      }
      removeFnEntry(li) // a no-op if leaving it (the focusout above) already removed it
    })
    // Paste into a footnote body: keep the words and inline formatting, drop the source
    // page's styling. (These are raw contenteditable divs — the browser's default paste
    // would inject its spans/fonts/colors verbatim, which normalizeFnBody only cleans up
    // on the next reconcile.)
    fnList.addEventListener('paste', (e) => {
      const cd = e.clipboardData
      if (!cd) return
      e.preventDefault()
      // an image on the clipboard (screenshot, copied picture) → embed it
      const imgFile = imageFileFrom(cd)
      const body = e.target.closest && e.target.closest('.fn-body')
      if (imgFile && body) { insertImageIntoFootnote(body, imgFile); return }
      const html = cd.getData('text/html')
      if (html) {
        const tmp = document.createElement('div')
        tmp.innerHTML = cleanPastedHTML(html)
        normalizeFnBody(tmp) // footnote bodies allow inline formatting only
        insertCleanHTML(tmp.innerHTML)
      } else {
        insertPlain(cd.getData('text/plain') || '')
      }
      if (onFootnoteEdit) onFootnoteEdit()
    })
    // Drop an image file onto a footnote body → embed it there. (An editor-internal drag —
    // a body figure — is already swallowed by main.js's capture-phase drop handler.)
    fnList.addEventListener('dragover', (e) => {
      if (imageFileFrom(e.dataTransfer) && e.target.closest && e.target.closest('.fn-body')) {
        e.preventDefault(); e.dataTransfer.dropEffect = 'copy'
      }
    })
    fnList.addEventListener('drop', (e) => {
      const body = e.target.closest && e.target.closest('.fn-body')
      const f = imageFileFrom(e.dataTransfer)
      if (!body || !f) return
      e.preventDefault()
      let range = null
      if (document.caretRangeFromPoint) range = document.caretRangeFromPoint(e.clientX, e.clientY)
      else if (document.caretPositionFromPoint) {
        const cp = document.caretPositionFromPoint(e.clientX, e.clientY)
        if (cp) { range = document.createRange(); range.setStart(cp.offsetNode, cp.offset); range.collapse(true) }
      }
      if (range && !body.contains(range.commonAncestorContainer)) range = null
      insertImageIntoFootnote(body, f, range)
    })
    // Click an image → select it whole, so Backspace/Delete removes it (a bare click in a
    // contenteditable only puts the caret beside it). A plain click on a link OPENS it in a
    // new tab, as in the article (main.js handleClick); hold any modifier to click INTO it
    // instead — the caret lands inside, the preview chip appears, ⌘K edits the URL.
    fnList.addEventListener('click', (e) => {
      // the number → back to its marker in the text; an orphan's bullet (× on hover) → delete
      const num = e.target.closest && e.target.closest('.fn-num')
      if (num && e.button === 0) {
        const li = num.closest('li')
        if (li.classList.contains('fn-orphan')) removeFnEntry(li)
        else revealRef(editor, li.dataset.fn)
        return
      }
      const a = e.target.closest && e.target.closest('.fn-body a[href]')
      if (a && e.button === 0 && !(e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)) {
        e.preventDefault()
        window.open(a.getAttribute('href'), '_blank', 'noopener')
        return
      }
      if (!(e.target instanceof HTMLImageElement) || !e.target.closest('.fn-body')) return
      const sel = window.getSelection(); if (!sel) return
      const r = document.createRange(); r.selectNode(e.target)
      sel.removeAllRanges(); sel.addRange(r)
    })
    // Toolbar image button while a footnote body has the caret → the picked file goes
    // into that body, not the article. The mousedown must not steal focus (so we can see
    // WHICH body), and the caret is snapshotted because the file dialog will blur it.
    const imageBtn = $('imageBtn'); const imageFileInput = $('imageFileInput')
    if (imageBtn && imageFileInput) {
      let target = null
      imageBtn.addEventListener('mousedown', (e) => {
        const body = activeFootnoteBody()
        if (!body) { target = null; return }
        e.preventDefault()
        target = { body, range: saveRange(body) }
      })
      // capture phase: runs before figures.js's own change listener, which we then stop
      imageFileInput.addEventListener('change', (e) => {
        if (!target) return
        const t = target; target = null
        const file = imageFileInput.files[0]
        imageFileInput.value = ''
        e.stopImmediatePropagation()
        insertImageIntoFootnote(t.body, file, t.range)
      }, true)
      // a click that never reached the input (dialog cancelled) must not leave a stale target
      imageFileInput.addEventListener('cancel', () => { target = null })
    }
  }
  // click a ref → its body, centred on screen, with the way back remembered
  setupTrip(editor)
  const peek = setupPeek(editor)
  editor.view.dom.addEventListener('click', (e) => {
    const ref = e.target.closest && e.target.closest('.fn-ref')
    if (!ref) return
    peek.hide()
    if (!inMargin()) startTrip(ref.dataset.fn)
    revealFootnote(ref.dataset.fn)
  })
  $('footnoteBtn').addEventListener('click', () => insertFootnote(editor))
  $('bubbleFootnote').addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); insertFootnote(editor) })
  reconcile()
}

/* --------------------------------------------------------- hover peek */
// Hovering a ref shows its note in a small card beside it — the same card the published
// page has (publish.js fnPeek). It stays while the pointer is on the ref or the card (a
// short grace covers the gap) and goes when it leaves both. Mouse/trackpad only; a click on
// the ref still makes the round trip to the note.
// The note in the card can be edited in place: it's a copy of the real body (which stays in
// #fnList, where saving, numbering and the word count read it), and every change is copied
// back and announced there as an input, so the draft saves as if typed in the list. It
// carries .fn-body, so ⌘B/⌘I/⌘K format it like a note in the list. While the caret is in
// the card it stays open; it closes when the caret leaves it, or on Escape.
function setupPeek(editor) {
  const none = { hide() {} }
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return none
  const card = document.createElement('div')
  card.className = 'fn-peek'
  card.id = 'fnPeek'
  card.hidden = true
  document.body.appendChild(card)
  let ref = null
  let openT = 0, closeT = 0
  let edit = null // the card's editable copy of the note
  const editing = () => !!edit && card.contains(document.activeElement)
  const realBody = () => {
    const li = ref && document.querySelector(`#fnList li[data-fn="${ref.dataset.fn}"]`)
    return li && li.querySelector('.fn-body')
  }
  const refOf = (el) => (el && el.closest ? el.closest('.ProseMirror .fn-ref') : null)

  function place() {
    if (!ref || !ref.isConnected) { hide(); return }
    const r = ref.getBoundingClientRect()
    const gutter = 16
    const w = Math.min(380, window.innerWidth - gutter * 2)
    card.style.width = w + 'px'
    const h = card.offsetHeight
    const below = window.innerHeight - r.bottom
    const up = below < h + 14 && r.top > below
    card.style.left = Math.max(gutter, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - gutter)) + 'px'
    card.style.top = (up ? r.top - h - 8 : r.bottom + 8) + 'px'
    card.classList.toggle('up', up)
  }
  function show(el) {
    if (inMargin()) return // the note is already right there
    const li = document.querySelector(`#fnList li[data-fn="${el.dataset.fn}"]`)
    const body = li && li.querySelector('.fn-body')
    if (!body) return
    ref = el
    const clone = body.cloneNode(true)
    clone.removeAttribute('id')
    clone.className = 'fn-body fn-peek-body'
    clone.setAttribute('contenteditable', 'true')
    clone.setAttribute('spellcheck', 'true')
    clone.dataset.placeholder = 'Write the footnote…'
    if (isEmptyBody(body)) clone.textContent = ''
    markBlank(clone)
    edit = clone
    card.textContent = ''
    const n = document.createElement('span')
    n.className = 'fn-peek-n'
    n.textContent = (el.textContent || '').trim()
    card.append(n, clone)
    card.hidden = false
    place()
  }
  function hide() {
    clearTimeout(openT); clearTimeout(closeT)
    if (editing()) document.activeElement.blur()
    ref = null; edit = null; card.hidden = true
  }
  // the copy → the real note, then the list's own input handling (save, word count)
  function syncBack() {
    const real = realBody()
    if (!real || !edit) return
    markBlank(edit)
    real.innerHTML = isEmptyBody(edit) ? '' : edit.innerHTML
    real.dispatchEvent(new Event('input', { bubbles: true }))
    if (ref && ref.isConnected) place()
  }
  card.addEventListener('input', syncBack)
  card.addEventListener('paste', (e) => {
    const cd = e.clipboardData
    if (!cd || !edit || !edit.contains(e.target)) return
    e.preventDefault()
    const imgFile = imageFileFrom(cd)
    if (imgFile) { toast('Add images to a footnote down in the list'); return }
    const html = cd.getData('text/html')
    if (html) {
      const tmp = document.createElement('div')
      tmp.innerHTML = cleanPastedHTML(html)
      normalizeFnBody(tmp)
      insertCleanHTML(tmp.innerHTML)
    } else insertPlain(cd.getData('text/plain') || '')
    syncBack()
  })
  // the caret left the card (not for the link box, which edits this note): close it
  card.addEventListener('focusout', () => setTimeout(() => {
    const a = document.activeElement
    if (card.hidden || card.contains(a) || (a && a.closest && a.closest('#linkPop'))) return
    if (!card.matches(':hover')) hide()
  }, 0))
  const keep = () => clearTimeout(closeT)
  const leaveSoon = () => { clearTimeout(openT); clearTimeout(closeT); closeT = setTimeout(hide, 150) }

  document.addEventListener('mouseover', (e) => {
    if (card.contains(e.target)) { keep(); return }
    const el = refOf(e.target)
    if (!el) return
    keep()
    if (el === ref && !card.hidden) return
    if (editing()) return
    clearTimeout(openT)
    openT = setTimeout(() => show(el), ref ? 0 : 60)
  })
  document.addEventListener('mouseout', (e) => {
    const from = refOf(e.target) || (card.contains(e.target) ? card : null)
    if (!from) return
    const to = e.relatedTarget
    if (to && (card.contains(to) || (ref && ref.contains(to)) || refOf(to) === from)) return
    if (editing()) return // typing in it: it stays until the caret leaves
    leaveSoon()
  })
  card.addEventListener('keydown', enterMakesParagraph)
  // as in the list: a plain click on a link opens it in a new tab; hold a modifier to click
  // into it and edit
  card.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]')
    if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    e.preventDefault()
    window.open(a.href, '_blank', 'noopener')
  })
  document.addEventListener('scroll', () => { if (ref) place() }, { capture: true, passive: true })
  window.addEventListener('resize', () => { if (ref) place() })
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || card.hidden) return
    if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#linkPop')) return
    const was = editing()
    hide()
    if (was) editor.commands.focus() // back to the text
  })
  editor.on('update', () => { if (ref && !ref.isConnected) hide() })
  return { hide }
}

// storage helpers
// (the active comment's highlight is editor state, not content)
// (nor is a margin note's position, set by the layout)
export function footnotesHTML() {
  const l = $('fnList')
  if (!l) return ''
  const c = l.cloneNode(true)
  c.querySelectorAll(':scope > li').forEach((li) => {
    li.removeAttribute('style')
    li.classList.remove('fn-clip', 'fn-sep', 'fn-open', 'fn-closing', 'fn-flash', 'fn-flash-fade')
    if (!li.classList.length) li.removeAttribute('class')
  })
  c.querySelectorAll('.fn-blank').forEach((b) => b.classList.remove('fn-blank'))
  c.querySelectorAll('[style=""]').forEach((el) => el.removeAttribute('style'))
  return c.innerHTML.replaceAll('class="cmt cmt-on"', 'class="cmt"')
}
export function loadFootnotesHTML(html, editor) {
  const l = $('fnList'); if (!l) return
  l.innerHTML = html || ''
  endTrip() // another draft: the way back pointed into the old one
  lastSig = null // force a full pass (re-number, drop empty orphans) on the next reconcile
  reconcileFootnotes(editor)
}
