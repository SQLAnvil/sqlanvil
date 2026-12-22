"""Read a brief file, `briefs/<scope>.md` of a PRD folder, and find what its seven lint rules report (features/briefs.md).

Parsing and the rules only: `prd_lint.py` runs the rules through rules/briefs.py, and `prd_brief.py` (the plugin's
alone) adds scope, check's report lines, render and collect on top of what is read here."""
import html
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .deps import require
from .findings import Finding
from .yamlload import LineDict, _Loader

yaml = require("yaml", "pyyaml")

BRIEFS_DIR = "briefs"
RULES = ("brief-front-matter", "brief-sections", "brief-claim-unmarked", "brief-id-unknown", "brief-figure",
         "brief-question", "brief-pack-block")
KEYS = ("brief", "title", "requester", "state", "made-from", "rev")  # AC-354.2's order
STATES = ("proposed", "in-development", "live")
SECTIONS = ("## Why", "## What you'll see", "## How the numbers are decided", "## Questions for you",
            "## What it won't do", "## How you'll know it's right", "## What happens next")
ANSWERS = "## Answers"
CLAIM_SECTIONS = ("## What you'll see", "## How the numbers are decided", "## What it won't do")  # AC-355.1
QUESTIONS = "## Questions for you"
MAX_ROWS = 20

_CS = re.compile(r"CS-\d{3}")
_VERSION = re.compile(r"\d+\.\d+\.\d+")
CHANGE_NO = re.compile(r"CH-\d{3,}")  # a format-2 member's change number (AC-354.8)
_FIG_ID = re.compile(r"F\d+")
_FIG_REF = re.compile(r"\{\{(F\d+)\}\}")
_SLUG = r"[a-z][a-z0-9-]*"
_ID = r"(?:UJ-\d{2}|FR-\d{3}|NFR-\d{3}|AC-\d{3}\.\d+)"
_CITED = re.compile(rf"(?:({_SLUG}):)?({_ID})")
_IDS_MARKER = re.compile(r"<!--\s*ids:(.*?)-->", re.S)
_IDS_END = re.compile(r"<!--\s*ids:(.*?)-->\s*$")
_Q_MARKER = re.compile(r"^<!--\s*q:\s*(open|noticed)(?:\s(.*?))?\s*-->$")
_Q_HEADING = re.compile(r"^### Q(\d+) (\S.*)$")
_EVIDENCE = re.compile(r'evidence="([^"]*)"')
_FIGURES = re.compile(r"figures=(\S*)")
_EVIDENCE_VALUE = re.compile(r".+:\d+(?:-\d+)?")
_PACK_OPEN = re.compile(r"^<!--\s*pack:\s*(\S+)\s+area=(\S+)\s*-->$")
_PACK_CLOSE = re.compile(r"^<!--\s*/pack\s*-->$")
_FENCE = re.compile(r"^\s*(```|~~~)")
_COMMENT = re.compile(r"<!--.*?-->", re.S)
_LIST_ITEM = re.compile(r"^(?:[-*] |\d+\. )")
_HEADING = re.compile(r"^#{1,6} ")
_SEPARATOR = re.compile(r"^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$")
_ISO = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?")
_URL_LOCATION = re.compile(r"(?:[a-z][a-z0-9+.-]*://|[\w.-]+@[\w.-]+:)")


# ---------------------------------------------------------------- front matter

class _BriefLoader(_Loader):
    """The yamlload loader with every date or time scalar kept as the text written (the briefs area's front matter)."""


_BriefLoader.yaml_implicit_resolvers = {
    ch: [(tag, rx) for tag, rx in resolvers if tag != "tag:yaml.org,2002:timestamp"]
    for ch, resolvers in _Loader.yaml_implicit_resolvers.items()
}


def load_front_matter(text: str) -> tuple[Any, str | None]:
    """The YAML of `text`, dates and times as strings, or (None, the parser's problem)."""
    loader = _BriefLoader(text)
    try:
        return loader.get_single_data(), None
    except yaml.YAMLError as e:
        return None, getattr(e, "problem", None) or str(e)
    finally:
        loader.dispose()


@dataclass
class Unit:
    """A paragraph, a list item or a table row of the body (features/briefs.md, Words used below)."""
    kind: str  # paragraph | list item | table row
    line: int  # its first line
    lines: list[str]
    section: str | None  # the level-2 heading above it, as written, or None before the first
    question: str | None  # Q<n> of the question heading above it, in ## Questions for you
    in_pack: bool  # inside a pack block

    @property
    def text(self) -> str:
        return "\n".join(self.lines)

    def marker_ids(self) -> list[str] | None:
        """The tokens of the ids marker it ends with, or None when it ends with none."""
        last = self.lines[-1].rstrip()
        if self.kind == "table row":
            last = _last_cell(last)
        m = _IDS_END.search(last)
        if not m or "-->" in m.group(1):
            return None
        return tokens(m.group(1))


def _last_cell(row: str) -> str:
    body = row.strip()
    if body.endswith("|") and len(body) > 1:
        body = body[:-1]
    return body.rsplit("|", 1)[-1].rstrip()


def tokens(text: str) -> list[str]:
    return [t for t in re.split(r"[,\s]+", text.strip()) if t]


@dataclass
class Marker:
    line: int
    kind: str  # ids | open
    tokens: list[str]


@dataclass
class PackBlock:
    pack: str
    area: str
    line: int  # the opening marker's line
    end: int | None  # the closing marker's line, None when not closed


@dataclass
class Svg:
    line: int
    text: str
    at: int = 0  # its offset in the text it was read from


@dataclass
class Brief:
    path: Path
    rel: str  # briefs/<name>.md
    text: str
    lines: list[str]
    fm: LineDict | None = None  # None when the front matter does not read (front_problem says why)
    front_problem: str | None = None
    fm_end: int = 0  # the closing --- line; 0 without one
    key_lines: dict[str, int] = field(default_factory=dict)  # front-matter key -> its file line

    @property
    def body_start(self) -> int:
        """The first body line (1-based)."""
        return self.fm_end + 1

    def scope(self) -> str:
        v = self.fm.get("brief") if self.fm else None
        return str(v) if v is not None else self.path.stem


def read(path: Path, rel: str | None = None) -> Brief:
    text = Path(path).read_text(encoding="utf-8")
    b = Brief(Path(path), rel or f"{BRIEFS_DIR}/{Path(path).name}", text, text.split("\n"))
    lines = b.lines
    if not lines or lines[0].rstrip("\r") != "---":
        b.front_problem = "no front matter: start the file with --- and a YAML mapping closed by ---"
        return b
    end = next((i for i in range(1, len(lines)) if lines[i].rstrip("\r") == "---"), None)
    if end is None:
        b.front_problem = "no front matter: start the file with --- and a YAML mapping closed by ---"
        return b
    b.fm_end = end + 1
    data, problem = load_front_matter("\n".join(lines[1:end]))
    if problem is not None:
        b.front_problem = f"front matter: {problem}"
    elif not isinstance(data, dict):
        b.front_problem = "front matter: not a mapping"
    else:
        b.fm = data
        b.key_lines = {str(k): n + 1 for k, n in data.key_lines.items()}  # YAML line 1 is the file's line 2
    return b


def is_area_scope(scope: str) -> bool:
    return not _CS.fullmatch(scope)


# ---------------------------------------------------------------- body structure

def body_lines(b: Brief) -> list[tuple[int, str]]:
    return [(n, b.lines[n - 1]) for n in range(b.body_start, len(b.lines) + 1)]


def fenced(b: Brief) -> set[int]:
    """The body lines that are fence lines or inside fenced code."""
    out: set[int] = set()
    on = False
    for n, t in body_lines(b):
        if _FENCE.match(t):
            out.add(n)
            on = not on
        elif on:
            out.add(n)
    return out


def headings(b: Brief, level: int = 2) -> list[tuple[int, str]]:
    """(line, heading as written, trailing white space removed) of each heading of exactly `level`, outside fences."""
    code = fenced(b)
    mark = "#" * level + " "
    return [(n, t.rstrip()) for n, t in body_lines(b) if n not in code and t.startswith(mark)]


def section_of(b: Brief) -> dict[int, str]:
    """Body line -> the level-2 heading above it (as written); lines before the first heading are absent."""
    out: dict[int, str] = {}
    cur = None
    heads = dict(headings(b))
    for n, _ in body_lines(b):
        if n in heads:
            cur = heads[n]
        elif cur is not None:
            out[n] = cur
    return out


def pack_blocks(b: Brief) -> tuple[list[PackBlock], list[tuple[int, str]]]:
    """The pack blocks and the brief-pack-block structure findings (line, message) of AC-357.1."""
    code = fenced(b)
    blocks: list[PackBlock] = []
    problems: list[tuple[int, str]] = []
    cur: PackBlock | None = None
    for n, t in body_lines(b):
        if n in code:
            continue
        s = t.strip()
        m = _PACK_OPEN.match(s)
        if m:
            if cur is not None:
                problems.append((n, f"pack block opened inside the pack block at line {cur.line}"))
                continue
            cur = PackBlock(m.group(1), m.group(2), n, None)
            blocks.append(cur)
        elif _PACK_CLOSE.match(s):
            if cur is None:
                problems.append((n, "<!-- /pack --> closes no pack block"))
            else:
                cur.end = n
                cur = None
    if cur is not None:
        problems.append((cur.line, "pack block is not closed"))
    return blocks, problems


def in_pack_lines(b: Brief) -> set[int]:
    """The body lines of every pack block, its markers included (an unclosed one runs to the end)."""
    blocks, _ = pack_blocks(b)
    last = len(b.lines)
    return {n for p in blocks for n in range(p.line, (p.end or last) + 1)}


def units(b: Brief) -> list[Unit]:
    """Every paragraph, list item and table row of the body, outside fenced code and headings."""
    code = fenced(b)
    secs = section_of(b)
    packed = in_pack_lines(b)
    out: list[Unit] = []
    question: str | None = None
    rows = body_lines(b)
    i = 0
    cur: Unit | None = None

    def unit(kind: str, n: int, t: str) -> Unit:
        return Unit(kind, n, [t], secs.get(n), question if secs.get(n) == QUESTIONS else None, n in packed)

    while i < len(rows):
        n, t = rows[i]
        if n in code or not t.strip():
            cur = None
            i += 1
            continue
        if _HEADING.match(t):
            cur = None
            if t.startswith("## "):
                question = None
            elif t.startswith("### "):
                qm = _Q_HEADING.match(t.rstrip())
                question = f"Q{qm.group(1)}" if qm else None
            i += 1
            continue
        if t.startswith("|"):
            cur = None
            run = [rows[i]]
            while i + len(run) < len(rows) and rows[i + len(run)][1].startswith("|") and rows[i + len(run)][0] not in code:
                run.append(rows[i + len(run)])
            skip = 2 if len(run) >= 2 and _SEPARATOR.match(run[1][1].strip()) else 0
            for rn, rt in run[skip:]:
                out.append(unit("table row", rn, rt))
            i += len(run)
            continue
        if _LIST_ITEM.match(t):
            cur = unit("list item", n, t)
            out.append(cur)
            i += 1
            while i < len(rows) and rows[i][0] not in code and rows[i][1].strip() and rows[i][1][:1] in (" ", "\t"):
                cur.lines.append(rows[i][1])
                i += 1
            cur = None
            continue
        if cur is not None and cur.kind == "paragraph":
            cur.lines.append(t)
        else:
            cur = unit("paragraph", n, t)
            out.append(cur)
        i += 1
    return out


def markers(b: Brief) -> list[Marker]:
    """Every ids marker and every open question marker of the body, outside fenced code and the section Answers."""
    code = fenced(b)
    secs = section_of(b)
    out: list[Marker] = []
    for n, t in body_lines(b):
        if n in code or secs.get(n) == ANSWERS or t.rstrip() == ANSWERS:
            continue
        for m in _IDS_MARKER.finditer(t):
            out.append(Marker(n, "ids", tokens(m.group(1))))
        qm = _Q_MARKER.match(t.strip())
        if qm and qm.group(1) == "open":
            out.append(Marker(n, "open", tokens(qm.group(2) or "")))
    return out


def without_comments(text: str) -> str:
    """`text` with every HTML comment (a `<!--` to the next `-->`) replaced by the line breaks it held."""
    return _COMMENT.sub(lambda m: "\n" * m.group(0).count("\n"), text)


def page_parts(b: Brief) -> list[tuple[int, str | None, str]]:
    """(first line, level-2 heading or None, text) of each part of the body as render reads it: the lines before the
    first level-2 heading, each heading line alone, and the lines under each heading up to the next (heading given,
    the text empty when no line is under it). In each run of
    lines outside fenced code every HTML comment is replaced by the line breaks it held; fenced lines stay as written.
    A part keeps its lines one for one, so its line k (from 0) is the file line `first + k`."""
    code = fenced(b)
    heads = headings(b)
    rows = body_lines(b)
    last = len(b.lines)

    def part(first: int, end: int) -> str:
        pieces: list[str] = []
        chunk: list[str] = []
        for k in range(first, end):
            if k in code:
                if chunk:
                    pieces.append(without_comments("\n".join(chunk)))
                    chunk = []
                pieces.append(b.lines[k - 1])
            else:
                chunk.append(b.lines[k - 1])
        if chunk:
            pieces.append(without_comments("\n".join(chunk)))
        return "\n".join(pieces)

    out: list[tuple[int, str | None, str]] = []
    start = rows[0][0] if rows else last + 1
    first_head = heads[0][0] if heads else last + 1
    if start < first_head:
        out.append((start, None, part(start, first_head)))
    for i, (n, h) in enumerate(heads):
        end = heads[i + 1][0] if i + 1 < len(heads) else last + 1
        out.append((n, None, b.lines[n - 1]))
        out.append((n + 1, h, part(n + 1, end)))
    return out


_HTML_SPACE = "\t\n\f\r "
_TAG_START = re.compile(r"<(/?)([A-Za-z][^\t\n\f\r />]*)")
_SVG_OPEN = re.compile(r"<svg(?=[\t\n\f\r />])", re.I)


@dataclass
class Tag:
    at: int  # the offset of its `<`
    end: int  # the offset after its `>` (the text's end when it has none)
    name: str
    closing: bool
    attrs: list[tuple[str, str]]  # (name as written, value as written; "" for an item with no value)


def read_tag(text: str, at: int) -> Tag | None:
    """The tag at `text[at]`, `<` and a letter or `</` and a letter, read as an HTML tokenizer reads one: its items are
    `name`, `name=value`, `name="…"` and `name='…'`, and a `>` inside quotes is part of the value; None for no tag."""
    m = _TAG_START.match(text, at)
    if not m:
        return None
    n = len(text)
    j = m.end()
    attrs: list[tuple[str, str]] = []
    while j < n:
        ch = text[j]
        if ch == ">":
            return Tag(at, j + 1, m.group(2), bool(m.group(1)), attrs)
        if ch in _HTML_SPACE or ch == "/":
            j += 1
            continue
        k = j + 1  # a name's first character may be any but space, / and >
        while k < n and text[k] not in _HTML_SPACE and text[k] not in "/>=":
            k += 1
        name = text[j:k]
        j = k
        while j < n and text[j] in _HTML_SPACE:
            j += 1
        if j < n and text[j] == "=":
            j += 1
            while j < n and text[j] in _HTML_SPACE:
                j += 1
            if j < n and text[j] in "\"'":
                close = text.find(text[j], j + 1)
                close = n if close < 0 else close
                attrs.append((name, text[j + 1:close]))
                j = close + 1
            else:
                k = j
                while k < n and text[k] not in _HTML_SPACE and text[k] != ">":
                    k += 1
                attrs.append((name, text[j:k]))
                j = k
        else:
            attrs.append((name, ""))
    return Tag(at, n, m.group(2), bool(m.group(1)), attrs)


def _tags_from(text: str, at: int):
    """The tags of `text` from offset `at`, read in order as an HTML tokenizer reads them: a CDATA section runs to its
    `]]>`, and a `<!`, `<?` or `</` with no letter after it to the next `>`."""
    n = len(text)
    j = at
    while j < n:
        j = text.find("<", j)
        if j < 0:
            return
        tag = read_tag(text, j)
        if tag is not None:
            yield tag
            j = tag.end
        elif text.startswith("<![CDATA[", j):
            close = text.find("]]>", j + 9)
            j = n if close < 0 else close + 3
        elif text.startswith(("<!", "<?", "</"), j):
            close = text.find(">", j + 2)
            j = n if close < 0 else close + 1
        else:
            j += 1


def svgs(text: str, first_line: int = 1) -> list[Svg]:
    """Each SVG of `text`: from a `<svg` to the `</svg>` tag that closes it (nested ones inside it), its tags read as
    read_tag reads them, so a `</svg>` inside a quoted value closes nothing."""
    out: list[Svg] = []
    i = 0
    while True:
        m = _SVG_OPEN.search(text, i)
        if not m:
            return out
        depth = 0
        end = None
        for tag in _tags_from(text, m.start()):
            if tag.name.lower() == "svg":
                depth += -1 if tag.closing else 1
                if depth == 0:
                    end = tag.end
                    break
        if end is None:
            return out  # not closed: the rest of the text is inside it
        out.append(Svg(first_line + text.count("\n", 0, m.start()), text[m.start():end], m.start()))
        i = end


_CSS_URL = re.compile(r"""url\(\s*(["']?)(.*?)\1\s*\)""", re.I | re.S)
_REFS = ("href", "xlink:href", "src")
_BREAKOUT = frozenset((
    "b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed", "font",
    "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing", "menu", "meta", "nobr", "ol", "p",
    "pre", "ruby", "s", "small", "span", "strike", "strong", "sub", "sup", "table", "tt", "u", "ul", "var",
))  # the HTML breakout elements of the briefs area's SVG definition


def svg_problem(svg: str) -> str | None:
    """The first reason, in AC-357.3's order, that an SVG is not self-contained; None when it is. The SVG is read with
    every HTML comment replaced by the line breaks it held, and a tag is read from every `<` and letter (or `</` and
    letter) in it, so a tag the page's reader may start there is judged whatever came before it. Tag and attribute
    names are read as written; attribute values and the text are read with their character references decoded, as
    the browser decodes them, so `@&#105;mport` is an import rule and a `&lt;p&gt;` is text, not a tag."""
    svg = without_comments(svg)
    if re.search(r"<script", svg, re.I):
        return "script element"
    if re.search(r"<foreignObject", svg, re.I):
        return "foreignObject element"
    for m in re.finditer(r"</?[A-Za-z]", svg):
        t = read_tag(svg, m.start())
        if t is not None and t.name.lower() in _BREAKOUT:
            return f"html element {t.name.lower()}"
    tags = [t for t in (read_tag(svg, m.start()) for m in re.finditer(r"<[A-Za-z]", svg)) if t is not None]
    attrs = [(name, html.unescape(value)) for t in tags for name, value in t.attrs]
    for name, _ in attrs:
        if name.lower().startswith("on"):
            return f"event attribute {name}"
    for t in tags:
        if t.name.lower() == "set" or t.name.lower().startswith("animate"):
            for name, value in t.attrs:
                value = html.unescape(value)
                if name.lower() == "attributename" and value.strip().lower() in _REFS:
                    return f"animated reference {value}"
    for name, value in attrs:
        if name.lower() in _REFS and not value.startswith("#"):
            return f"external reference {value}"
    text = html.unescape(svg)  # every attribute value and the text between tags, decoded
    for m in _CSS_URL.finditer(text):
        if not m.group(2).strip().startswith("#"):
            return f"external reference {m.group(2).strip()}"
    if re.search(r"@import", text, re.I):
        return "import rule"
    if re.search(r"image-set\(", text, re.I):
        return "image-set function"
    return None


# ---------------------------------------------------------------- members

@dataclass
class Member:
    prd: str  # its PRD cell (the own PRD's slug for an area brief)
    dir: Path | None  # its PRD folder, None for a git URL Location
    found: bool
    own: bool
    ids: list[str] = field(default_factory=list)  # the row's IDs cell (a change-set brief)
    model: Any = None  # the loaded Prd of a found member


def repository_root(prd_dir: Path) -> Path:
    return (Path(prd_dir) / "../../..").resolve()


def _location_path(cell: str) -> str | None:
    loc = cell.strip()
    if len(loc) >= 2 and loc[0] == loc[-1] == "`":
        loc = loc[1:-1]
    if not loc or _URL_LOCATION.match(loc):
        return None
    return loc


def members(own, scope: str) -> list[Member]:
    """The members of a brief of `scope` whose own PRD is the loaded Prd `own`; [] for a change set with no record."""
    slug = own.frontmatter.get("prd", own.root.name)
    if is_area_scope(scope):
        return [Member(slug, own.root, True, True, model=own)]
    cs = own.change_sets.get(scope)
    if cs is None:
        return []
    root = repository_root(own.root)
    out: list[Member] = []
    for row in cs.rows:
        ids = [x for x in re.split(r"[,\s]+", row.ids) if re.fullmatch(r"(?:UJ|FR|NFR)-\d+", x)]
        if row.prd == slug:
            out.append(Member(row.prd, own.root, True, True, ids, own))
            continue
        loc = _location_path(row.location)
        if loc is None:
            out.append(Member(row.prd, None, False, False, ids))
            continue
        d = (root / loc / "docs/prd" / row.prd).resolve()
        out.append(Member(row.prd, d, (d / "prd.md").is_file(), False, ids))
    return out


def load_member(m: Member):
    if m.model is None and m.found:
        from .model import load
        m.model = load(m.dir)
    return m.model


def member_areas(m: Member, scope: str) -> list[str]:
    """The member areas of member `m` (features/briefs.md, Words used below)."""
    if is_area_scope(scope):
        return [scope] if m.own else []
    if not m.found:
        return []
    prd = load_member(m)
    wanted = set(m.ids)
    areas = []
    for rel in sorted(r for r in prd.docs if re.fullmatch(r"features/[^/]+\.md", r)):
        if any(blk.file == rel and blk.id in wanted for blk in prd.blocks):
            areas.append(Path(rel).stem)
    return areas


def area_pack_name(prd, area: str) -> str:
    from .packs import profile
    return profile(prd, area)[0].name


def split_cited(token: str) -> tuple[str | None, str] | None:
    """(prefix or None, ID) of a token of AC-355.3's forms; None for any other token."""
    m = _CITED.fullmatch(token)
    return (m.group(1), m.group(2)) if m else None


def lookup(prd, ident: str) -> tuple[Any, bool] | None:
    """(the block holding `ident` (itself, or the block of an AC), removed?) in the loaded Prd, or None."""
    for blk in prd.blocks:
        if blk.id == ident:
            return blk, blk.status == "removed"
        for ac in blk.acs:
            if ac.id == ident:
                return blk, ac.removed
    return None


# ---------------------------------------------------------------- the seven rules

class _Ctx:
    """One brief with its own PRD: what more than one rule needs, read once."""

    def __init__(self, b: Brief, own):
        self.b = b
        self.own = own
        self.slug = own.frontmatter.get("prd", own.root.name)
        self.scope = b.scope()
        self.area = is_area_scope(self.scope)
        self._members = None

    @property
    def members(self) -> list[Member]:
        if self._members is None:
            self._members = members(self.own, self.scope)
        return self._members

    def member(self, prefix: str | None) -> Member | None:
        if prefix is None or prefix == self.slug:
            return next((m for m in self.members if m.own), None) or Member(self.slug, self.own.root, True, True, model=self.own)
        return next((m for m in self.members if m.prd == prefix), None)


def _f(b: Brief, line: int, rule: str, message: str) -> Finding:
    return Finding(b.rel, line, rule, message)


def _front_matter(c: _Ctx) -> list[Finding]:
    b, fm = c.b, c.b.fm
    R = "brief-front-matter"
    out = [_f(b, 1, R, f"missing key '{k}'") for k in KEYS if k not in fm]
    at = lambda k: b.key_lines.get(k, 1)  # noqa: E731
    if "brief" in fm and str(fm["brief"]) != b.path.stem:
        out.append(_f(b, at("brief"), R, f"brief '{fm['brief']}' does not match the file name {b.path.stem}"))
    if "state" in fm and fm["state"] not in STATES:
        out.append(_f(b, at("state"), R, f"state '{fm['state']}' is not one of proposed, in-development, live"))
    if "requester" in fm and "@" in str(fm["requester"]):
        out.append(_f(b, at("requester"), R, "requester must be a name, not an address"))
    if "made-from" in fm and not made_from_ok(fm["made-from"]):
        out.append(_f(b, at("made-from"), R, "made-from must map each member to its version X.Y.Z"))
    if "rev" in fm and not (isinstance(fm["rev"], int) and not isinstance(fm["rev"], bool) and fm["rev"] >= 1):
        out.append(_f(b, at("rev"), R, "rev must be a whole number of at least 1"))
    if "brief" in fm:
        scope = str(fm["brief"])
        if is_area_scope(scope):
            if not (c.own.root / "features" / f"{scope}.md").is_file():
                out.append(_f(b, at("brief"), R, f"brief '{scope}': no area features/{scope}.md"))
        elif not (c.own.root / "changes" / f"{scope}.md").is_file():
            out.append(_f(b, at("brief"), R, f"brief '{scope}': no change-set record changes/{scope}.md"))
    for n, item, line in figure_items(b):
        fid = item.get("id") if isinstance(item, dict) else None
        if not (isinstance(fid, str) and _FIG_ID.fullmatch(fid)):
            out.append(_f(b, line, R, f"figure {n}: id must be F and a number"))
            continue
        earlier = next((k for k, it, _ in figure_items(b)[: n - 1] if isinstance(it, dict) and it.get("id") == fid), None)
        if earlier is not None:
            out.append(_f(b, line, R, f"figure {fid}: id repeats figure {earlier}"))
        has_value, has_rows = "value" in item, "rows" in item
        if not has_value and not has_rows:
            out.append(_f(b, line, R, f"figure {fid}: has neither value nor rows"))
        elif has_value and has_rows:
            out.append(_f(b, line, R, f"figure {fid}: has both value and rows"))
        if has_rows:
            data = item["rows"].get("data") if isinstance(item["rows"], dict) else None
            if isinstance(data, list) and len(data) > MAX_ROWS:
                out.append(_f(b, line, R, f"figure {fid}: rows holds {len(data)} rows; at most {MAX_ROWS}"))
    return out


def made_from_ok(value) -> bool:
    """A mapping from a name to a version X.Y.Z, or to a format-2 member's change number CH-nnn (AC-354.8)."""
    return isinstance(value, dict) and all(isinstance(k, str) and isinstance(v, str)
                                           and (_VERSION.fullmatch(v) or CHANGE_NO.fullmatch(v))
                                           for k, v in value.items())


def figure_items(b: Brief) -> list[tuple[int, Any, int]]:
    """(position from 1, item, its first file line) of each item of the front matter's `figures` list."""
    figs = b.fm.get("figures") if b.fm else None
    if not isinstance(figs, list):
        return []
    base = b.key_lines.get("figures", 1)
    return [(i, it, (it.line + 1) if isinstance(it, LineDict) else base) for i, it in enumerate(figs, 1)]


def figure_ids(b: Brief) -> set[str]:
    return {it["id"] for _, it, _ in figure_items(b) if isinstance(it, dict) and isinstance(it.get("id"), str)}


def _sections(c: _Ctx) -> list[Finding]:
    b = c.b
    R = "brief-sections"
    order = list(SECTIONS) + [ANSWERS]
    heads = headings(b)
    names = [h for _, h in heads]
    out = [_f(b, 1, R, f"missing section '{h}'") for h in SECTIONS if h not in names]
    seen: list[int] = []
    for n, h in heads:
        if h not in order:
            out.append(_f(b, n, R, f"unexpected section '{h}'"))
            continue
        k = order.index(h)
        if any(j > k for j in seen):
            out.append(_f(b, n, R, f"section '{h}' is out of order"))
        seen.append(k)
    return out


def _claims(c: _Ctx) -> list[Finding]:
    b = c.b
    out = []
    for u in units(b):
        if u.section not in CLAIM_SECTIONS or u.in_pack:
            continue
        if u.kind == "paragraph" and (u.text.strip() == "Nothing yet." or not _FIG_REF.sub("", u.text).strip()):
            continue
        if u.marker_ids() is None:
            out.append(_f(b, u.line, "brief-claim-unmarked", f"a {u.kind} in '{u.section}' has no ids marker"))
    return out


def _ids(c: _Ctx) -> list[Finding]:
    b = c.b
    R = "brief-id-unknown"
    out = []
    for mk in markers(b):
        for tok in mk.tokens:
            parts = split_cited(tok)
            if parts is None:
                out.append(_f(b, mk.line, R, f"'{tok}' is not an ID"))
                continue
            prefix, ident = parts
            if prefix is not None and prefix != c.slug:
                if c.area:
                    out.append(_f(b, mk.line, R, f"'{tok}': an area brief cites its own PRD only"))
                    continue
                m = c.member(prefix)
                if m is None:
                    out.append(_f(b, mk.line, R, f"'{tok}': {prefix} is not a member of {c.scope}"))
                    continue
                if not m.found:
                    continue
                prd = load_member(m)
            else:
                prd = c.own
            hit = lookup(prd, ident)
            if hit is None:
                out.append(_f(b, mk.line, R, f"{tok} is in no member PRD"))
            elif hit[1]:
                out.append(_f(b, mk.line, R, f"{tok} is removed"))
    return out


def _figures(c: _Ctx) -> list[Finding]:
    b = c.b
    R = "brief-figure"
    out = []
    for _, item, line in figure_items(b):
        fid = item.get("id") if isinstance(item, dict) else None
        if not (isinstance(fid, str) and _FIG_ID.fullmatch(fid)):
            continue  # AC-354.5's id finding alone names it
        label = item.get("label")
        if not (isinstance(label, str) and label):
            out.append(_f(b, line, R, f"figure {fid}: missing label"))
        sql = item.get("sql")
        if not (isinstance(sql, str) and sql.strip()):
            out.append(_f(b, line, R, f"figure {fid}: missing sql"))
        as_of = item.get("as-of")
        if not isinstance(as_of, str):
            out.append(_f(b, line, R, f"figure {fid}: missing as-of"))
        elif not iso_datetime(as_of):
            out.append(_f(b, line, R, f"figure {fid}: as-of '{as_of}' is not an ISO 8601 date and time"))
    in_svg: dict[tuple[int, str], int] = {}  # (line, F<n>) -> its references inside an SVG as the page gets it
    for first, head, text in page_parts(b):
        if head == ANSWERS:
            continue
        for s in svgs(text, first):
            for m in _FIG_REF.finditer(s.text):
                n = s.line + s.text.count("\n", 0, m.start())
                in_svg[(n, m.group(1))] = in_svg.get((n, m.group(1)), 0) + 1
                out.append(_f(b, n, R, f"{{{{{m.group(1)}}}}} is inside an SVG; put it outside the SVG"))
    known = figure_ids(b)
    secs = section_of(b)
    for n, t in body_lines(b):
        if secs.get(n) == ANSWERS or t.rstrip() == ANSWERS:
            continue
        for m in _FIG_REF.finditer(t):
            if in_svg.get((n, m.group(1)), 0) > 0:
                in_svg[(n, m.group(1))] -= 1  # AC-356.6's finding takes this reference's place
                continue
            if m.group(1) not in known:
                out.append(_f(b, n, R, f"{{{{{m.group(1)}}}}} names no figure"))
    return out


def iso_datetime(value: str) -> bool:
    if not _ISO.fullmatch(value):
        return False
    from datetime import datetime
    try:
        datetime.fromisoformat(value)
    except ValueError:
        return False
    return True


@dataclass
class Question:
    qid: str | None  # Q<n>, None for a malformed heading
    line: int
    marker: str | None  # the marker line's text, stripped, or None
    marker_line: int | None
    kind: str | None  # open | noticed
    rest: str


def questions(b: Brief) -> list[Question]:
    """Each level-3 heading of the section Questions for you, with the question marker on its next non-empty line."""
    code = fenced(b)
    secs = section_of(b)
    rows = body_lines(b)
    out = []
    for i, (n, t) in enumerate(rows):
        if n in code or secs.get(n) != QUESTIONS or not t.startswith("### "):
            continue
        hm = _Q_HEADING.match(t.rstrip())
        nxt = next(((m, s) for m, s in rows[i + 1:] if s.strip()), None)
        qm = _Q_MARKER.match(nxt[1].strip()) if nxt and nxt[0] not in code else None
        out.append(Question(f"Q{hm.group(1)}" if hm else None, n, nxt[1].strip() if qm else None, nxt[0] if qm else None,
                            qm.group(1) if qm else None, (qm.group(2) or "") if qm else ""))
    return out


def _questions(c: _Ctx) -> list[Finding]:
    b = c.b
    R = "brief-question"
    out = []
    seen: set[str] = set()
    known = figure_ids(b)
    for q in questions(b):
        if q.qid is None:
            out.append(_f(b, q.line, R, "question heading must be ### Q<n> <title>"))
            continue
        if q.qid in seen:
            out.append(_f(b, q.line, R, f"question {q.qid} repeats an earlier {q.qid}"))
        seen.add(q.qid)
        if q.marker is None:
            out.append(_f(b, q.line, R, f"question {q.qid} has no q marker"))
            continue
        if q.kind == "open":
            if not tokens(q.rest):
                out.append(_f(b, q.marker_line, R, f"question {q.qid}: an open marker cites no ID"))
            continue
        ev = _EVIDENCE.search(q.rest)
        fg = _FIGURES.search(q.rest)
        if ev is None and fg is None:
            out.append(_f(b, q.marker_line, R, f"question {q.qid}: a noticed marker needs evidence or figures"))
            continue
        if ev is not None and not _EVIDENCE_VALUE.fullmatch(ev.group(1)):
            out.append(_f(b, q.marker_line, R,
                          f"question {q.qid}: evidence '{ev.group(1)}' must be <path>:<line> or <path>:<first>-<last>"))
        for fid in (x for x in (fg.group(1).split(",") if fg else []) if x):
            if fid not in known:
                out.append(_f(b, q.marker_line, R, f"question {q.qid}: figures={fid} names no figure"))
    return out


def _packs(c: _Ctx) -> list[Finding]:
    b = c.b
    R = "brief-pack-block"
    blocks, problems = pack_blocks(b)
    out = [_f(b, n, R, msg) for n, msg in problems]
    for p in blocks:
        prefix, _, name = p.area.rpartition(":")
        if not prefix:
            m = next((x for x in c.members if x.own), None)
            areas = member_areas(m, c.scope) if m else []
            if name not in areas:
                out.append(_f(b, p.line, R, f"pack block names area '{p.area}', which is not a member area"))
                continue
            prd = c.own
        else:
            m = c.member(prefix) if prefix != c.slug and not c.area else None
            if m is None or m.own:
                out.append(_f(b, p.line, R, f"pack block names area '{p.area}', which is not a member area"))
                continue
            if not m.found:
                continue
            if name not in member_areas(m, c.scope):
                out.append(_f(b, p.line, R, f"pack block names area '{p.area}', which is not a member area"))
                continue
            prd = load_member(m)
        uses = area_pack_name(prd, name)
        if uses != p.pack:
            out.append(_f(b, p.line, R, f"pack block names pack '{p.pack}', but area '{p.area}' uses pack '{uses}'"))
    for first, _, text in page_parts(b):  # each SVG as render puts it on the page (AC-362.5)
        for s in svgs(text, first):
            why = svg_problem(s.text)
            if why:
                out.append(_f(b, s.line, R, f"svg is not self-contained: {why}"))
    return out


_RULE_FNS = {"brief-sections": _sections, "brief-claim-unmarked": _claims, "brief-id-unknown": _ids,
             "brief-figure": _figures, "brief-question": _questions, "brief-pack-block": _packs}


def findings(b: Brief, own) -> list[Finding]:
    """Every finding of the seven rules for brief `b` of the loaded Prd `own`, sorted by line and then rule."""
    if b.fm is None:
        return [_f(b, 1, "brief-front-matter", b.front_problem)]
    c = _Ctx(b, own)
    out = _front_matter(c)
    for fn in _RULE_FNS.values():
        out += fn(c)
    return sorted(out, key=lambda f: (f.line, f.rule))


def brief_files(prd_dir: Path) -> list[Path]:
    """The brief files of a PRD folder: regular files directly in briefs/ whose names end in .md, by name."""
    d = Path(prd_dir) / BRIEFS_DIR
    return sorted((p for p in d.iterdir() if p.name.endswith(".md") and p.is_file()), key=lambda p: p.name) if d.is_dir() else []


def prd_findings(own) -> list[Finding]:
    """Every brief finding of a loaded Prd, read once per Prd (the seven registered rules share it)."""
    cache = own.__dict__.get("_brief_findings")
    if cache is None:
        cache = []
        for p in brief_files(own.root):
            cache += findings(read(p), own)
        own.__dict__["_brief_findings"] = cache
    return cache
