#!/usr/bin/env python3
"""Local editor server.

Serves the project (so the editor and File System Access publish work) AND stores
drafts on disk at .editor-drafts.json. Because every device hits this one server,
the on-disk store is the shared source of truth -> drafts sync across devices while
this Mac is running.

Durability: every save also writes each draft to its own file in ./drafts/ as
<id>.json (lossless) + <id>.md (readable). Embedded images (base64 data-URIs) are
extracted to ./drafts/media/<id>/<hash>.<ext> real files and referenced from the
.md; uploaded videos are POSTed by the editor to /api/media and land in the same
folder. A draft file is only ever removed when there's an EXPLICIT tombstone for it
-- an empty/cleared-browser sync can never delete files. ./drafts/ is its own
PRIVATE git repo (separate from the public site); the editor's "Push" button and a
~5-min timer commit + push it.

The merge is intentionally identical to the client's reconcile(): per draft id the
newest `updated` wins, deletes are tracked as tombstones, and nothing is ever
silently dropped. Started by run-editor.command; safe to run directly:

    python3 editor-server.py [PORT]   # default 8765
"""
import json
import os
import re
import sys
import html as htmlmod
import time
import base64
import hashlib
import shutil
import threading
import subprocess
from urllib.parse import urlparse, parse_qs
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

# Cryptographic timestamping of published versions (provenance.py). Optional: if the
# `opentimestamps` package is missing the drafts server still runs, publish just can't stamp.
import diagram_ai  # Claude-made diagrams (/api/diagram)
try:
    import provenance
except Exception as _e:  # pragma: no cover
    provenance = None
    sys.stderr.write(f"[proofs] timestamping unavailable: {_e}\n")

ROOT = os.path.dirname(os.path.abspath(__file__))
STORE_PATH = os.path.join(ROOT, "drafts", ".editor-drafts.json")
DRAFTS_DIR = os.path.join(ROOT, "drafts")
MEDIA_DIR = os.path.join(DRAFTS_DIR, "media")
LOCK = threading.Lock()      # serialize read-modify-write so concurrent saves can't clobber
GIT_LOCK = threading.Lock()  # serialize git operations
AUTO_PUSH_SECONDS = 300      # ~5 minutes
PROOF_UPGRADE_SECONDS = 900  # re-check pending Bitcoin timestamps every ~15 minutes
PUBLISH_STATE_PATH = os.path.join(ROOT, "drafts", ".publish-state.json")  # private: draft share tokens
PROOF_LOCK = threading.Lock()
SITE_GIT_LOCK = threading.Lock()   # serialize commits/pushes of the public site repo (ROOT)
# Paths the editor may write when publishing (everything else on the site is hand-edited).
PUBLISH_PATH_RE = re.compile(r"^(writings/(p/|media/)?[A-Za-z0-9_\-.]+\.[A-Za-z0-9]+|media/[A-Za-z0-9_\-.]+\.[A-Za-z0-9]+|writings\.html)$")
GITHUB_FILE_LIMIT = 95 * 1024 * 1024  # keep files >95MB out of git (GitHub rejects >100MB); they stay durable-local-only
MIME_EXT = {
    "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif",
    "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif", "image/bmp": "bmp",
}
IMG_FILE_RE = re.compile(r"^[0-9a-f]{12}\.(png|jpg|jpeg|gif|webp|svg|avif|bmp|bin)$")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_\-]+$")
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9_\-.]+$")
GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "Ahilan Karuppusami",
    "GIT_AUTHOR_EMAIL": "ahilanks101@gmail.com",
    "GIT_COMMITTER_NAME": "Ahilan Karuppusami",
    "GIT_COMMITTER_EMAIL": "ahilanks101@gmail.com",
    # a stalled connection to GitHub gives up instead of hanging (and holding GIT_LOCK) forever
    "GIT_HTTP_LOW_SPEED_LIMIT": "1000",
    "GIT_HTTP_LOW_SPEED_TIME": "30",
    "GIT_TERMINAL_PROMPT": "0",
}
LAST_PUSH = {"time": None, "ok": None, "detail": "not pushed yet this session"}


def load_store():
    try:
        with open(STORE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    data.setdefault("drafts", {})
    data.setdefault("deleted", {})
    return data


def save_store(data):
    # write to a temp file then atomically replace, so a crash mid-write never
    # leaves a truncated drafts file.
    tmp = STORE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, STORE_PATH)
    # mirror to per-draft files for durability (best-effort; never fatal)
    try:
        sync_draft_files(data)
    except Exception as e:
        sys.stderr.write(f"[drafts] file sync failed: {e}\n")


def merge(store, incoming):
    drafts = store["drafts"]
    deleted = store["deleted"]
    in_drafts = incoming.get("drafts") or {}
    in_deleted = incoming.get("deleted") or {}

    # 1) tombstones: newest deletion wins
    for _id, ts in in_deleted.items():
        try:
            ts = float(ts)
        except (TypeError, ValueError):
            continue
        if _id not in deleted or ts > deleted[_id]:
            deleted[_id] = ts

    # 2) drafts: newest edit wins, honoring tombstones
    for _id, d in in_drafts.items():
        if not isinstance(d, dict):
            continue
        up = d.get("updated") or 0
        tomb = deleted.get(_id, 0)
        if tomb and up <= tomb:            # deleted at/after this version -> skip
            continue
        cur = drafts.get(_id)
        if cur is None or up > (cur.get("updated") or 0):
            if cur is not None and cur.get("created") and not d.get("created"):
                d["created"] = cur["created"]          # `created` is sticky
            drafts[_id] = d
        elif d.get("created") and not cur.get("created"):
            cur["created"] = d["created"]
        if tomb and up > tomb:             # re-created by a newer edit elsewhere
            deleted.pop(_id, None)

    # 3) drop any stored draft a tombstone now supersedes
    for _id, ts in list(deleted.items()):
        d = drafts.get(_id)
        if d is not None and (d.get("updated") or 0) <= ts:
            drafts.pop(_id, None)

    # 4) the drafts menu's folders + order (one object): newest arrangement wins
    lay = incoming.get("layout")
    if isinstance(lay, dict) and (lay.get("updated") or 0) > ((store.get("layout") or {}).get("updated") or 0):
        store["layout"] = lay

    return store


def folder_of(layout):
    """draft id -> its folder's directory name in drafts/ ("" = the top level), from the
    menu layout {folders: [{id, name}], order: {folder id: [draft ids]}}."""
    out = {}
    if not isinstance(layout, dict):
        return out
    order = layout.get("order") or {}
    for f in layout.get("folders") or []:
        fid = (f or {}).get("id") if isinstance(f, dict) else None
        if not fid or not SAFE_ID_RE.match(fid) or fid == "media":
            continue
        for _id in order.get(fid) or []:
            if isinstance(_id, str):
                out.setdefault(_id, fid)
    return out


# ---------------------------------------------------------------------------
# Per-draft file mirror (durable, human-readable, git-backed)
# ---------------------------------------------------------------------------

def strip_html(s):
    return htmlmod.unescape(re.sub(r"<[^>]+>", "", s or "")).strip()


def slugify_title(title, fallback=""):
    """Filename-safe slug from a draft title (falls back to `fallback` when empty)."""
    t = strip_html(title or "").lower()
    t = re.sub(r"[^a-z0-9]+", "-", t)
    t = re.sub(r"-{2,}", "-", t).strip("-")
    return t[:80].strip("-") or fallback


def fmt_time(ms):
    if not ms:
        return "—"
    try:
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(ms / 1000))
    except Exception:
        return str(ms)


def human_now():
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())


def wordcount(body_html):
    return len(strip_html(body_html).split())


def media_dir(draft_id):
    return os.path.join(MEDIA_DIR, draft_id)


def externalize_media(draft_id, body):
    """Rewrite a draft body for the .md: extract base64 <img> data-URIs to real
    files under drafts/media/<id>/ and point at them; turn each uploaded <video>
    figure into a markdown link to its media file (if the editor uploaded it).
    Returns (rewritten_body, set_of_referenced_media_filenames)."""
    used = set()
    d = media_dir(draft_id)

    def img_sub(m):
        mime = m.group(1).lower()
        b64 = re.sub(r"\s+", "", m.group(2))
        try:
            raw = base64.b64decode(b64)
        except Exception:
            return m.group(0)
        h = hashlib.sha1(raw).hexdigest()[:12]
        ext = MIME_EXT.get(mime, "bin")
        fname = f"{h}.{ext}"
        os.makedirs(d, exist_ok=True)
        fp = os.path.join(d, fname)
        if not os.path.exists(fp):
            with open(fp, "wb") as f:
                f.write(raw)
        used.add(fname)
        return f'src="media/{draft_id}/{fname}"'

    body = re.sub(r'src="data:(image/[A-Za-z0-9.+\-]+);base64,([A-Za-z0-9+/=\s]+)"', img_sub, body)

    def vid_sub(m):
        vid = m.group(1)
        fname = None
        if os.path.isdir(d):
            for f in os.listdir(d):
                if f.startswith(vid + "."):
                    fname = f
                    break
        if fname:
            used.add(fname)
            return f"\n\n▶ video: `media/{draft_id}/{fname}` (kept local-only — durable on disk, not in this repo)\n\n"
        return "\n\n▶ video (local-only)\n\n"

    body = body.replace('src="/drafts/media/', 'src="media/')  # stored GIFs (save_gif), .md-relative

    body = re.sub(r'<figure[^>]*data-vid="([A-Za-z0-9_\-]+)"[^>]*>.*?</figure>', vid_sub, body, flags=re.S)
    return body, used


def prune_media(draft_id, used):
    """Remove extracted image files for this draft that are no longer referenced.
    Only touches hash-named image files; never removes uploaded videos."""
    d = media_dir(draft_id)
    if not os.path.isdir(d):
        return
    for f in os.listdir(d):
        if IMG_FILE_RE.match(f) and f not in used:
            try:
                os.remove(os.path.join(d, f))
            except OSError:
                pass


def html_to_markdown(s):
    if not s:
        return ""
    # any leftover data-URI images (shouldn't happen after externalize) -> placeholder
    s = re.sub(r'<img[^>]*src="data:[^"]*"[^>]*>', "![embedded image — full data in .json]()", s, flags=re.I)
    s = re.sub(r'<img[^>]*src="([^"]*)"[^>]*>', r"![](\1)", s, flags=re.I)
    for lvl in (1, 2, 3, 4):
        s = re.sub(rf"<h{lvl}[^>]*>(.*?)</h{lvl}>",
                   lambda m, l=lvl: f'\n\n{"#" * l} ' + strip_html(m.group(1)).strip() + "\n\n",
                   s, flags=re.I | re.S)
    s = re.sub(r"<blockquote[^>]*>(.*?)</blockquote>",
               lambda m: "\n\n> " + re.sub(r"\s+", " ", strip_html(m.group(1))).strip() + "\n\n",
               s, flags=re.I | re.S)
    s = re.sub(r"<sup[^>]*>(.*?)</sup>", lambda m: "[^" + strip_html(m.group(1)).strip() + "]", s, flags=re.I | re.S)
    s = re.sub(r'<a[^>]*href="([^"]*)"[^>]*>(.*?)</a>', lambda m: f"[{strip_html(m.group(2))}]({m.group(1)})", s, flags=re.I | re.S)
    s = re.sub(r"</?(strong|b)>", "**", s, flags=re.I)
    s = re.sub(r"</?(em|i)>", "*", s, flags=re.I)
    s = re.sub(r"<li[^>]*>(.*?)</li>", lambda m: "\n- " + strip_html(m.group(1)).strip(), s, flags=re.I | re.S)
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"</p\s*>", "\n\n", s, flags=re.I)
    s = re.sub(r"</div\s*>", "\n\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)          # strip any remaining tags
    s = htmlmod.unescape(s)
    s = re.sub(r"[ \t]+\n", "\n", s)
    s = re.sub(r"\n{3,}", "\n\n", s)
    return s.strip()


def parse_footnote_bodies(fn_html):
    """Parse the serialized #fnList HTML (stored in a draft's `footnotes` field)
    into {data_fn: body_html}. Each item looks like
    <li data-fn="X"><span class="fn-num">1.</span><div class="fn-body">…</div></li>."""
    out = {}
    for m in re.finditer(r'<li[^>]*\bdata-fn="([^"]*)"[^>]*>(.*?)</li>', fn_html or "", re.S | re.I):
        data_fn, inner = m.group(1), m.group(2)
        # fn-body is the last element in the <li>; grab greedily to the final </div>
        bm = re.search(r'<div[^>]*\bfn-body\b[^>]*>(.*)</div>', inner, re.S | re.I)
        body = bm.group(1) if bm else re.sub(r'<span[^>]*\bfn-num\b[^>]*>.*?</span>', "", inner, flags=re.S | re.I)
        out[data_fn] = body
    return out


def footnote_body_markdown(body_html):
    """Footnotes are inline-sized: convert to markdown then collapse to one line so
    the GFM `[^n]: …` definition stays valid on GitHub."""
    md = html_to_markdown(body_html)
    return re.sub(r"\s+", " ", md).strip()


def draft_to_markdown(_id, d):
    title = strip_html(d.get("title") or "")
    subtitle = strip_html(d.get("subtitle") or "")
    fm = [
        "---",
        f"id: {_id}",
        f"title: {json.dumps(title, ensure_ascii=False)}",
        f"subtitle: {json.dumps(subtitle, ensure_ascii=False)}",
        f"updated: {fmt_time(d.get('updated') or 0)}",
        "---",
        "",
    ]
    ext_body, used = externalize_media(_id, d.get("body") or "")
    prune_media(_id, used)

    # Footnotes: number the refs in first-appearance order and match each to its body
    # by data-fn, so GitHub renders proper [^n] links + a definition list. (getHTML only
    # serialises the ref as a bullet '•' and keeps the bodies in a separate `footnotes`
    # field, so without this the .md loses footnotes entirely.)
    fn_bodies = parse_footnote_bodies(d.get("footnotes") or "")
    num_of = {}
    ref_order = []

    def _number_ref(m):
        tag = m.group(0)
        km = re.search(r'data-fn="([^"]*)"', tag)
        key = km.group(1) if km else f"__{len(num_of)}"
        if key not in num_of:
            num_of[key] = len(num_of) + 1
            ref_order.append(key)
        return f"[^{num_of[key]}]"

    ext_body = re.sub(r'<sup[^>]*\bfn-ref\b[^>]*>.*?</sup>', _number_ref, ext_body, flags=re.I | re.S)

    parts = []
    if title:
        parts.append(f"# {title}")
    if subtitle:
        parts.append(f"*{subtitle}*")
    body = html_to_markdown(ext_body)
    if body:
        parts.append(body)

    if ref_order:
        defs = []
        for key in ref_order:
            body_md = footnote_body_markdown(fn_bodies.get(key, ""))
            defs.append(f"[^{num_of[key]}]: {body_md}" if body_md else f"[^{num_of[key]}]:")
        parts.append("\n".join(defs))

    return "\n".join(fm) + "\n\n".join(parts).strip() + "\n"


def write_if_changed(path, content):
    try:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                if f.read() == content:
                    return False
    except Exception:
        pass
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return True


def _draft_file_names():
    """Draft files' paths relative to drafts/: the top level plus one level of folders
    (technical/, non-technical/ …) — never media/ or dot-directories."""
    out = []
    try:
        names = os.listdir(DRAFTS_DIR)
    except OSError:
        return out
    for fn in names:
        if fn.startswith("."):            # skip .editor-drafts.json, .git, .DS_Store, etc.
            continue
        full = os.path.join(DRAFTS_DIR, fn)
        if os.path.isdir(full):
            if fn == "media":
                continue
            try:
                out += [fn + "/" + sub for sub in os.listdir(full) if not sub.startswith(".")]
            except OSError:
                pass
        else:
            out.append(fn)
    return out


def existing_id_files():
    """Map draft id -> set of file stems (path relative to drafts/ without .md/.json, e.g.
    "technical/my-draft") already on disk, read from each file's own id (json: the `id`
    key; md: the `id:` frontmatter line). Lets us find a draft's current files after its
    title (and so its slug) or its folder changed."""
    id_to_stems = {}
    for fn in _draft_file_names():
        stem, ext = os.path.splitext(fn)
        if ext not in (".md", ".json"):
            continue
        path = os.path.join(DRAFTS_DIR, fn)
        _id = None
        try:
            if ext == ".json":
                with open(path, "r", encoding="utf-8") as f:
                    _id = (json.load(f) or {}).get("id")
            else:
                with open(path, "r", encoding="utf-8") as f:
                    head = f.read(1000)
                mm = re.search(r"(?m)^id:\s*(\S+)\s*$", head)
                if mm:
                    _id = mm.group(1)
        except (OSError, ValueError):
            _id = None
        if _id:
            id_to_stems.setdefault(_id, set()).add(stem)
    return id_to_stems


def assign_slugs(drafts):
    """Deterministic id -> filename-stem map. Slug is the title; on a collision the
    later id (sorted) keeps the plain slug and the other gets a `-<id>` suffix."""
    taken = {}          # stem -> id
    id_to_slug = {}
    for _id, d in sorted(drafts.items()):
        if not isinstance(d, dict):
            continue
        base = slugify_title(d.get("title") or "", fallback=_id)
        slug = base
        if taken.get(slug, _id) != _id:      # already claimed by a different draft
            slug = f"{base}-{_id}"
        taken[slug] = _id
        id_to_slug[_id] = slug
    return id_to_slug


def sync_draft_files(data):
    """Mirror the store into ./drafts/. Writes/updates a <folder>/<title-slug>.md/.json for
    every present draft (folder from the menu layout; unsorted drafts at the top level);
    removes files ONLY for (a) a still-present draft whose slug or folder changed — after
    its new files are written — or (b) an id with an explicit tombstone.
    Never deletes a file merely because it's absent from `drafts` (anti-data-loss)."""
    os.makedirs(DRAFTS_DIR, exist_ok=True)
    drafts = data.get("drafts", {}) or {}
    deleted = data.get("deleted", {}) or {}
    folders = folder_of(data.get("layout"))

    # stems are paths relative to drafts/: "slug" or "folder/slug"
    id_to_slug = {_id: (folders[_id] + "/" + slug if folders.get(_id) else slug)
                  for _id, slug in assign_slugs(drafts).items()}
    live_stems = set(id_to_slug.values())     # stems a present draft legitimately owns now
    on_disk = existing_id_files()

    # 1) write the current (slug-named) files for every present draft
    for _id, d in drafts.items():
        if not isinstance(d, dict):
            continue
        slug = id_to_slug[_id]
        if "/" in slug:
            os.makedirs(os.path.join(DRAFTS_DIR, slug.split("/")[0]), exist_ok=True)
        write_if_changed(os.path.join(DRAFTS_DIR, f"{slug}.json"),
                         json.dumps(d, ensure_ascii=False, indent=2) + "\n")
        md = draft_to_markdown(_id, d)
        if "/" in slug:   # one folder down: its media links reach back up to drafts/media/
            md = md.replace('src="media/', 'src="../media/').replace("](media/", "](../media/").replace("`media/", "`../media/")
        write_if_changed(os.path.join(DRAFTS_DIR, f"{slug}.md"), md)

    def _remove_stem(stem):
        # never delete a stem another present draft currently owns
        if stem in live_stems:
            return
        for ext in (".json", ".md"):
            p = os.path.join(DRAFTS_DIR, f"{stem}{ext}")
            if os.path.exists(p):
                try:
                    os.remove(p)
                except OSError:
                    pass

    # 2) rename cleanup: drop stale stems for a still-present draft (new files just written)
    for _id, slug in id_to_slug.items():
        for stem in on_disk.get(_id, set()):
            if stem != slug:
                _remove_stem(stem)

    # 3) explicit-tombstone-only deletion (files + that draft's media folder)
    for _id in deleted:
        if _id in drafts:
            continue
        for stem in on_disk.get(_id, set()) | {_id}:   # include legacy id-named files
            _remove_stem(stem)
        md = media_dir(_id)
        if os.path.isdir(md):
            shutil.rmtree(md, ignore_errors=True)

    # index: grouped by folder, in the menu's order (unsorted drafts first, newest first)
    def _line(_id):
        d = drafts[_id]
        title = strip_html(d.get("title") or "") or "(untitled)"
        slug = id_to_slug[_id]
        return (f"- **{title}** — {wordcount(d.get('body') or '')} words — "
                f"updated {fmt_time(d.get('updated') or 0)} — "
                f"[`.md`]({slug}.md) · [`.json`]({slug}.json)")
    lines = ["# Drafts index", ""]
    if not drafts:
        lines.append("_No drafts yet._")
    else:
        layout = data.get("layout") if isinstance(data.get("layout"), dict) else {}
        order = layout.get("order") or {}
        unsorted = sorted((i for i in drafts if not folders.get(i)), key=lambda i: -((drafts[i] or {}).get("updated") or 0))
        if unsorted:
            if folders:
                lines += ["## Unsorted", ""]
            lines += [_line(i) for i in unsorted]
        for f in layout.get("folders") or []:
            fid = f.get("id") if isinstance(f, dict) else None
            ids = [i for i in (order.get(fid) or []) if i in drafts and folders.get(i) == fid]
            if ids:
                lines += ["", "## " + str(f.get("name") or fid), ""] + [_line(i) for i in ids]
    write_if_changed(os.path.join(DRAFTS_DIR, "index.md"), "\n".join(lines) + "\n")


# ---------------------------------------------------------------------------
# Git push (to the private drafts repo)
# ---------------------------------------------------------------------------

def _git(args, **kw):
    return subprocess.run(["git", *args], cwd=DRAFTS_DIR, env=GIT_ENV,
                          capture_output=True, text=True, **kw)


def _add_local_ignore(rel):
    """Add a path to the drafts repo's local (uncommitted) ignore list."""
    excl = os.path.join(DRAFTS_DIR, ".git", "info", "exclude")
    try:
        existing = ""
        if os.path.exists(excl):
            with open(excl, "r", encoding="utf-8") as f:
                existing = f.read()
        if rel not in existing.split("\n"):
            with open(excl, "a", encoding="utf-8") as f:
                if existing and not existing.endswith("\n"):
                    f.write("\n")
                f.write(rel + "\n")
    except OSError:
        pass


def _exclude_oversized():
    """Unstage (and locally ignore) any staged file over GitHub's size cap, so the
    push can never be rejected. Those files stay as durable local files in drafts/.
    Returns the list of paths kept local-only."""
    staged = _git(["diff", "--cached", "--name-only", "-z"]).stdout.split("\0")
    kept = []
    for rel in staged:
        rel = rel.strip()
        if not rel:
            continue
        fp = os.path.join(DRAFTS_DIR, rel)
        try:
            if os.path.getsize(fp) > GITHUB_FILE_LIMIT:
                _git(["reset", "-q", "--", rel])                              # unstage new file
                _git(["rm", "--cached", "-q", "--ignore-unmatch", "--", rel])  # untrack if it was committed before
                _add_local_ignore(rel)                                        # skip it on future adds
                kept.append(rel)
        except OSError:
            pass
    return kept


def git_sync(reason="update"):
    """Commit any changes in ./drafts/ and push to the private remote.

    Two steps, reported separately so a bad connection can't hide that the work is safe:
    the commit is the LOCAL backup (the draft files on disk + a snapshot in drafts/.git,
    which History → Versions reads), the push copies it to GitHub. With no internet the
    commit still happens; the unpushed commits go up on the next backup or auto-push.
    A manual backup gives GitHub 25s (spotty wifi shouldn't freeze the button for two
    minutes); the background auto-push keeps the longer 120s."""
    if not os.path.isdir(os.path.join(DRAFTS_DIR, ".git")):
        LAST_PUSH.update(time=human_now(), ok=False, local=False, detail="drafts/ is not a git repo")
        return dict(LAST_PUSH)
    with GIT_LOCK:
        try:
            _git(["add", "-A"])
            kept_local = _exclude_oversized()   # never let a >95MB file break the push
            status = _git(["status", "--porcelain"]).stdout.strip()
            committed = False
            local = True                         # nothing changed = already saved locally
            if status:
                c = _git(["commit", "-m", f"drafts: {reason} ({human_now()})"])
                committed = c.returncode == 0
                local = committed
            try:
                push = _git(["push", "origin", "main"], timeout=25 if reason == "manual" else 120)  # never hold GIT_LOCK forever
            except subprocess.TimeoutExpired:
                push = subprocess.CompletedProcess([], 1, "", "timed out talking to GitHub (will retry)")
            ok = push.returncode == 0
            if ok:
                detail = f"pushed ({reason})" if committed else f"up to date ({reason})"
            else:
                err = (push.stderr or "").strip()
                offline = bool(re.search(r"timed out|could not resolve|unable to access|network|connection|ssl|early eof", err, re.I))
                why = "no internet" if offline else (err.splitlines()[-1] if err else "unknown error")
                detail = ("saved locally; GitHub upload failed (" + why + "), will retry automatically") if local \
                    else "push failed: " + (err or "unknown error")
            if kept_local:
                detail += f"; {len(kept_local)} large file(s) too big for GitHub — kept local-only"
            LAST_PUSH.update(time=human_now(), ok=ok, local=local, local_ts=int(time.time()) if local else LAST_PUSH.get("local_ts"), detail=detail)
        except Exception as e:
            LAST_PUSH.update(time=human_now(), ok=False, local=False, detail=f"error: {e}")
    return dict(LAST_PUSH)


def push_status():
    """LAST_PUSH plus live git truth: synced (nothing left to push) and the
    epoch time of the last successful push (upstream head's commit time —
    commits here happen right before pushing, so it's the push time)."""
    s = dict(LAST_PUSH)
    s["synced"] = False
    s["last_push_ts"] = None
    if not os.path.isdir(os.path.join(DRAFTS_DIR, ".git")):
        return s
    try:
        with GIT_LOCK:
            dirty = bool(_git(["status", "--porcelain"]).stdout.strip())
            ahead = _git(["rev-list", "--count", "@{u}..HEAD"])
            up_ts = _git(["log", "-1", "--format=%ct", "@{u}"])
            head_ts = _git(["log", "-1", "--format=%ct", "HEAD"])  # newest local snapshot
        ahead_n = int(ahead.stdout.strip() or "0") if ahead.returncode == 0 else 1
        s["synced"] = (not dirty) and ahead_n == 0
        s["unpushed"] = ahead_n  # local snapshots waiting for GitHub
        if up_ts.returncode == 0 and up_ts.stdout.strip():
            s["last_push_ts"] = int(up_ts.stdout.strip())
        if head_ts.returncode == 0 and head_ts.stdout.strip():
            s["local_ts"] = int(head_ts.stdout.strip())
        s["dirty"] = dirty  # edits on disk since that snapshot
    except Exception:
        pass
    return s


INLINE_SRC_RE = re.compile(r"""(src|poster)=(["'])data:[^"']*\2""")
SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")


_PATH_IDS = {}  # (path, first commit) -> the draft id that file held


def _draft_json_paths(draft_id):
    """Every .json path in the drafts repo's history that held this draft. Files are named
    by the title's slug, so a draft moves between paths as its title changes; git's rename
    detection can't be relied on for these (multi-MB files), so we read each path's id."""
    with GIT_LOCK:
        r = _git(["log", "--format=%x00%H", "--name-only", "--no-renames", "--diff-filter=A", "--", "*.json"])
    paths = []
    for chunk in r.stdout.split("\0"):
        lines = [l.strip() for l in chunk.strip().split("\n") if l.strip()]
        if len(lines) < 2:
            continue
        sha = lines[0]
        for name in lines[1:]:
            parts = name.split("/")
            # top-level draft files, or one folder down (technical/…); never media/ or dot-paths
            if len(parts) > 2 or parts[0] == "media" or any(p.startswith(".") for p in parts):
                continue
            key = (name, sha)
            if key not in _PATH_IDS:
                with GIT_LOCK:
                    head = subprocess.run(["git", "cat-file", "-p", sha + ":" + name], cwd=DRAFTS_DIR, env=GIT_ENV,
                                          capture_output=True, timeout=20).stdout[:400].decode("utf-8", "replace")
                m = re.search(r'"id"\s*:\s*"([^"]+)"', head)
                _PATH_IDS[key] = m.group(1) if m else ""
            if _PATH_IDS[key] == draft_id and name not in paths:
                paths.append(name)
    return paths


def draft_versions(draft_id):
    """Every commit (push) that changed this draft, newest first, across the paths it has
    lived at. → [{sha, ts, kind, path}]  kind: "manual" | "auto" | other."""
    if not os.path.isdir(os.path.join(DRAFTS_DIR, ".git")):
        return []
    paths = _draft_json_paths(draft_id)
    if not paths:
        return []
    with GIT_LOCK:
        r = _git(["log", "--format=%x00%H%x09%ct%x09%s", "--name-status", "--no-renames", "--", *paths])
    out = []
    for chunk in r.stdout.split("\0"):
        lines = [l for l in chunk.strip().split("\n") if l.strip()]
        if not lines:
            continue
        head = lines[0].split("\t")
        if len(head) < 3:
            continue
        sha, ts, subj = head[0], int(head[1]), head[2]
        # the path the draft is at after this commit (a commit that only deletes it isn't a version)
        kept = [l.split("\t", 1)[1] for l in lines[1:] if "\t" in l and l[0] in "AM" and l.split("\t", 1)[1] in paths]
        if not kept:
            continue
        m = re.match(r"drafts: (\w+)", subj)
        out.append({"sha": sha, "ts": ts, "kind": m.group(1) if m else "other", "path": kept[0]})
    return out


def draft_version(draft_id, sha, full=False):
    """The draft as it was at commit `sha` (images' inline data stripped — it's for reading
    and diffing; restoring keeps the media files, which are content-addressed)."""
    if not SHA_RE.match(sha or ""):
        return 400, {"error": "bad sha"}
    v = next((x for x in draft_versions(draft_id) if x["sha"].startswith(sha)), None)
    if not v:
        return 404, {"error": "no such version of this draft"}
    with GIT_LOCK:
        r = _git(["show", v["sha"] + ":" + v["path"]])
    if r.returncode != 0:
        return 404, {"error": "couldn't read that version"}
    try:
        d = json.loads(r.stdout)
    except ValueError:
        return 500, {"error": "that version isn't valid JSON"}
    if d.get("id") != draft_id:
        return 404, {"error": "that file belonged to another draft"}
    for k in ("body", "footnotes") if not full else ():
        if isinstance(d.get(k), str):
            d[k] = INLINE_SRC_RE.sub(r'\1=\2\2 data-was-inline="1"', d[k])
    d["version"] = {"sha": v["sha"], "ts": v["ts"], "kind": v["kind"]}
    return 200, d


def auto_push_loop():
    while True:
        time.sleep(AUTO_PUSH_SECONDS)
        try:
            git_sync("auto")
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Publish state (private) + proof upgrades
# ---------------------------------------------------------------------------

VERSION_MARKS_PATH = os.path.join(DRAFTS_DIR, ".version-marks.json")  # backed up with the drafts


def load_version_marks():
    """Starred / named versions (History → Versions): {draft_id: {sha: {"star": bool, "name": str}}}."""
    try:
        with open(VERSION_MARKS_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, ValueError):
        data = {}
    return data if isinstance(data, dict) else {}


def set_version_mark(draft_id, sha, star=None, name=None):
    with LOCK:
        data = load_version_marks()
        marks = data.setdefault(draft_id, {})
        m = dict(marks.get(sha) or {})
        if star is not None:
            m["star"] = bool(star)
        if name is not None:
            m["name"] = str(name).strip()[:120]
        if m.get("star") or m.get("name"):
            marks[sha] = {"star": bool(m.get("star")), "name": m.get("name") or ""}
        else:
            marks.pop(sha, None)
        if not marks:
            data.pop(draft_id, None)
        tmp = VERSION_MARKS_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, sort_keys=True)
        os.replace(tmp, VERSION_MARKS_PATH)
        return data.get(draft_id, {})


def load_publish_state():
    """Per-draft publish bookkeeping that must NOT be public: the unlisted share token
    of each draft ({"shares": {draft_id: latest token},
    "shareVersions": {draft_id: [{n, token, created}]}}). Lives in drafts/ (private repo)."""
    try:
        with open(PUBLISH_STATE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    data.setdefault("shares", {})
    return data


def save_publish_state(data):
    os.makedirs(os.path.dirname(PUBLISH_STATE_PATH), exist_ok=True)
    tmp = PUBLISH_STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, PUBLISH_STATE_PATH)


def _site_git(args):
    return subprocess.run(["git", *args], cwd=ROOT, env=GIT_ENV, capture_output=True, text=True)


def site_commit_push(paths, message):
    """Stage exactly `paths` in the public site repo, commit them (pathspec commit, so
    unrelated staged/unstaged work is left alone) and push origin main."""
    if not os.path.isdir(os.path.join(ROOT, ".git")):
        return {"ok": False, "detail": "site folder is not a git repo"}
    paths = [p for p in paths if p and ".." not in p]
    with SITE_GIT_LOCK:
        try:
            _site_git(["add", "-A", "--", *paths])
            status = _site_git(["status", "--porcelain", "--", *paths]).stdout.strip()
            committed = False
            if status:
                c = _site_git(["commit", "-q", "-m", message, "--", *paths])
                if c.returncode != 0:
                    return {"ok": False, "committed": False, "pushed": False,
                            "detail": "commit failed: " + (c.stderr.strip() or c.stdout.strip())}
                committed = True
            push = _site_git(["push", "origin", "main"])
            if push.returncode != 0:
                return {"ok": False, "committed": committed, "pushed": False,
                        "detail": "push failed: " + (push.stderr.strip() or "unknown error")}
            head = _site_git(["rev-parse", "--short", "HEAD"]).stdout.strip()
            return {"ok": True, "committed": committed, "pushed": True, "commit": head,
                    "detail": ("committed " + head + " and pushed") if committed else "nothing new to commit; pushed"}
        except Exception as e:
            return {"ok": False, "detail": f"git error: {e}"}


SITE_URL = "https://ahilanks.github.io/"
POST_LI_RE = re.compile(r'<li class="post"[^>]*>(.*?)</li>', re.S)


def _feed_date(text):
    from email.utils import format_datetime
    from datetime import datetime
    t = re.sub(r"\s+", " ", (text or "").split("·")[0]).strip()
    for fmt in ("%b %d, %y", "%b %d, %Y", "%B %d, %Y", "%B %d, %y", "%Y-%m-%d"):
        try:
            return format_datetime(datetime.strptime(t, fmt).astimezone())
        except ValueError:
            pass
    return None


def build_feed():
    """feed.xml (RSS 2.0) from writings.html's post list, newest first as listed there. An
    essay on this site gets its subtitle as the description. Rebuilt whenever a publish
    writes writings.html. Returns True if the file changed."""
    try:
        with open(os.path.join(ROOT, "writings.html"), encoding="utf-8") as f:
            index = f.read()
    except OSError:
        return False
    esc = lambda s: htmlmod.escape(s or "", quote=False)
    items = []
    for m in POST_LI_RE.finditer(index):
        li = m.group(1)
        a = re.search(r'<a\s[^>]*class="post-title"[^>]*href="([^"]+)"[^>]*>(.*?)</a\s*>', li, re.S) or \
            re.search(r'<a\s[^>]*href="([^"]+)"[^>]*class="post-title"[^>]*>(.*?)</a\s*>', li, re.S)
        if not a:
            continue
        href, title = a.group(1), re.sub(r"\s+", " ", strip_html(a.group(2)))
        link = href if re.match(r"^https?://", href) else SITE_URL + href.lstrip("/")
        meta = re.search(r'<p class="post-meta">(.*?)</p>', li, re.S)
        date = _feed_date(strip_html(meta.group(1))) if meta else None
        desc = ""
        if not re.match(r"^https?://", href):
            try:
                with open(os.path.join(ROOT, href.split("#")[0]), encoding="utf-8") as f:
                    sm = re.search(r'<p class="subtitle"[^>]*>(.*?)</p>', f.read(), re.S)
                desc = re.sub(r"\s+", " ", strip_html(sm.group(1))) if sm else ""
            except OSError:
                pass
        items.append(
            "    <item>\n"
            f"      <title>{esc(title)}</title>\n"
            f"      <link>{esc(link)}</link>\n"
            f"      <guid>{esc(link)}</guid>\n"
            + (f"      <pubDate>{date}</pubDate>\n" if date else "")
            + (f"      <description>{esc(desc)}</description>\n" if desc else "")
            + "    </item>\n")
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">\n'
        "  <channel>\n"
        "    <title>Ahilan Karuppusami</title>\n"
        f"    <link>{SITE_URL}writings.html</link>\n"
        f'    <atom:link href="{SITE_URL}feed.xml" rel="self" type="application/rss+xml" />\n'
        "    <description>Essays by Ahilan Karuppusami.</description>\n"
        "    <language>en</language>\n"
        + "".join(items) +
        "  </channel>\n"
        "</rss>\n")
    return write_if_changed(os.path.join(ROOT, "feed.xml"), xml)


def write_publish_files(files):
    """Write the editor's publish payload ([{path, text | b64}]) under ROOT. Only the
    allow-listed site paths (writings/, writings/media/, writings/p/, media/, writings.html)."""
    written = []
    for f in files:
        rel = str(f.get("path") or "")
        if not PUBLISH_PATH_RE.match(rel) or ".." in rel:
            raise ValueError(f"refusing to write {rel!r}")
        if "b64" in f:
            data = base64.b64decode(f["b64"])
        else:
            data = str(f.get("text") or "").encode("utf-8")
        fp = os.path.join(ROOT, rel)
        os.makedirs(os.path.dirname(fp), exist_ok=True)
        tmp = fp + ".tmp"
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, fp)
        written.append(rel)
    return written


def upgrade_proofs(reason="auto"):
    """Upgrade + verify pending OpenTimestamps proofs (see provenance.py), then commit and
    push writings/proofs/ so confirmed proofs go live without a manual git step. Never fatal."""
    if provenance is None:
        return {}
    with PROOF_LOCK:
        try:
            changed = provenance.upgrade_all(log=lambda m: sys.stderr.write(m + "\n"))
        except Exception as e:
            sys.stderr.write(f"[proofs] upgrade ({reason}) failed: {e}\n")
            return {}
    if changed:
        what = ", ".join(f"{slug} v{'/'.join(str(v['n']) for v in vs)}" for slug, vs in changed.items())
        r = site_commit_push(["writings/proofs"], f"Proofs: timestamp update for {what}")
        sys.stderr.write(f"[proofs] {r.get('detail')}\n")
    return changed


def proof_upgrade_loop():
    while True:
        time.sleep(PROOF_UPGRADE_SECONDS)
        try:
            if provenance is not None and provenance.pending_count():
                upgrade_proofs("auto")
        except Exception:
            pass


# ---- Google Doc context for the editor's AI Review (editor/src/ai-context.js) ----
# Browsers can't read a Google Doc cross-origin, so the editor asks us. Only Google Docs
# URLs are fetched (never an arbitrary host), and only docs readable without signing in:
# shared "Anyone with the link" or "Published to the web". We fetch the Markdown export
# (compact, keeps links as [text](url)); a published doc only offers HTML. Either way the
# images are stripped here — Google inlines them as base64, which can be hundreds of MB.
GDOC_EDIT_RE = re.compile(r"^https://docs\.google\.com/document/(?:u/\d+/)?d/([A-Za-z0-9_-]{20,})")
GDOC_PUB_RE = re.compile(r"^https://docs\.google\.com/document/d/e/([A-Za-z0-9_-]{20,})")
GDOC_MAX_BYTES = 300 * 1024 * 1024  # raw download, images and all
GDOC_MAX_TEXT = 12 * 1024 * 1024    # what we pass on, once the images are gone
DATA_URI_RE = re.compile(r"data:[\w.+-]+/[\w.+-]+;base64,[A-Za-z0-9+/=\s]*")
MD_IMAGE_DEF_RE = re.compile(r"^[ \t]*\[[^\]\n]+\]:[ \t]*<?data:[^\n]*$", re.M)  # [image1]: <data:...>
MD_IMAGE_REF_RE = re.compile(r"!\[[^\]\n]*\](?:\[[^\]\n]*\]|\([^)\n]*\))")     # ![][image1], ![](...)
HTML_IMG_RE = re.compile(r"<img\b[^>]*>", re.I)
GDOC_NOT_SHARED = ("Google wouldn't share that doc without signing in. In the doc: Share -> General access -> "
                   "\"Anyone with the link\" (Viewer), or File -> Share -> Publish to the web.")


def _gdoc_download(target):
    """(status, body_text, headers) or (status, {error}, None)."""
    import urllib.request
    import urllib.error
    req = urllib.request.Request(target, headers={"User-Agent": "Mozilla/5.0 (editor-server)"})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            final, headers = resp.geturl(), resp.headers
            raw = resp.read(GDOC_MAX_BYTES + 1)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            return 403, {"error": GDOC_NOT_SHARED}, None
        if e.code == 404:
            return 404, {"error": "No such Google Doc (check the link)."}, None
        return 502, {"error": "Google returned %d." % e.code}, None
    except Exception as e:  # network down, timeout, DNS...
        return 502, {"error": "Couldn't reach Google: %s" % e}, None
    if "accounts.google.com" in final or "ServiceLogin" in final:
        return 403, {"error": GDOC_NOT_SHARED}, None
    if len(raw) > GDOC_MAX_BYTES:
        return 413, {"error": "That doc is too large to download (over 300 MB, images included)."}, None
    return 200, raw.decode("utf-8", "replace"), headers


def fetch_gdoc(url):
    """Return (status, payload): payload is {markdown|html, title, truncated} or {error}."""
    pub = GDOC_PUB_RE.match(url)
    edit = None if pub else GDOC_EDIT_RE.match(url)
    if not pub and not edit:
        return 400, {"error": "Not a Google Doc link (docs.google.com/document/d/...)."}
    kind, title = "html", ""
    if edit:
        code, body, headers = _gdoc_download("https://docs.google.com/document/d/%s/export?format=md" % edit.group(1))
        if code == 200:
            kind = "markdown"
            m = re.search(r"filename\*=UTF-8''([^;]+)", headers.get("Content-Disposition") or "")
            if m:
                from urllib.parse import unquote
                title = re.sub(r"\.md$", "", unquote(m.group(1)))
        elif code in (403, 404):
            return code, body
        else:  # Markdown export unavailable → the HTML export
            code, body, headers = _gdoc_download("https://docs.google.com/document/d/%s/export?format=html" % edit.group(1))
    else:
        code, body, headers = _gdoc_download("https://docs.google.com/document/d/e/%s/pub" % pub.group(1))
    if code != 200:
        return code, body
    if kind == "markdown":
        body = MD_IMAGE_REF_RE.sub("", MD_IMAGE_DEF_RE.sub("", body))
    else:
        t = re.search(r"<title>(.*?)</title>", body, re.S | re.I)
        title = re.sub(r"\s*-\s*Google Docs$", "", htmlmod.unescape(t.group(1)).strip()) if t else ""
        body = HTML_IMG_RE.sub("", body)
    body = DATA_URI_RE.sub("", body)
    truncated = len(body) > GDOC_MAX_TEXT
    return 200, {kind: body[:GDOC_MAX_TEXT], "title": title, "truncated": truncated}


LINKCHECK_MAX_BYTES = 512 * 1024
LINKCHECK_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")
HTML_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.S | re.I)
DOI_IN_URL_RE = re.compile(r"(10\.\d{4,9}/[^\s?#]+)")


def _public_host(host):
    """True if every address `host` resolves to is public (never localhost / the LAN)."""
    import socket
    import ipaddress
    try:
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split("%")[0])
        if not ip.is_global:
            return False
    return bool(infos)


def _meta_content(text, key):
    for m in re.finditer(r"<meta\b[^>]*>", text, re.I):
        tag = m.group(0)
        if re.search(r"""(?:name|property)\s*=\s*["']%s["']""" % re.escape(key), tag, re.I):
            c = re.search(r"""content\s*=\s*(?:"([^"]*)"|'([^']*)')""", tag, re.I)
            if c:
                return (c.group(1) or c.group(2) or "").strip()
    return ""


def _crossref_title(doi):
    """A published paper's title from Crossref's open metadata API ("" if unknown). Publisher
    pages (Springer, ACM, IEEE...) often answer a script with a bot check, not the paper."""
    import urllib.request
    from urllib.parse import quote
    req = urllib.request.Request("https://api.crossref.org/works/" + quote(doi, safe="/"),
                                 headers={"User-Agent": "editor-server/1.0 (link check)"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read(1024 * 1024).decode("utf-8", "replace"))
        titles = (data.get("message") or {}).get("title") or []
        return re.sub(r"\s+", " ", htmlmod.unescape(re.sub(r"<[^>]+>", "", titles[0]))).strip()[:300] if titles else ""
    except Exception:
        return ""


def check_link(url):
    """Does a page exist at `url`, and what is it called? For the AI's web-link suggestions
    (ai-suggest.js): a link is only offered if the page loads and its title matches what
    the model said it links to. → (status, {ok, status, title, url, type} | {ok: False, ...})"""
    import urllib.request
    import urllib.error
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return 400, {"ok": False, "error": "not an http(s) URL"}
    if not _public_host(p.hostname):
        return 400, {"ok": False, "error": "not a public host"}

    opener = _public_opener()
    req = urllib.request.Request(url, headers={
        "User-Agent": LINKCHECK_UA,
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en",
    })
    doi = DOI_IN_URL_RE.search(p.path)
    if doi:  # a DOI names the paper: trust Crossref's title over whatever the publisher serves
        title = _crossref_title(doi.group(1).rstrip("."))
        if title:
            return 200, {"ok": True, "status": 200, "title": title, "url": url, "type": "doi"}
    try:
        with opener.open(req, timeout=12) as resp:
            final, status = resp.geturl(), resp.status
            ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            raw = resp.read(LINKCHECK_MAX_BYTES)
    except urllib.error.HTTPError as e:
        return 200, {"ok": False, "status": e.code}
    except Exception as e:  # DNS, timeout, refused, bad redirect...
        return 200, {"ok": False, "error": str(e)[:200]}
    title = ""
    if not ctype or "html" in ctype:
        text = raw.decode("utf-8", "replace")
        # a paper's own title beats the page's (arXiv: "[1706.03762] Attention Is All You Need")
        title = _meta_content(text, "citation_title") or _meta_content(text, "og:title")
        if not title:
            m = HTML_TITLE_RE.search(text)
            title = m.group(1) if m else ""
        title = re.sub(r"\s+", " ", htmlmod.unescape(title)).strip()[:300]
    return 200, {"ok": True, "status": status, "title": title, "url": final, "type": ctype}


SOURCE_MAX_BYTES = 12 * 1024 * 1024
SOURCE_MAX_CHARS = 60000
ARXIV_ID_RE = re.compile(r"arxiv\.org/(?:abs|pdf|html)/([^\s?#]+?)(?:\.pdf)?/?$", re.I)
_DROP_TAGS_RE = re.compile(r"<(script|style|noscript|svg|nav|header|footer|form|button|math|figure)\b.*?</\1\s*>", re.S | re.I)
_BLOCK_TAGS_RE = re.compile(r"</?(p|div|section|article|h[1-6]|li|ul|ol|br|tr|table|blockquote|pre|dd|dt)\b[^>]*>", re.I)


def _html_text(text):
    """A web page → its readable text (rough: scripts, styles, nav and markup removed)."""
    m = re.search(r"<(article|main)\b.*?</\1\s*>", text, re.S | re.I)
    body = m.group(0) if m and len(m.group(0)) > 2000 else text
    body = _DROP_TAGS_RE.sub(" ", body)
    body = _BLOCK_TAGS_RE.sub("\n", body)
    body = htmlmod.unescape(re.sub(r"<[^>]+>", " ", body))
    body = re.sub(r"[ \t\r\f\v]+", " ", body)
    body = re.sub(r"\n\s*\n+", "\n\n", body)
    return body.strip()


def _crossref_abstract(doi):
    import urllib.request
    from urllib.parse import quote
    req = urllib.request.Request("https://api.crossref.org/works/" + quote(doi, safe="/"),
                                 headers={"User-Agent": "editor-server/1.0 (source reader)"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            msg = json.loads(resp.read(1024 * 1024).decode("utf-8", "replace")).get("message") or {}
        title = re.sub(r"<[^>]+>", "", (msg.get("title") or [""])[0])
        abstract = re.sub(r"<[^>]+>", " ", msg.get("abstract") or "")
        return htmlmod.unescape(title).strip(), re.sub(r"\s+", " ", htmlmod.unescape(abstract)).strip()
    except Exception:
        return "", ""


def fetch_source(url):
    """What a link in the draft (or the notes) points at, as text — so the AI reads the
    sources the writer cites. arXiv links read the paper's HTML full text (else its abstract
    page); PDFs go through pdftotext when it's installed; a DOI falls back to Crossref's
    abstract when the publisher blocks scripts. → (status, {ok, title, text, url} | {ok: False, error})"""
    import urllib.request
    import urllib.error
    url = (url or "").strip()
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return 400, {"ok": False, "error": "not an http(s) URL"}
    if not _public_host(p.hostname):
        return 400, {"ok": False, "error": "not a public host"}
    tries = [url]
    ax = ARXIV_ID_RE.search(url)
    if ax:
        tries = ["https://arxiv.org/html/" + ax.group(1), "https://arxiv.org/abs/" + ax.group(1)]
    opener = _public_opener()
    last = "no response"
    for u in tries:
        req = urllib.request.Request(u, headers={"User-Agent": LINKCHECK_UA, "Accept": "text/html,application/pdf;q=0.9,*/*;q=0.5", "Accept-Language": "en"})
        try:
            with opener.open(req, timeout=20) as resp:
                ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                raw = resp.read(SOURCE_MAX_BYTES)
                final = resp.geturl()
        except urllib.error.HTTPError as e:
            last = "HTTP %d" % e.code
            continue
        except Exception as e:
            last = str(e)[:200]
            continue
        title, text = "", ""
        if ctype == "application/pdf" or raw[:5] == b"%PDF-":
            if shutil.which("pdftotext"):
                try:
                    out = subprocess.run(["pdftotext", "-q", "-", "-"], input=raw, capture_output=True, timeout=30)
                    text = out.stdout.decode("utf-8", "replace")
                except Exception as e:
                    last = "pdftotext failed: %s" % str(e)[:100]
            else:
                last = "PDF (install poppler's pdftotext to read PDFs)"
        elif not ctype or "html" in ctype or "text" in ctype:
            page = raw.decode("utf-8", "replace")
            title = _meta_content(page, "citation_title") or _meta_content(page, "og:title")
            if not title:
                m = HTML_TITLE_RE.search(page)
                title = m.group(1) if m else ""
            text = _html_text(page) if "html" in ctype or page.lstrip()[:1] == "<" else page
        title = re.sub(r"\s+", " ", htmlmod.unescape(title or "")).strip()[:300]
        text = re.sub(r"[ \t]+", " ", text).strip()
        if len(text) > 400:
            return 200, {"ok": True, "title": title, "text": text[:SOURCE_MAX_CHARS], "url": final, "truncated": len(text) > SOURCE_MAX_CHARS}
        last = "no readable text (%s)" % (ctype or "unknown type")
    doi = DOI_IN_URL_RE.search(p.path)
    if doi:
        title, abstract = _crossref_abstract(doi.group(1).rstrip("."))
        if abstract:
            return 200, {"ok": True, "title": title, "text": "Abstract: " + abstract, "url": url, "abstractOnly": True}
    return 200, {"ok": False, "error": last}


GIF_MAX_BYTES = 40 * 1024 * 1024
GIPHY_PAGE_RE = re.compile(r"^https?://(?:www\.)?giphy\.com/(?:gifs|stickers|embed)/(?:[^/?#]*-)?([A-Za-z0-9]+)/?(?:[?#].*)?$")
GIPHY_MEDIA_RE = re.compile(r"^https?://(?:media\d*|i)\.giphy\.com/(?:media/(?:v1\.[^/]+/)?)?([A-Za-z0-9]+)(?:/[^/?#]*|\.\w+)?(?:[?#].*)?$")
META_TAG_RE = re.compile(r"<meta\b[^>]*>", re.I)


def save_gif(draft_id, raw, mime):
    """Store GIF (or other image) bytes under drafts/media/<draft>/gif-<hash>.<ext> and return the
    editor src. GIFs live as files, not inline data-URIs: a few MB of base64 in the draft would
    overflow the browser's ~5 MB localStorage and silently stop saves. The gif- prefix keeps
    prune_media (which only sweeps bare-hash names extracted from data-URIs) off them."""
    ext = MIME_EXT.get(mime, "")
    if not ext or ext == "svg":
        return None
    # gif-/img- prefixed names are never swept by prune_media (that only takes bare hashes)
    fname = "%s-%s.%s" % ("gif" if ext == "gif" else "img", hashlib.sha1(raw).hexdigest()[:12], ext)
    d = media_dir(draft_id)
    os.makedirs(d, exist_ok=True)
    fp = os.path.join(d, fname)
    if not os.path.exists(fp):
        with open(fp + ".tmp", "wb") as f:
            f.write(raw)
        os.replace(fp + ".tmp", fp)
    return "/drafts/media/%s/%s" % (draft_id, fname)


DATA_IMG_RE = re.compile(r'src=(["\'])data:(image/[A-Za-z0-9.+\-]+);base64,([A-Za-z0-9+/=\s]+)\1')


def store_inline_images(draft_id, html):
    """Move a draft's inline base64 images out to files (save_gif) and point at those instead.
    Inline, they add up in the browser's ~5 MB localStorage until every save fails: on
    2026-11-09 one added photo tipped it over and the backup button just errored.
    Returns (html, changed)."""
    if not html or "data:image/" not in html:
        return html, False
    changed = False

    def sub(m):
        nonlocal changed
        try:
            raw = base64.b64decode(re.sub(r"\s+", "", m.group(3)))
        except Exception:
            return m.group(0)
        src = save_gif(draft_id, raw, _sniff_image(raw) or m.group(2).lower())
        if not src:
            return m.group(0)  # svg and the like stay inline
        changed = True
        return 'src="%s"' % src

    return DATA_IMG_RE.sub(sub, html), changed


def store_all_inline_images(store):
    """store_inline_images for every draft. A changed draft's `updated` goes up by 1 ms so
    browsers take the slimmed copy in place of their inline one (newest wins). True if any did."""
    any_changed = False
    for _id, d in (store.get("drafts") or {}).items():
        if not isinstance(d, dict) or not SAFE_ID_RE.match(_id):
            continue
        hit = False
        for key in ("body", "footnotes"):
            if isinstance(d.get(key), str):
                d[key], changed = store_inline_images(_id, d[key])
                hit = hit or changed
        if hit:
            d["updated"] = (d.get("updated") or 0) + 1
            any_changed = True
    return any_changed


def _sniff_image(raw):
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if raw[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return ""


def _public_opener():
    import urllib.request
    import urllib.error

    class _PublicRedirects(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            host = urlparse(newurl).hostname
            if not host or not _public_host(host):
                raise urllib.error.URLError("redirects to a non-public host")
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    return urllib.request.build_opener(_PublicRedirects)


def _gif_from_page(text, base):
    """A GIF page (Tenor, Imgur, Reddit...) → the animated image it's about, from its meta tags."""
    from urllib.parse import urljoin
    urls = []
    for m in META_TAG_RE.finditer(text):
        c = re.search(r"""content\s*=\s*(?:"([^"]*)"|'([^']*)')""", m.group(0), re.I)
        if c:
            u = htmlmod.unescape((c.group(1) or c.group(2) or "").strip())
            if re.match(r"^(https?:)?//", u):
                urls.append(urljoin(base, u))
    gifs = [u for u in urls if re.search(r"\.gif(?:[?#]|$)", u, re.I)]
    if gifs:
        return gifs[0]
    return _meta_content(text, "og:image") or _meta_content(text, "twitter:image")


def fetch_gif(draft_id, url):
    """Download the GIF a link points at (a .gif URL, or a Giphy/Tenor/etc. page) and store it
    with save_gif. → (status, {src, bytes} | {error})"""
    import urllib.request
    import urllib.error
    url = (url or "").strip()
    m = GIPHY_PAGE_RE.match(url) or GIPHY_MEDIA_RE.match(url)
    if m:  # any Giphy link → the canonical animated GIF
        url = "https://i.giphy.com/media/%s/giphy.gif" % m.group(1)
    opener = _public_opener()
    for _hop in range(2):  # the link itself, then (if it was a page) the image the page names
        p = urlparse(url)
        if p.scheme not in ("http", "https") or not p.hostname:
            return 400, {"error": "That isn't a web link."}
        if not _public_host(p.hostname):
            return 400, {"error": "That link isn't on the public web."}
        req = urllib.request.Request(url, headers={
            "User-Agent": LINKCHECK_UA,
            "Accept": "image/gif,image/*;q=0.9,*/*;q=0.5",  # no text/html: Tenor then serves a viewer page, not the .gif
        })
        try:
            with opener.open(req, timeout=20) as resp:
                final = resp.geturl()
                ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                raw = resp.read(GIF_MAX_BYTES + 1)
        except urllib.error.HTTPError as e:
            return 502, {"error": "The site answered %d." % e.code}
        except Exception as e:
            return 502, {"error": "Couldn't fetch it: %s" % str(e)[:160]}
        if len(raw) > GIF_MAX_BYTES:
            return 413, {"error": "That GIF is over 40 MB."}
        mime = _sniff_image(raw) or (ctype if ctype.startswith("image/") else "")
        if mime:
            src = save_gif(draft_id, raw, mime)
            if not src:
                return 415, {"error": "That image type isn't supported."}
            return 200, {"src": src, "bytes": len(raw), "type": mime}
        if "html" not in ctype and not raw.lstrip()[:1] == b"<":
            return 415, {"error": "That link isn't an image (it's %s)." % (ctype or "unknown")}
        nxt = _gif_from_page(raw.decode("utf-8", "replace"), final)
        if not nxt:
            break
        url = nxt
    return 415, {"error": "Couldn't find a GIF on that page — try copying the GIF's own address."}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k):
        super().__init__(*a, directory=ROOT, **k)

    def end_headers(self):
        # Dev server: never let the browser cache static assets, so editing the
        # editor's src/*.js (and CSS/HTML) and hitting reload always serves the
        # fresh code. Without this, Chrome heuristically caches the ES modules and
        # a reload silently keeps running the old code.
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()

    def _send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _query(self):
        return parse_qs(urlparse(self.path).query)

    def do_GET(self):
        path = self.path.split("?")[0]
        # Serve the editor at the clean URL /editor.html (the file lives at editor/editor.html;
        # its <base href="/editor/"> keeps relative assets resolving correctly).
        if path == "/editor.html":
            self.path = self.path.replace("/editor.html", "/editor/editor.html", 1)
            return super().do_GET()
        if path == "/api/diagram/jobs":  # Claude answers still running or not yet in their draft
            return self._send_json(diagram_ai.open_jobs())
        m = re.match(r"^/api/diagram/jobs/([0-9a-f]{12})/events$", path)
        if m:                            # live: Claude's thinking and answer as they stream
            q = parse_qs(urlparse(self.path).query)
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            def write(ev):
                try:
                    self.wfile.write((json.dumps(ev) + "\n").encode("utf-8"))
                    self.wfile.flush()
                    return True
                except (BrokenPipeError, ConnectionResetError, OSError):
                    return False  # the page went away; the job carries on
            try:
                start = int((q.get("from") or ["0"])[0])
            except ValueError:
                start = 0
            diagram_ai.stream_events(m.group(1), start, write)
            return
        if path == "/api/drafts":
            with LOCK:
                store = load_store()
            return self._send_json(store)
        if path == "/api/push":          # status
            return self._send_json(push_status())
        if path == "/api/publish-state":
            return self._send_json(load_publish_state())
        if path == "/api/proofs":        # one article's timestamp manifest (+ pending count)
            if provenance is None:
                return self._send_json({"available": False, "versions": []})
            slug = (self._query().get("slug") or [""])[0]
            if not provenance.SAFE_SLUG_RE.match(slug):
                return self.send_error(400, "bad slug")
            m = provenance.load_manifest(slug)
            m["available"] = True
            return self._send_json(m)
        if path == "/api/gdoc":          # a Google Doc's HTML, for Review's context
            code, payload = fetch_gdoc((self._query().get("url") or [""])[0].strip())
            return self._send_json(payload, code)
        if path == "/api/versions":      # the pushes that changed a draft (History → Versions)
            draft = (self._query().get("draft") or [""])[0]
            if not SAFE_ID_RE.match(draft):
                return self.send_error(400, "bad draft id")
            return self._send_json({"versions": draft_versions(draft)})
        if path == "/api/version-marks":  # starred / named versions of a draft
            draft = (self._query().get("draft") or [""])[0]
            if not SAFE_ID_RE.match(draft):
                return self.send_error(400, "bad draft id")
            return self._send_json({"marks": load_version_marks().get(draft, {})})
        if path == "/api/version":       # one past version of a draft, for diffing / restoring
            q = self._query()
            draft = (q.get("draft") or [""])[0]
            if not SAFE_ID_RE.match(draft):
                return self.send_error(400, "bad draft id")
            code, payload = draft_version(draft, (q.get("sha") or [""])[0], full=(q.get("full") or [""])[0] == "1")
            return self._send_json(payload, code)
        if path == "/api/source":        # a linked source's text, for the AI to read (ai-suggest.js)
            code, payload = fetch_source((self._query().get("url") or [""])[0].strip())
            return self._send_json(payload, code)
        if path == "/api/linkcheck":     # does an AI-suggested web link exist? (ai-suggest.js)
            code, payload = check_link((self._query().get("url") or [""])[0].strip())
            return self._send_json(payload, code)
        if path == "/api/media":         # list a draft's backed-up media files
            draft = (self._query().get("draft") or [""])[0]
            if not SAFE_ID_RE.match(draft):
                return self.send_error(400, "bad draft id")
            d = media_dir(draft)
            files = sorted(os.listdir(d)) if os.path.isdir(d) else []
            return self._send_json({"files": files})
        return super().do_GET()

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            obj = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            return None
        return obj if isinstance(obj, dict) else None

    def do_PUT(self):
        path = self.path.split("?")[0]
        if path == "/api/version-marks":   # {draft, sha, star?, name?} → that draft's marks
            body = self._read_json()
            if body is None:
                return self.send_error(400, "bad json")
            draft, sha = str(body.get("draft") or ""), str(body.get("sha") or "")
            if not SAFE_ID_RE.match(draft) or not re.match(r"^[0-9a-f]{40}$", sha):
                return self.send_error(400, "bad draft id or sha")
            return self._send_json({"marks": set_version_mark(draft, sha, body.get("star"), body.get("name"))})
        if path == "/api/publish-state":   # merge {"shares": {id: token}}
            incoming = self._read_json()
            if incoming is None:
                return self.send_error(400, "bad json")
            with LOCK:
                st = load_publish_state()
                for k, v in (incoming.get("shares") or {}).items():
                    if SAFE_ID_RE.match(str(k)) and re.match(r"^[0-9a-f]{16,64}$", str(v)):
                        st["shares"][k] = v
                # every draft-link version of a draft, each with its own token (old links stay)
                for k, lst in (incoming.get("shareVersions") or {}).items():
                    if not SAFE_ID_RE.match(str(k)) or not isinstance(lst, list):
                        continue
                    clean = []
                    for e in lst:
                        if (isinstance(e, dict) and isinstance(e.get("n"), int) and e["n"] > 0
                                and re.match(r"^[0-9a-f]{16,64}$", str(e.get("token", "")))):
                            clean.append({"n": e["n"], "token": e["token"], "created": str(e.get("created") or "")[:40]})
                    if clean:
                        st.setdefault("shareVersions", {})[k] = clean
                save_publish_state(st)
            return self._send_json(st)
        if path != "/api/drafts":
            return self.send_error(404)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            incoming = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            return self.send_error(400, "bad json")
        if not isinstance(incoming, dict):
            return self.send_error(400, "bad payload")
        with LOCK:
            store = load_store()
            merge(store, incoming)
            store_all_inline_images(store)
            save_store(store)
            out = store
        self._send_json(out)

    def do_POST(self):
        path = self.path.split("?")[0]
        if path == "/api/push":
            return self._send_json(git_sync("manual"))
        if path == "/api/stamp":         # timestamp a just-published version (see provenance.py)
            if provenance is None:
                return self._send_json({"ok": False, "error": "timestamping unavailable: pip install opentimestamps"}, 503)
            body = self._read_json()
            if body is None:
                return self.send_error(400, "bad json")
            try:
                with PROOF_LOCK:
                    entry = provenance.stamp_version(
                        str(body.get("slug") or ""), body.get("n"),
                        expected_sha256=str(body.get("sha256") or "") or None,
                        meta={k: body.get(k) for k in ("contentSha256", "date", "title", "words")})
                return self._send_json({"ok": True, "entry": entry})
            except Exception as e:
                return self._send_json({"ok": False, "error": str(e)}, 400)
        if path == "/api/diagram/jobs":  # ask Claude about a diagram: a background job (diagram_ai.py)
            body = self._read_json()
            if body is None:
                return self.send_error(400, "bad json")
            code, out = diagram_ai.submit(body)
            return self._send_json(out, code)
        if path == "/api/diagram/stop":  # {did}: stop Claude's work on that diagram
            code, out = diagram_ai.stop(self._read_json())
            return self._send_json(out, code)
        m = re.match(r"^/api/diagram/jobs/([0-9a-f]{12})/applied$", path)
        if m:
            code, out = diagram_ai.applied(m.group(1))
            return self._send_json(out, code)
        if path == "/api/publish":       # write site files (see write_publish_files)
            body = self._read_json()
            if body is None:
                return self.send_error(400, "bad json")
            try:
                written = write_publish_files(body.get("files") or [])
                if "writings.html" in written:
                    build_feed()
                    written.append("feed.xml")
            except Exception as e:
                return self._send_json({"ok": False, "error": str(e)}, 400)
            return self._send_json({"ok": True, "written": written})
        if path == "/api/site-push":     # commit + push the given site paths
            body = self._read_json()
            if body is None:
                return self.send_error(400, "bad json")
            paths = [str(p) for p in (body.get("paths") or []) if PUBLISH_PATH_RE.match(str(p)) or str(p) in ("writings/proofs", "robots.txt")]
            if "writings.html" in paths and "feed.xml" not in paths:
                paths.append("feed.xml")   # build_feed() rewrote it alongside
            if not paths:
                return self._send_json({"ok": False, "error": "no publishable paths"}, 400)
            r = site_commit_push(paths, str(body.get("message") or "Publish"))
            if not r.get("ok"):
                return self._send_json({"ok": False, "error": r.get("detail"), "git": r}, 500)
            return self._send_json({"ok": True, "git": r})
        if path == "/api/proofs/upgrade":
            changed = upgrade_proofs("manual")
            pending = provenance.pending_count() if provenance else 0
            return self._send_json({"ok": True, "changed": {k: [v["n"] for v in vs] for k, vs in changed.items()}, "pending": pending})
        if path == "/api/gif":           # a GIF for the draft: raw bytes (upload) or ?url= (fetch)
            q = self._query()
            draft = (q.get("draft") or [""])[0]
            if not SAFE_ID_RE.match(draft):
                return self._send_json({"error": "bad draft id"}, 400)
            url = (q.get("url") or [""])[0]
            if url:
                code, payload = fetch_gif(draft, url)
                return self._send_json(payload, code)
            length = int(self.headers.get("Content-Length") or 0)
            if not length or length > GIF_MAX_BYTES:
                return self._send_json({"error": "That GIF is empty or over 40 MB."}, 413)
            raw = self.rfile.read(length)
            ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            src = save_gif(draft, raw, _sniff_image(raw) or ctype)
            if not src:
                return self._send_json({"error": "That file isn't a supported image."}, 415)
            return self._send_json({"src": src, "bytes": len(raw)})
        if path == "/api/media":         # editor uploads a video blob for backup
            q = self._query()
            draft = (q.get("draft") or [""])[0]
            name = (q.get("name") or [""])[0]
            if not SAFE_ID_RE.match(draft) or not SAFE_NAME_RE.match(name) or ".." in name:
                return self.send_error(400, "bad media id")
            length = int(self.headers.get("Content-Length") or 0)
            data = self.rfile.read(length) if length else b""
            d = media_dir(draft)
            os.makedirs(d, exist_ok=True)
            with open(os.path.join(d, name), "wb") as f:
                f.write(data)
            return self._send_json({"ok": True, "name": name, "bytes": len(data)})
        return self.send_error(404)

    def log_message(self, *args):
        pass  # keep the terminal quiet


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    # mirror any existing drafts to files at startup
    try:
        _store = load_store()
        if store_all_inline_images(_store):
            save_store(_store)   # also mirrors the files
        else:
            sync_draft_files(_store)
    except Exception as e:
        sys.stderr.write(f"[drafts] startup sync failed: {e}\n")
    threading.Thread(target=auto_push_loop, daemon=True).start()
    # Bitcoin timestamps: upgrade any pending proofs now (in the background) and every ~15 min
    threading.Thread(target=lambda: upgrade_proofs("startup"), daemon=True).start()
    threading.Thread(target=proof_upgrade_loop, daemon=True).start()
    httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Serving {ROOT} at http://localhost:{port}")
    print(f"Editor:  http://localhost:{port}/editor.html")
    print(f"Drafts:  {STORE_PATH}")
    print(f"Files:   {DRAFTS_DIR}/  (+ media/<id>/ for images & videos; private repo ahilanks/writing-drafts, auto-push every {AUTO_PUSH_SECONDS}s)")
    print(f"Proofs:  writings/proofs/<slug>/ (OpenTimestamps; pending proofs re-checked every {PROOF_UPGRADE_SECONDS}s)"
          if provenance else "Proofs:  UNAVAILABLE (pip install opentimestamps)")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
