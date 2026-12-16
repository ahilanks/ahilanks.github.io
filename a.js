/* a.js — minimal, cookie-free page analytics (analytics/worker.js receives it; stats.html shows it).
 * Sends one small beacon per page view, then how long the page was actively read and how far
 * down it was scrolled when the reader leaves. Nothing runs off the live site, or on a device
 * whose owner turned tracking off on stats.html. */
(function () {
  var ENDPOINT = 'https://REPLACE_WITH_WORKER_URL'
  var HOSTS = ['ahilanks.github.io']
  if (ENDPOINT.indexOf('REPLACE') >= 0) return // not deployed yet
  try { if (localStorage.getItem('ak-nt') === '1') return } catch (e) {}
  if (HOSTS.indexOf(location.hostname) < 0 && !window.__akTest) return
  if (navigator.webdriver) return

  function rid() { return (Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 20) }
  var session = null
  try { session = sessionStorage.getItem('ak-s'); if (!session) { session = rid(); sessionStorage.setItem('ak-s', session) } } catch (e) {}
  var id = rid()

  function send(body) {
    var data = JSON.stringify(body)
    try { if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT + '/hit', new Blob([data], { type: 'text/plain' }))) return } catch (e) {}
    try { fetch(ENDPOINT + '/hit', { method: 'POST', body: data, keepalive: true, mode: 'cors', headers: { 'Content-Type': 'text/plain' } }) } catch (e) {}
  }

  send({ t: 'v', id: id, p: location.pathname, ti: document.title, r: document.referrer || '', s: session, w: innerWidth })

  // active reading time: the page is visible and someone touched it in the last minute
  var active = 0, last = Date.now(), lastInput = Date.now(), maxScroll = 0
  function tick() {
    var now = Date.now()
    if (document.visibilityState === 'visible' && now - lastInput < 60000) active += Math.min(now - last, 5000)
    last = now
  }
  setInterval(tick, 1000)
  function input() { lastInput = Date.now() }
  ;['scroll', 'mousemove', 'keydown', 'touchstart', 'click'].forEach(function (ev) { addEventListener(ev, input, { passive: true }) })
  function depth() {
    var h = document.documentElement.scrollHeight - innerHeight
    var pct = h <= 0 ? 100 : Math.round(Math.min(1, scrollY / h) * 100)
    if (pct > maxScroll) maxScroll = pct
  }
  addEventListener('scroll', depth, { passive: true })
  depth()

  var sentAt = -1
  function flush() {
    tick()
    var secs = Math.round(active / 1000)
    if (secs === sentAt && maxScroll === flush.sc) return
    sentAt = secs; flush.sc = maxScroll
    send({ t: 'e', id: id, d: secs, sc: maxScroll })
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') flush() })
  addEventListener('pagehide', flush)
})()
