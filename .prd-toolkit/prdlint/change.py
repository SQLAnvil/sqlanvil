"""The change bookkeeping behind prd_change.py: next IDs, the PRD digest and the version bump (record and approve join them)."""
import copy
import hashlib
import io
import json
import os
import re
import subprocess
import tarfile
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from . import model, snapshot
from .markdown import sections, tables
from .deps import require
from .rules.contracts import custom_types

yaml = require("yaml", "pyyaml")

REVIEW_FILE = ".prd-review.json"
README = "README.md"  # the folder's generated root guide (prd_block.py): never part of the PRD's source
_NUM = re.compile(r"(?:UJ|FR|NFR)-(\d+)")
_KIND = re.compile(r"^(?:(UJ|FR|NFR)|(AC|T)-(\d+)|(S|P))$")
_FM_DROP = re.compile(r"^(?:version|updated):")


class ChangeError(Exception):
    """A change the script refuses; the CLI prints `refused: <message>` and exits 1."""


class UsageError(Exception):
    """A call the script cannot run (a ref with no PRD); the CLI prints the message as one line and exits 2."""


def _section(prd: model.Prd, number: int):
    return next((s for s in prd.sections if s.number == number), None)


def _max(numbers) -> int:
    return max(numbers, default=0)


CHANGE_NO = "Change no."
_LOG_COLUMNS = ("Version", "Change", "IDs", CHANGE_NO)
_CH_ID = re.compile(r"(?<![\w-])CH-(\d{3,})(?![\w-])")


def change_number(cell: str) -> str | None:
    """The change number `CH-nnn` a §14 Change no. cell holds, or None."""
    m = _CH_ID.search(cell)
    return m.group(0) if m else None


def log_columns(header: list[str], fmt2: bool) -> dict[str, int | None]:
    """The index of the §14 Version, Change, IDs and Change no. cells: on a format-2 PRD the columns the header row
    names (AC-514.4), None for one it does not name; on a format-1 PRD the fixed Version | Date | Change | IDs."""
    if not fmt2:
        return {"Version": 0, "Change": 2, "IDs": 3, CHANGE_NO: None}
    names = [h.strip() for h in header]
    return {k: (names.index(k) if k in names else None) for k in _LOG_COLUMNS}


def cell_at(cells: list[str], index: int | None) -> str:
    return cells[index] if index is not None and index < len(cells) else ""


def _changelog_ids(prd: model.Prd) -> str:
    """The §14 IDs cells, joined by spaces; on a format-2 PRD the column the header names IDs (AC-514.4)."""
    s = _section(prd, 14)
    fmt2 = format_2(prd)
    out = []
    for t in tables(s.body) if s else []:
        col = log_columns(t.header, fmt2)["IDs"]
        out += [c for r in t.rows if (c := cell_at(r.cells, col))]
    return " ".join(out)


def _sp_numbers(rec, letter: str, changelog_ids: str) -> list[int]:
    """S or P numbers: practices.md's ID cells and the changelog's IDs cells (AC-054.1, AC-054.2)."""
    cells = [s.id for s in rec.sources] if letter == "S" else [p.id for p in rec.practices]
    own = re.compile(rf"{letter}-([0-9]+)")
    nums = [int(f.group(1)) for c in cells if (f := own.fullmatch(c))]
    return nums + [int(n) for n in re.findall(rf"(?<![\w-]){letter}-([0-9]+)(?![\w-])", changelog_ids)]


def _uj_numbers(prd: model.Prd, changelog_ids: str) -> list[int]:
    nums = [int(b.id[3:]) for b in prd.blocks if b.kind == "UJ"]
    nums += [int(r.id[3:]) for r in prd.index if r.id.startswith("UJ-") and r.id[3:].isdigit()]
    return nums + [int(n) for n in re.findall(r"UJ-(\d+)", changelog_ids)]


def _fr_numbers(prd: model.Prd, changelog_ids: str) -> list[tuple[int, str]]:
    """(number, kind) of each FR and NFR ID of the blocks, the index and the changelog: one sequence across both kinds."""
    nums = [(int(b.id.split("-")[1]), b.kind) for b in prd.blocks if b.kind in ("FR", "NFR")]
    nums += [(int(r.id.split("-")[1]), r.id.split("-")[0]) for r in prd.index
             if r.id.startswith(("FR-", "NFR-")) and r.id.split("-")[1].isdigit()]
    return nums + [(int(n), k) for k, n in re.findall(r"(FR|NFR)-(\d+)", changelog_ids)]


def _t_ids(prd: model.Prd, blocks, changelog_ids: str) -> list[str]:
    """The T-ids of `blocks`' Tests lines, of the test cases and of the changelog."""
    return [t[0] for b in blocks for t in b.tests] + [c.id for c in prd.test_cases] + re.findall(r"T-\d+\.\d+", changelog_ids)


def next_id(prd: model.Prd, kind: str) -> str:
    """The next free ID of `kind` (FR, NFR, UJ, S, P, AC-<nnn> or T-<nnn>); reads only, never writes."""
    m = _KIND.match(kind)
    if not m:
        raise ChangeError(f"unknown kind {kind}; use FR, NFR, UJ, S, P, AC-<nnn> or T-<nnn>")
    changelog_ids = _changelog_ids(prd)
    if m.group(4):  # S or P: practices.md's ID cells and the changelog's IDs cells (AC-054.1, AC-054.2)
        from . import practices

        letter = m.group(4)
        return f"{letter}-{_max(_sp_numbers(practices.load(prd), letter, changelog_ids)) + 1:02d}"
    if m.group(1) == "UJ":
        return f"UJ-{_max(_uj_numbers(prd, changelog_ids)) + 1:02d}"
    if m.group(1):  # FR or NFR: one sequence across both kinds
        return f"{m.group(1)}-{_max(n for n, _ in _fr_numbers(prd, changelog_ids)) + 1:03d}"
    nnn = m.group(3)
    block = next((b for b in prd.blocks if b.kind in ("FR", "NFR") and int(b.id.split("-")[1]) == int(nnn)), None)
    if block is None:
        raise ChangeError(f"no block FR-{nnn} or NFR-{nnn}")
    n = int(nnn)
    if m.group(2) == "AC":
        return f"AC-{n:03d}.{_max(int(a.id.split('.')[1]) for a in block.acs) + 1}"
    found = (re.fullmatch(r"T-(\d+)\.(\d+)", i) for i in _t_ids(prd, [block], changelog_ids))
    return f"T-{n:03d}.{_max(int(f.group(2)) for f in found if f and int(f.group(1)) == n) + 1}"


def _listed(root: Path) -> list[Path]:
    """Every file under root, found on disk; git is not asked, so an ignored folder still hashes and no repository is needed."""
    return [p for p in root.rglob("*") if p.is_file()]


def _skipped(rel: str) -> bool:
    parts = rel.split("/")
    if parts[-1] == REVIEW_FILE and len(parts) == 1:
        return True
    if rel == README:
        return True
    return any(p == "__pycache__" or (p.startswith(".") and p != ".gitkeep") for p in parts)


def _normalized_prd_md(prd: model.Prd, drop_lines: re.Pattern = _FM_DROP) -> str:
    """prd.md without the frontmatter version: and updated: lines and the §11 and §14 table rows."""
    drop: set[int] = set()
    for number in (11, 14):
        s = _section(prd, number)
        for t in tables(s.body) if s else []:
            drop.update(r.line for r in t.rows)
    lines = prd.docs["prd.md"].split("\n")
    if lines and lines[0].strip() == "---":
        for i in range(1, len(lines)):
            if lines[i].strip() == "---":
                break
            if drop_lines.match(lines[i]):
                drop.add(i + 1)
    return "\n".join(ln for n, ln in enumerate(lines, 1) if n not in drop)


def digest(prd_root: Path, prd: model.Prd | None = None) -> str:
    """SHA-256 hex over the PRD folder's files in sorted relative-path order (`path\\0content\\0`), prd.md normalized.
    `prd` is the folder's PRD when the caller has loaded it already; else it is loaded here."""
    root = Path(prd_root).resolve()
    prd = model.load(root) if prd is None else prd
    h = hashlib.sha256()
    rels = {p.relative_to(root).as_posix(): p for p in _listed(root)}
    for rel in sorted(r for r in rels if not _skipped(r)):
        content = _normalized_prd_md(prd).encode("utf-8") if rel == "prd.md" else rels[rel].read_bytes()
        h.update(rel.encode("utf-8") + b"\0" + content + b"\0")
    return h.hexdigest()


# ---------------------------------------------------------------- bump

LEVELS = ("patch", "minor", "major")
JUDGMENT = "needs judgment"

# (item, level) per row of the spec's bump table, in spec order; `_rule(i)` is the one place a level is read
BUMP_RULES: tuple[tuple[str, str], ...] = (
    ("a new block or AC", "minor"),
    ("a new test case under a new AC", "minor"),
    ("a removed block or AC", "major"),
    ("a removed contract item", "major"),
    ("an AC whose text changed (not equal after lowercasing, removing punctuation and collapsing whitespace)", JUDGMENT),
    ("an AC whose text is equal after that normalization, a changed title, Flow, Edge cases or glossary meaning", "patch"),
    ("a changed test case or contract item under an unchanged AC", JUDGMENT),
    ("a changed test case under a changed AC", "major"),
    ("a new test case under an unchanged AC that cites an open errors.md entry", "patch"),
    ("any other new test case under an unchanged AC", JUDGMENT),
    ("a changed version on a `Pack:` or `Target: pack` line, the pack's name and source unchanged", "patch"),
    ("a moved block `Status:` value", "patch"),
    ("any other changed file in the PRD folder", JUDGMENT),
)
(_NEW, _NEW_TEST, _GONE, _GONE_ITEM, _AC_TEXT, _PROSE, _CHANGED_UNDER_SAME, _CHANGED_UNDER_CHANGED, _REGRESSION, _OTHER_TEST, _PACK_VERSION,
 _STATUS, _OTHER_FILE) = range(13)
_BASE_FM_DROP = re.compile(r"^(?:version|updated|status):")
_FIELD = re.compile(r"^([A-Za-z][\w ()/-]*?):")
_PROSE_FIELDS = ("Flow", "Edge cases")
_IGNORED_FIELDS = ("Status", "Source", "Acceptance (EARS)", "AC")


@dataclass
class BumpItem:
    id: str
    file: str
    line: int
    change: str  # added | removed | changed
    level: str
    reason: str


@dataclass
class Bump:
    level: str
    items: list[BumpItem] = field(default_factory=list)


def _rule(index: int, detail: str = "") -> tuple[str, str]:
    """(reason, level) of BUMP_RULES row `index`; the unclassified row names its file."""
    text, level = BUMP_RULES[index]
    if index == _STATUS:
        return f"status {detail}", level
    return (f"unclassified change in {detail}" if index == _OTHER_FILE else text), level


def _ac_norm(text: str) -> str:
    return " ".join(re.sub(r"[^\w\s]|_", "", text.lower()).split())


def _canon(text: str) -> str:
    return " ".join(text.split())


def _dump(node) -> str:
    return _canon(yaml.safe_dump(json.loads(json.dumps(node, default=str)), sort_keys=True))


def contract_items(prd: model.Prd) -> dict[str, dict[str, str]]:
    """file (PRD-relative) -> item name -> canonical text: OpenAPI operations, events, SQL tables, errors.yaml codes,
    config.yaml keys and pack contract items; any other contracts file (fixtures excepted) is one item named after it."""
    root = prd.root
    out: dict[str, dict[str, str]] = {}
    c = snapshot.contracts_of(prd)
    found = snapshot.items(c)
    for kind, name in (("op", "openapi.yaml"), ("table", "schema.sql"), ("event", "events.md")):
        if name in c.files:
            out[f"contracts/{name}"] = {n: _canon(snapshot.item_text(c, kind, n) or "") for n in sorted(found[kind])}
    custom = {f for _, _, files, _ in custom_types(prd) for f in files}
    for rel in sorted(p.relative_to(root).as_posix() for p in (root / "contracts").rglob("*") if p.is_file()):
        if rel in out or rel.startswith("contracts/fixtures/"):
            continue
        data = prd.yaml.get(rel)
        if rel == "contracts/errors.yaml" and isinstance(data, dict):
            out[rel] = {str(k): _dump(v) for k, v in data.items()}
        elif rel == "contracts/config.yaml" and isinstance(data, dict) and isinstance(data.get("settings"), dict):
            out[rel] = {str(k): _dump(v) for k, v in data["settings"].items()}
        elif rel in custom and isinstance(data, dict):
            out[rel] = {str(k): _dump(v) for k, v in data.items()}
        else:
            out[rel] = {rel: _canon((root / rel).read_text(encoding="utf-8", errors="replace"))}
    return out


def _contract_lines(prd: model.Prd, items: dict[str, dict[str, str]]) -> dict[str, dict[str, int]]:
    """file -> item name -> the line its definition starts on: the YAML key's line, else the first line naming it, else 1."""
    out: dict[str, dict[str, int]] = {}
    for file, names in items.items():
        data = prd.yaml.get(file)
        if isinstance(data, dict) and isinstance(data.get("settings"), dict) and file == "contracts/config.yaml":
            data = data["settings"]
        keyed = {str(k): n for k, n in getattr(data, "key_lines", {}).items()}
        text = (prd.root / file).read_text(encoding="utf-8", errors="replace").lower().split("\n")
        out[file] = {n: keyed.get(n) or next((i for i, ln in enumerate(text, 1) if n.lower() in ln), 1) for n in names}
    return out


def repo_root(prd_root: Path) -> Path:
    """The top of the git repository holding `prd_root`; UsageError when it is in none."""
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=prd_root, capture_output=True, text=True)
    if top.returncode != 0:
        raise UsageError(f"bump: {prd_root} is not in a git repository")
    return Path(top.stdout.strip())


def _load_base(repo_root: Path, rel: str, base: str, into: Path) -> model.Prd:
    """The PRD folder `rel` as it was at `base`, extracted from `git archive` into `into`."""
    nope = UsageError(f"bump: {base} has no {rel}")
    sha = subprocess.run(["git", "rev-parse", "-q", "--verify", "--end-of-options", f"{base}^{{commit}}"], cwd=repo_root, capture_output=True)
    if sha.returncode != 0:
        raise nope
    arc = subprocess.run(["git", "archive", "--format=tar", sha.stdout.decode().strip(), "--", rel], cwd=repo_root, capture_output=True)
    if arc.returncode != 0:
        raise nope
    with tarfile.open(fileobj=io.BytesIO(arc.stdout)) as tar:
        for m in tar:
            dest = (into / m.name).resolve()
            if m.isfile() and dest.is_relative_to(into.resolve()):
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(tar.extractfile(m).read())
    try:
        return model.load(into / rel)
    except model.NotAPrd:
        raise nope from None


def _files(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in _listed(root) if not _skipped(p.relative_to(root).as_posix())}


def _fields(block: model.ReqBlock) -> dict[str, str]:
    """A block's body by field name (Flow, Edge cases, Errors, ...); AC lines and their continuations are the field AC."""
    out: dict[str, list[str]] = {}
    cur = ""
    for _, text in block.lines:
        if not text.strip():
            continue
        if text.startswith("- AC-"):
            cur = "AC"
        elif not text[0].isspace():
            m = _FIELD.match(text)
            cur = m.group(1) if m else "(text)"
        out.setdefault(cur, []).append(text.rstrip())
    return {k: "\n".join(v) for k, v in out.items()}


def _outside_blocks(prd: model.Prd, rel: str) -> str:
    """A features file's text with every requirement block (heading and body) removed."""
    inside = {b.line for b in prd.blocks if b.file == rel} | {n for b in prd.blocks if b.file == rel for n, _ in b.lines}
    return "\n".join(t.rstrip() for n, t in enumerate(prd.docs.get(rel, "").split("\n"), 1) if n not in inside).strip()


def _removed(b: model.ReqBlock) -> bool:
    return (b.status or "").lower().startswith("removed")


def _block_id_of_ac(ac_id: str) -> str:
    return "AC-" + ac_id[3:].split(".")[0]


def _ac_states(old: model.Prd, new: model.Prd) -> dict[str, str]:
    """AC id -> new | unchanged | changed | removed, from the two PRDs; a wording-only edit is unchanged."""
    old_acs = {a.id: a for b in old.blocks for a in b.acs}
    out: dict[str, str] = {}
    for b in new.blocks:
        for a in b.acs:
            before = old_acs.get(a.id)
            if a.removed:
                out[a.id] = "removed" if before and not before.removed else "unchanged"
            elif before is None or before.removed:
                out[a.id] = "new"
            else:
                out[a.id] = "unchanged" if _ac_norm(a.text) == _ac_norm(before.text) else "changed"
    for a in old_acs.values():
        if not a.removed and a.id not in out:
            out[a.id] = "removed"
    return out


def _pack_lines(prd: model.Prd) -> list[model.PackRef]:
    """Every `Pack:` and `Target: pack` line of the PRD: section 1's first, then each area's in file order."""
    return ([prd.pack_ref] if prd.pack_ref else []) + [t.pack for t in sorted(prd.targets.values(), key=lambda t: t.file) if t.pack]


def _pack_token(ref: model.PackRef, version: str | None = None) -> str:
    return f"{ref.name} {version or ref.version} ({ref.source})"


def _pack_moves(old: model.Prd, new: model.Prd) -> list[tuple[model.PackRef, model.PackRef]]:
    """(base ref, working ref) of each line whose pack version moved, its file, name and source unchanged."""
    was = {r.file: r for r in _pack_lines(old)}
    return [(was[r.file], r) for r in _pack_lines(new)
            if r.file in was and (was[r.file].name, was[r.file].source) == (r.name, r.source) and was[r.file].version != r.version]


def _without_moves(prd: model.Prd, moves) -> model.Prd:
    """A copy of `prd` whose moved pack lines carry the base version again, so the other diffs see only the rest."""
    docs = dict(prd.docs)
    for was, now in moves:
        lines = docs[now.file].split("\n")
        lines[now.line - 1] = lines[now.line - 1].replace(_pack_token(now), _pack_token(was), 1)
        docs[now.file] = "\n".join(lines)
    same = copy.copy(prd)
    same.docs = docs
    return same


@dataclass
class _Diff:
    """The two PRDs and the items found so far; the `_diff_*` helpers read it and add to `items`. `same` is `new` with
    each moved pack version put back, for the diffs that compare whole lines."""
    old: model.Prd
    new: model.Prd
    items: list[BumpItem] = field(default_factory=list)

    def __post_init__(self):
        self.moves = _pack_moves(self.old, self.new)
        self.same = _without_moves(self.new, self.moves)
        self.old_blocks = {b.id: b for b in self.old.blocks}
        self.new_blocks = {b.id: b for b in self.new.blocks}
        self.gone = {i for i, b in self.old_blocks.items() if not _removed(b) and (i not in self.new_blocks or _removed(self.new_blocks[i]))}
        self.fresh = set(self.new_blocks) - set(self.old_blocks)
        self.ac_state = _ac_states(self.old, self.new)
        self.block_of_ac = {_block_id_of_ac(a.id): b.id for b in [*self.old.blocks, *self.new.blocks] for a in b.acs}

    def add(self, index: int, id_: str, file: str, line: int, change: str, detail: str | None = None) -> None:
        reason, level = _rule(index, file if detail is None else detail)
        self.items.append(BumpItem(id_, file, line or 1, change, level, reason))

    def covered(self, ac_id: str) -> bool:
        """Is this AC inside a block that was added or removed, so the block's own item speaks for it?"""
        block = self.block_of_ac.get(_block_id_of_ac(ac_id))
        return block in self.gone or block in self.fresh


_TEST_REF = re.compile(r"T-\d+\.\d+\s*\[[^\]]+\]")


def _tests_rest(b: model.ReqBlock) -> str:
    """A block's `Tests:` text without its T-id [level] tags and its (test-cases/<file>) part."""
    text = " ".join(t for _, t in model._field_lines(b.lines, "Tests")).replace(b.tests_file or "\0", "")
    return re.sub(r"[\s,()]+", " ", _TEST_REF.sub("", text)).strip()


def _tests_line_follows_cases(d: _Diff, before: model.ReqBlock, now: model.ReqBlock) -> bool:
    """Is the edit of a block's `Tests:` line only the T-ids of cases added or removed for it in this diff, with every
    `[level]` tag and the `(test-cases/<file>)` part agreeing with the cases? Then the cases carry their own rule."""
    old_cases = {t.id: t for t in d.old.test_cases}
    new_cases = {t.id: t for t in d.new.test_cases}
    was, now_ids = {t for t, _, _ in before.tests}, {t for t, _, _ in now.tests}

    def mine(tc: model.TestCase) -> bool:
        return d.block_of_ac.get(_block_id_of_ac(_owner_ac(tc))) == now.id

    if not all(t in new_cases and t not in old_cases and mine(new_cases[t]) for t in now_ids - was):
        return False
    if not all(t in old_cases and t not in new_cases and mine(old_cases[t]) for t in was - now_ids):
        return False
    for tid, level, _ in now.tests:
        case = new_cases.get(tid)
        if case is None or case.data.get("level") != level or (now.tests_file and case.file != now.tests_file):
            return False
    return _tests_rest(before) == _tests_rest(now)


def _status_text(fields: dict[str, str]) -> str:
    return fields.get("Status", "Status:").removeprefix("Status:").strip() or "-"


def _diff_blocks(d: _Diff) -> None:
    """New and removed blocks; for the rest, title, prose and other fields, and each AC."""
    for i, b in d.new_blocks.items():
        if i in d.fresh:
            d.add(_NEW, i, b.file, b.line, "added")
            for a in b.acs:
                d.add(_NEW, a.id, b.file, a.line, "added")
    for i in sorted(d.gone):
        d.add(_GONE, i, d.old_blocks[i].file, d.old_blocks[i].line, "removed")
        for a in d.old_blocks[i].acs:
            if not a.removed:
                d.add(_GONE, a.id, d.old_blocks[i].file, a.line, "removed")
    old_acs = {a.id: a for b in d.old.blocks for a in b.acs}
    for b in d.new.blocks:
        before = d.old_blocks.get(b.id)
        if before is None or b.id in d.gone or _removed(b):
            continue
        if b.title != before.title:
            d.add(_PROSE, b.id, b.file, b.line, "changed")
        was, now = _fields(before), _fields(b)
        if was.get("Status") != now.get("Status"):
            at = next((n for n, t in b.lines if t.startswith("Status:")), b.line)
            d.add(_STATUS, b.id, b.file, at, "changed", f"{_status_text(was)} → {_status_text(now)}")
        for name in sorted(set(was) | set(now)):
            if name in _IGNORED_FIELDS or was.get(name) == now.get(name):
                continue
            if name == "Tests" and _tests_line_follows_cases(d, before, b):
                continue
            d.add(_PROSE if name in _PROSE_FIELDS else _OTHER_FILE, b.id, b.file, b.line, "changed")
        for a in b.acs:
            st = d.ac_state.get(a.id)
            if st == "new":
                d.add(_NEW, a.id, b.file, a.line, "added")
            elif st == "changed":
                d.add(_AC_TEXT, a.id, b.file, a.line, "changed")
            elif st == "removed":
                d.add(_GONE, a.id, b.file, a.line, "removed")
            elif st == "unchanged" and not a.removed and a.text != old_acs[a.id].text:
                d.add(_PROSE, a.id, b.file, a.line, "changed")
        kept = {x.id for x in b.acs}
        for a in before.acs:
            if not a.removed and a.id not in kept:
                d.add(_GONE, a.id, before.file, a.line, "removed")


def _owner_ac(tc: model.TestCase) -> str:
    ac = tc.data.get("ac")
    return ac if isinstance(ac, str) and ac.startswith("AC-") else f"AC-{tc.id[2:].split('.')[0]}.0"


def _case_json(tc: model.TestCase) -> str:
    return json.dumps(tc.data, sort_keys=True, default=str)


def _diff_cases(d: _Diff) -> None:
    """New, changed and removed test cases, each judged by the state of the AC it tests."""
    old_cases = {t.id: t for t in d.old.test_cases}
    new_ids = {t.id for t in d.new.test_cases}
    open_touches = {t for e in d.new.errors_ledger.values() if e.open for t, _ in e.touches}
    for tc in d.new.test_cases:
        ac = _owner_ac(tc)
        if d.covered(ac):
            block = d.block_of_ac.get(_block_id_of_ac(ac))
            if block in d.fresh and tc.id not in old_cases:
                d.add(_NEW_TEST, tc.id, tc.file, tc.line, "added")
            elif block in d.gone:
                d.add(_GONE, tc.id, tc.file, tc.line, "removed")
            continue
        st = d.ac_state.get(ac, "unchanged")
        before = old_cases.get(tc.id)
        if before is None:
            if st == "new":
                d.add(_NEW_TEST, tc.id, tc.file, tc.line, "added")
                continue
            entry = d.new.errors_ledger.get(str(tc.data.get("known-failing")))
            cites = (entry is not None and entry.open) or d.block_of_ac.get(_block_id_of_ac(ac)) in open_touches
            d.add(_REGRESSION if cites and st == "unchanged" else _OTHER_TEST, tc.id, tc.file, tc.line, "added")
        elif _case_json(tc) != _case_json(before):
            d.add(_CHANGED_UNDER_CHANGED if st in ("changed", "removed") else _CHANGED_UNDER_SAME, tc.id, tc.file, tc.line, "changed")
    for tid, tc in old_cases.items():
        if tid in new_ids:
            continue
        if not d.covered(_owner_ac(tc)):
            d.add(_OTHER_FILE, tid, tc.file, tc.line, "removed")
        elif d.block_of_ac.get(_block_id_of_ac(_owner_ac(tc))) in d.gone:
            d.add(_GONE, tid, tc.file, tc.line, "removed")


def _diff_contracts(d: _Diff, was: dict[str, dict[str, str]], was_lines: dict[str, dict[str, int]]) -> None:
    """Removed, changed and new contract items; `was` is the base side, read while its folder still existed."""
    now = contract_items(d.new)
    now_lines = _contract_lines(d.new, now)
    for file in sorted(set(was) | set(now)):
        old_items, new_items = was.get(file, {}), now.get(file, {})
        for name in sorted(set(old_items) | set(new_items)):
            if name not in new_items:
                d.add(_GONE_ITEM, name, file, was_lines[file][name], "removed")
            elif name not in old_items:
                d.add(_OTHER_FILE, name, file, now_lines[file][name], "added")
            elif old_items[name] != new_items[name]:
                d.add(_CHANGED_UNDER_SAME, name, file, now_lines[file][name], "changed")


def _preamble(text: str) -> str:
    return text[: text.find("\n## ")] if "\n## " in text else text


def _diff_prd_md(d: _Diff, old_md: str) -> None:
    """prd.md outside the ignored lines: the glossary is prose; the preamble and any other section are unclassified."""
    new_md = _normalized_prd_md(d.same, _BASE_FM_DROP)
    if new_md == old_md:
        return
    if _preamble(old_md) != _preamble(new_md):
        d.add(_OTHER_FILE, "prd.md", "prd.md", 1, "changed")
    was = {s.number: s for s in sections(old_md) if s.number is not None}
    now = {s.number: s for s in sections(new_md) if s.number is not None}
    for n in sorted(set(was) | set(now)):
        body = [("\n".join(t for _, t in s.body).strip() if s else None) for s in (was.get(n), now.get(n))]
        if body[0] == body[1]:
            continue
        line = next((x.line for x in d.new.sections if x.number == n), 1)
        if n == 3 and n in was and n in now:
            d.add(_PROSE, "glossary", "prd.md", line, "changed")
        else:
            d.add(_OTHER_FILE, f"section {n}", "prd.md", line, "changed")


def _diff_files(d: _Diff, old_files: dict[str, bytes], new_files: dict[str, bytes]) -> None:
    """Every other changed file, and the text a features or nfr file keeps outside its blocks."""
    for rel in sorted(set(old_files) | set(new_files)):
        if re.fullmatch(r"features/[^/]+\.md", rel) or rel == "nfr.md":
            if _outside_blocks(d.old, rel) != _outside_blocks(d.same, rel):
                d.add(_OTHER_FILE, rel, rel, 1, "changed")
        elif _is_classified(rel):
            continue
        elif old_files.get(rel) != new_files.get(rel):
            d.add(_OTHER_FILE, rel, rel, 1, "changed")


def _is_classified(rel: str) -> bool:
    """Files the item-level diffs already cover: prd.md, test cases and the contracts (fixtures excepted)."""
    return rel == "prd.md" or rel.startswith("test-cases/") or (rel.startswith("contracts/") and not rel.startswith("contracts/fixtures/"))


def bump(repo_root: Path, prd_root: Path, base: str) -> Bump:
    """Compare the PRD folder at `base` with the working tree and propose a version level, item by item."""
    repo_root, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    try:
        rel = prd_root.relative_to(repo_root).as_posix()
    except ValueError:
        raise UsageError(f"bump: {prd_root} is not inside {repo_root}") from None
    new = model.load(prd_root)
    with tempfile.TemporaryDirectory(prefix="prd-bump-") as tmp:
        old = _load_base(repo_root, rel, base, Path(tmp))
        old_files = _files(old.root)
        old_contracts = contract_items(old)
        old_lines = _contract_lines(old, old_contracts)
        old_md = _normalized_prd_md(old, _BASE_FM_DROP)
    d = _Diff(old, new)
    for _, now in d.moves:
        d.add(_PACK_VERSION, now.name, now.file, now.line, "changed")
    _diff_blocks(d)
    _diff_cases(d)
    _diff_contracts(d, old_contracts, old_lines)
    _diff_prd_md(d, old_md)
    _diff_files(d, old_files, _files(new.root))
    return Bump(_combine(d.items), d.items)


def _combine(items: list[BumpItem]) -> str:
    if any(i.level == JUDGMENT for i in items):
        return JUDGMENT
    return max((i.level for i in items), key=LEVELS.index, default="patch")


# ---------------------------------------------------------------- record

RECORD_LEVELS = (*LEVELS, "needs-judgment")
_REQ_ID = re.compile(r"(?:(UJ|FR|NFR)-(\d+)|AC-(\d+)\.(\d+)|T-(\d+)\.(\d+))")
_ID_RANK = {"UJ": 0, "FR": 1, "NFR": 2, "AC": 3, "T": 4}
_BLOCK_ID = re.compile(r"(?:UJ|FR|NFR)-\d+")
_VERSION_LINE = re.compile(r"^version:\s*(\d+)\.(\d+)\.(\d+)\s*$", re.M)


@dataclass
class Recorded:
    version: str
    row: str
    change: str | None = None  # the change number a format-2 record wrote (FR-514); None on format 1

    def lines(self) -> str:
        """What `record` prints: the version, or on a format-2 PRD the change number, then the row (AC-260.1, AC-514.1)."""
        return f"{self.change or self.version}\n{self.row}\n"

    def payload(self) -> dict:
        """The --json fields: version and row, and on a format-2 PRD the change number between them (AC-514.1)."""
        if self.change is None:
            return {"version": self.version, "row": self.row}
        return {"version": self.version, "change": self.change, "row": self.row}


def _id_order(id_: str) -> tuple:
    m = _REQ_ID.fullmatch(id_)
    kind = id_.split("-")[0]
    return (_ID_RANK[kind], *(int(g) for g in m.groups()[1:] if g and g.isdigit()))


_CITED_BLOCK = re.compile(r"\b(UJ-\d{2}|(?:FR|NFR)-\d{3})\b|\bAC-(\d{3})\.\d+\b")


def _contract_ids(prd: model.Prd, file: str, name: str, items: dict[str, dict[str, str]] | None = None, also: model.Prd | None = None) -> list[str]:
    """The UJ, FR and NFR IDs a contract item cites, each once, kept to blocks of `prd` or of `also` (the other PRD): an OpenAPI operation's
    `x-prd-ids`, else every ID token in the item's text; an AC counts as the FR or NFR it belongs to."""
    if file == "contracts/openapi.yaml":
        found = snapshot._op(snapshot.contracts_of(prd), name)
        listed = found[4].get("x-prd-ids") if found else None
        text = " ".join(str(x) for x in listed) if isinstance(listed, list) else ""
    else:
        text = (items if items is not None else contract_items(prd)).get(file, {}).get(name, "")
    blocks = [*prd.blocks, *(also.blocks if also else [])]
    have = {b.id for b in blocks}
    by_number = {int(b.id.split("-")[1]): b.id for b in blocks if b.kind in ("FR", "NFR")}
    out: set[str] = set()
    for m in _CITED_BLOCK.finditer(text):
        id_ = m.group(1) or by_number.get(int(m.group(2)))
        if id_ in have:
            out.add(id_)
    return sorted(out, key=_id_order)


def _record_ids(items: list[BumpItem], *prds: model.Prd, extra: frozenset[str] = frozenset()) -> list[str]:
    """Every requirement ID the items name, and the FR or NFR each AC and T-id belongs to, once each, in the PRD's
    natural order (UJ, FR, NFR, AC, T); a parent is looked up by number in `prds` (the working tree, then the base)."""
    ids = {i.id for i in items if _REQ_ID.fullmatch(i.id)} | set(extra)
    blocks = {int(b.id.split("-")[1]): b.id for p in reversed(prds) for b in p.blocks if b.kind in ("FR", "NFR")}
    for id_ in list(ids):
        m = re.fullmatch(r"(?:AC|T)-(\d+)\.\d+", id_)
        if m and int(m.group(1)) in blocks:
            ids.add(blocks[int(m.group(1))])
    return sorted(ids, key=_id_order)


def _decided(result: Bump, given: str) -> None:
    """Refuse a `given` level the diff does not allow; judgment items are taken as decided by the caller."""
    if result.level == JUDGMENT:
        need = max((i.level for i in result.items if i.level != JUDGMENT), key=LEVELS.index, default="patch")
    else:
        need = result.level
    if LEVELS.index(given) < LEVELS.index(need):
        raise ChangeError(f"the diff needs {need}, not {given}")


def _bumped(base_md: str, level: str) -> str:
    m = _VERSION_LINE.search(base_md[: base_md.find("\n---", 4)] if base_md.startswith("---") else base_md)
    if not m:
        raise UsageError("record: the base prd.md has no frontmatter version")
    major, minor, patch = (int(g) for g in m.groups())
    return {"major": f"{major + 1}.0.0", "minor": f"{major}.{minor + 1}.0", "patch": f"{major}.{minor}.{patch + 1}"}[level]


def _table_of(text: str, number: int):
    s = next((s for s in sections(text) if s.number == number), None)
    return next(iter(tables(s.body)), None) if s else None


def _cells_line(cells: list[str]) -> str:
    return "| " + " | ".join(cells) + " |"


def _index_rows(base_md: str, prd: model.Prd, items: list[BumpItem]) -> list[str]:
    """The §11 rows: the base's rows, with each block the diff names added, retitled or set to removed, and every row's
    status taken from its block's `Status:` line in the working tree."""
    t = _table_of(base_md, 11)
    rows = [list(r.cells) + [""] * (5 - len(r.cells)) for r in (t.rows if t else [])]
    by_id = {r[0].strip("`"): r for r in rows}
    blocks = {b.id: b for b in prd.blocks}
    for id_ in sorted({i.id for i in items if _BLOCK_ID.fullmatch(i.id)}, key=_id_order):
        removed = next(i for i in items if i.id == id_).change == "removed"
        b = blocks.get(id_)
        if id_ in by_id and removed:
            by_id[id_][2] = "removed"
        elif id_ in by_id and b:
            by_id[id_][1], by_id[id_][3] = b.title, b.file
        elif b and not removed:
            rows.append([id_, b.title, b.status or "approved", b.file, b.since or ""])
            by_id[id_] = rows[-1]
    changed = {i.id for i in items}
    for row in rows:
        b = blocks.get(row[0].strip("`"))
        if b is not None and b.status:
            moved = row[0].strip("`") in changed or b.status == "live" or row[2] != b.status
            row[2] = b.status
            if moved:  # a row whose block is unchanged keeps its Since
                row[4] = b.since or ""
    return [_cells_line(r) for r in rows]


def _replace_rows(lines: list[str], table, new_rows: list[str]) -> None:
    """Replace a table's body rows in `lines` (0-based list of file lines) with `new_rows`; an empty table gets them after its separator."""
    if table.rows:
        lines[table.rows[0].line - 1 : table.rows[-1].line] = new_rows
    else:
        lines[table.line + 1 : table.line + 1] = new_rows


def _set_frontmatter(lines: list[str], values: tuple[tuple[str, str], ...]) -> None:
    """Set each `key: value` line of the frontmatter in `lines`; refuse a key it has no line for."""
    end = lines.index("---", 1) if lines and lines[0].strip() == "---" and "---" in lines[1:] else 0
    for key, value in values:
        at = next((n for n in range(1, end) if lines[n].startswith(f"{key}:")), None)
        if at is None:
            raise ChangeError(f"prd.md frontmatter has no {key}:")
        lines[at] = f"{key}: {value}"


def _write_prd_md(path: Path, version: str | None, today: str, row: str, index_rows: list[str], replace: bool | None = None) -> None:
    """Write the row, the §11 rows, `version` (None leaves the line as it is) and `updated`; the file's line ending
    (LF or CRLF) is kept. `replace` says whether the row takes the last row's place; None decides it as AC-260.4 and
    AC-260.10 do, from a last Change cell ending `; pending`."""
    raw = path.read_bytes().decode("utf-8")
    eol = "\r\n" if "\r\n" in raw else "\n"
    text = raw.replace("\r\n", "\n")
    lines = text.split("\n")
    log = _table_of(text, 14)
    if log is None:
        raise ChangeError("§14 has no changelog table")
    last = log.rows[-1] if log.rows else None
    if replace is None:
        replace = last is not None and len(last.cells) > 2 and last.cells[2].endswith("; pending")
    if last is not None and replace:
        lines[last.line - 1] = row
    elif last is not None:
        lines.insert(last.line, row)
    else:
        lines.insert(log.line + 1, row)
    idx = _table_of(text, 11)
    if idx is not None:
        _replace_rows(lines, idx, index_rows)
    _set_frontmatter(lines, (("version", version), ("updated", today)) if version is not None else (("updated", today),))
    path.write_bytes(eol.join(lines).encode("utf-8"))


def _pending_change(prd_root: Path) -> str | None:
    """On a format-2 PRD, before any claim: refuse what AC-260.8 and AC-514.5 refuse, and return the change number
    of a last §14 row that is pending and holds one in its Change no. cell, which `record` keeps (AC-514.2)."""
    text = (prd_root / "prd.md").read_bytes().decode("utf-8").replace("\r\n", "\n")
    log = _table_of(text, 14)
    if log is None:
        raise ChangeError("§14 has no changelog table")
    cols = log_columns(log.header, True)
    if cols[CHANGE_NO] is None:
        raise ChangeError("§14 of a format-2 PRD has no Change no. column")
    _set_frontmatter(text.split("\n"), (("updated", ""),))  # a frontmatter with no updated: is refused before the claim
    last = log.rows[-1] if log.rows else None
    if last is None or not cell_at(last.cells, cols["Change"]).endswith("; pending"):
        return None
    return change_number(cell_at(last.cells, cols[CHANGE_NO]))


_RENUMBERED = re.compile(r"((?:FR|NFR)-\d{3,})=((?:FR|NFR)-\d{3,})")


def renumbered_pair(value: str) -> tuple[str, str]:
    """One `--renumbered <old>=<new>` value as its pair; UsageError unless it is two different FR or NFR IDs (AC-561.3)."""
    m = _RENUMBERED.fullmatch(value)
    if m is None or m.group(1) == m.group(2):
        raise UsageError(f"record: --renumbered {value} is not <old>=<new> with two different FR or NFR IDs")
    return m.group(1), m.group(2)


def _log_ready(prd_root: Path) -> None:
    """On a format-1 PRD, refuse what AC-260.8 refuses before the renumbered pairs are checked (FR-561's flow)."""
    text = (prd_root / "prd.md").read_bytes().decode("utf-8").replace("\r\n", "\n")
    if _table_of(text, 14) is None:
        raise ChangeError("§14 has no changelog table")
    _set_frontmatter(text.split("\n"), (("version", ""), ("updated", "")))


def _renumbered_note(old: model.Prd, items: list[BumpItem], pairs: list[tuple[str, str]]) -> str:
    """Check each pair in the order given (AC-561.2), then the IDs cell's tail: one `, renumbered <old> -> <new>` per
    distinct pair, ordered by the number of `<new>` (AC-561.1)."""
    at_base = {b.id for b in old.blocks if b.kind in ("FR", "NFR")}
    added = {i.id for i in items if i.change == "added" and _BLOCK_ID.fullmatch(i.id)}
    for was, now in pairs:
        if was not in at_base:
            raise ChangeError(f"renumbered {was}: no block at the base")
        if now not in added:
            raise ChangeError(f"renumbered {now}: not a block this change adds")
    distinct = sorted(dict.fromkeys(pairs), key=lambda p: int(p[1].split("-")[1]))
    return "".join(f", renumbered {was} -> {now}" for was, now in distinct)


def record(repo_root: Path, prd_root: Path, base: str, level: str, text: str, today: str,
           renumbered: list[tuple[str, str]] | None = None) -> Recorded:
    """Write the version bumped from `base`'s, `updated`, the §14 row (`<text>; pending`) and the §11 rows; run again, it gives the same file.
    On a format-2 PRD the row carries the level and a change number instead, and the version stays (FR-514). Each
    `renumbered` pair is checked and noted at the end of the row's IDs cell (FR-561)."""
    repo_root, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    if level == "needs-judgment":
        raise ChangeError("a needs-judgment bump must be decided first")
    if "\n" in text or "|" in text or not text.strip():
        raise ChangeError("the change text must be one non-empty line without |")
    result = bump(repo_root, prd_root, base)
    _decided(result, level)
    rel = prd_root.relative_to(repo_root).as_posix()
    with tempfile.TemporaryDirectory(prefix="prd-record-") as tmp:
        old = _load_base(repo_root, rel, base, Path(tmp))
        base_md = old.docs["prd.md"]
        now = model.load(prd_root)
        cited_now, cited_old = contract_items(now), contract_items(old)
        cited: set[str] = set()
        for i in result.items:
            if i.file.startswith("contracts/") and not _REQ_ID.fullmatch(i.id):
                cited.update(_contract_ids(old, i.file, i.id, cited_old, now) if i.change == "removed" else _contract_ids(now, i.file, i.id, cited_now, old))
    ids = ", ".join(_record_ids(result.items, now, old, extra=frozenset(cited))) or "-"
    fmt2 = format_2(now)
    kept = _pending_change(prd_root) if fmt2 else None  # AC-260.8 and AC-514.5 refuse before any claim
    if renumbered:
        if not fmt2:
            _log_ready(prd_root)
        ids += _renumbered_note(old, result.items, renumbered)  # AC-561.2 refuses before any claim, AC-561.1
    if fmt2:
        number = kept or claim_change(repo_root, now, today)  # AC-514.2, AC-514.3
        row = f"| ({level}) | {number} | {today} | {text.strip()}; pending | {ids} |"
        _write_prd_md(prd_root / "prd.md", None, today, row, _index_rows(base_md, now, result.items), replace=kept is not None)
        return Recorded(f"({level})", row, number)
    version = _bumped(base_md, level)
    row = f"| {version} | {today} | {text.strip()}; pending | {ids} |"
    _write_prd_md(prd_root / "prd.md", version, today, row, _index_rows(base_md, now, result.items))
    return Recorded(version, row)


# ---------------------------------------------------------------- pack

_SEMVER = re.compile(r"\d+\.\d+\.\d+")


def pack_moves(repo_root: Path, prd_root: Path, base: str) -> list[str]:
    """The names of the packs whose version the working tree moved from `base`, each once."""
    repo_root, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    with tempfile.TemporaryDirectory(prefix="prd-pack-") as tmp:
        old = _load_base(repo_root, prd_root.relative_to(repo_root).as_posix(), base, Path(tmp))
        moves = _pack_moves(old, model.load(prd_root))
    return list(dict.fromkeys(now.name for _, now in moves))


def pack_lift(repo_root: Path, prd_root: Path, base: str) -> str | None:
    """The pack a lift (AC-060.9) names: the working section 1 `Pack:` line's, when `base`'s PRD names no pack, neither
    in section 1 nor on a features file's `Target:` line; None otherwise."""
    repo_root, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    now = model.load(prd_root)
    if now.pack_ref is None:
        return None
    with tempfile.TemporaryDirectory(prefix="prd-pack-") as tmp:
        old = _load_base(repo_root, prd_root.relative_to(repo_root).as_posix(), base, Path(tmp))
        return None if _pack_lines(old) else now.pack_ref.name


def pack(repo_root: Path, prd_root: Path, name: str, version: str, today: str) -> Recorded:
    """Move every `Pack:` and `Target: pack` line naming `name` to `version`, then record it as a patch (`record`'s
    version, `updated` and §14 row `pack <name> <old> → <new>; pending`, IDs `-`); the tree is left uncommitted."""
    from . import packs  # local: packs imports hooks, which imports change_approve

    repo_root, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    if not _SEMVER.fullmatch(version):
        raise UsageError(f"pack: {version} is not a version X.Y.Z")
    refs = [r for r in _pack_lines(model.load(prd_root)) if r.name == name]
    if not refs:
        raise ChangeError(f"no Pack: or Target: pack line names {name}")
    if len({(r.version, r.source) for r in refs}) > 1:
        raise ChangeError(f"the lines naming {name} disagree on its version or source")
    old = refs[0].version
    if old == version:
        raise ChangeError(f"every line naming {name} already names {version}")
    rel = prd_root.relative_to(repo_root).as_posix()
    dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=all", "--", rel], cwd=repo_root, capture_output=True, text=True)
    if dirty.returncode != 0 or dirty.stdout.strip():
        raise ChangeError(f"{rel} has uncommitted changes; commit or set them aside first")
    try:
        packs.resolve(model.PackRef(name, version, refs[0].source, "", 0), repo_root, vendored=False)
    except packs._FAILURES as e:
        raise ChangeError(str(e)) from None
    was = {f: (prd_root / f).read_bytes() for f in {r.file for r in refs} | {"prd.md"}}
    try:
        for r in refs:
            path = prd_root / r.file
            raw = path.read_bytes().decode("utf-8")
            eol = "\r\n" if "\r\n" in raw else "\n"
            lines = raw.replace("\r\n", "\n").split("\n")
            lines[r.line - 1] = lines[r.line - 1].replace(_pack_token(r), _pack_token(r, version), 1)
            path.write_bytes(eol.join(lines).encode("utf-8"))
        return record(repo_root, prd_root, "HEAD", "patch", f"pack {name} {old} → {version}", today)
    except BaseException:  # a refused record leaves every file as it was
        for f, data in was.items():
            (prd_root / f).write_bytes(data)
        raise


# ---------------------------------------------------------------- pack --lift

def _with_cell(line: str, index: int, text: str) -> str:
    """`line` with the text between cell `index`'s two `|` (0-based, the pipes markdown.split_cells splits on: not
    escaped, not inside backticks) replaced by `text`; a last cell with no closing `|` runs to the line's end."""
    pipes, in_code, i = [], False, 0
    while i < len(line):
        c = line[i]
        if c == "\\" and i + 1 < len(line) and line[i + 1] == "|":
            i += 2
            continue
        if c == "`":
            in_code = not in_code
        elif c == "|" and not in_code:
            pipes.append(i)
        i += 1
    start = pipes[index] + 1
    end = pipes[index + 1] if index + 1 < len(pipes) else len(line.rstrip())
    return line[:start] + text + line[end:]


def _pack_globs(files) -> str:
    """A pack type's `files`, a glob or a list of globs, as one cell's text: the globs joined by `, `."""
    return ", ".join([files] if isinstance(files, str) else files)


def _listed_packs(name: str, version: str, source: str | None) -> list:
    """The packs `prd lint --list-packs` lists, run from these scripts, that have `name` and `version` (and `source`,
    when given), in its order; its notes on stderr are not this command's output."""
    import contextlib

    from . import packs  # local: packs imports hooks, which imports change_approve

    with contextlib.redirect_stderr(io.StringIO()):
        listed = packs.discover()
    return [p for p in listed if p.name == name and p.version == version and (source is None or p.source == source)]


def lift(repo_root: Path, prd_root: Path, name: str, version: str, source: str | None, today: str) -> Recorded:
    """Move a PRD that names no pack onto pack `name` `version`, which declares the PRD's own custom contract types:
    section 1's `- Pack:` line, the Validator cell `pack` in each section 7 custom row of a type the pack declares,
    recorded as a patch (§14 row `pack <name> <X.Y.Z> lifted; pending`); nothing is staged or committed (FR-060)."""
    from .packcompare import cell, custom_rows

    repo_root, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    if not _SEMVER.fullmatch(version):
        raise UsageError(f"pack: {version} is not a version X.Y.Z")
    prd = model.load(prd_root)
    named = _pack_lines(prd)
    if named:
        raise ChangeError(f"the PRD already names pack {named[0].name} at {named[0].file}:{named[0].line}; "
                          "a lift moves a PRD that names none")
    rel = prd_root.relative_to(repo_root).as_posix()
    dirty = subprocess.run(["git", "status", "--porcelain", "--untracked-files=all", "--", rel], cwd=repo_root, capture_output=True, text=True)
    if dirty.returncode != 0 or dirty.stdout.strip():
        raise ChangeError(f"{rel} has uncommitted changes; commit or set them aside first")
    hits = _listed_packs(name, version, source)
    if not hits:
        at = f" ({source})" if source is not None else ""
        raise ChangeError(f"no pack {name} {version}{at} is on this machine; prd lint --list-packs lists the packs it finds")
    if len(hits) > 1:
        raise ChangeError(f"pack {name} {version} comes from more than one source: {', '.join(p.source for p in hits)}; "
                          "name one with --source <source>")
    chosen = hits[0]
    if not chosen.contract_types:
        raise ChangeError(f"pack {name} {version} declares no contract type; "
                          "a lift moves a PRD onto a pack that declares its custom types")
    rows = custom_rows(prd)
    for ct in chosen.contract_types:
        mine = [r for r in rows if cell(r.cells[0]) == ct["type"]]
        if not mine:
            raise ChangeError(f"contract type {ct['type']} of pack {name} is not a custom row of section 7")
        have, want = cell(mine[0].cells[1]), _pack_globs(ct["files"])
        if have != want:
            raise ChangeError(f"contract type {ct['type']}: section 7 has {have}, pack {name} has {want}")
    s1 = _section(prd, 1)
    if s1 is None:
        raise ValueError("prd.md has no section 1")
    after = max((n for n, t in s1.body if t.startswith("- ")), default=s1.line)  # 1-based: the new line follows it
    declared = {ct["type"] for ct in chosen.contract_types}
    path = prd_root / "prd.md"
    was = path.read_bytes()
    raw = was.decode("utf-8")
    eol = "\r\n" if "\r\n" in raw else "\n"
    lines = raw.replace("\r\n", "\n").split("\n")
    for r in rows:
        if cell(r.cells[0]) in declared:
            lines[r.line - 1] = _with_cell(lines[r.line - 1], 2, " pack ")
    lines.insert(after, f"- Pack: {name} {version} ({chosen.source})")  # section 1 comes before section 7
    try:
        path.write_bytes(eol.join(lines).encode("utf-8"))
        return record(repo_root, prd_root, "HEAD", "patch", f"pack {name} {version} lifted", today)
    except BaseException:  # a refused record leaves prd.md as it was
        path.write_bytes(was)
        raise


# ---------------------------------------------------------------- ids claim (the ID ledger of a format-2 PRD)

LEDGER_BRANCH = "prd-ids"
LEDGER_REF = "refs/heads/" + LEDGER_BRANCH
LEDGER_README = "README.md"  # beside the .ids files, the ledger README template's text (AC-562.1)
LEDGER_README_TEMPLATE = "templates/ledger-readme.md"
CLAIM_TRIES = 5
_CLAIM_KIND = re.compile(r"^(?:(UJ|FR|NFR)|(AC|T)-(\d+)|(S|P|A|CS|E))$")
_LEDGER_ID = re.compile(r"(UJ|FR|NFR|E|S|P|A|CS|CH)-(\d+)|(AC|T)-(\d+)\.(\d+)")
_WIDTH = {"UJ": 2, "FR": 3, "NFR": 3, "E": 3, "CS": 3, "CH": 3, "S": 2, "P": 2, "A": 2}
_SEQUENCE = {"FR": "FR", "NFR": "FR"}  # FR and NFR share one sequence; every other letter kind is its own
_SEED_ORDER = ("UJ", "FR", "AC", "T", "E", "S", "P", "A", "CS", "CH")  # CH, the change numbers, follows CS (AC-514.3)
_ASSUMPTION_ID = re.compile(r"\[ASSUMPTION A-(\d+):")
_RACE = ("non-fast-forward", "fetch first")
NEUTRAL_NAME = "prd-toolkit"
NEUTRAL_EMAIL = "prd-toolkit@invalid"
IDENTITY_SETTING = "PRD_IDS_IDENTITY"
_KNOWN_COMMITTER = f"; if the host requires a known committer, set {IDENTITY_SETTING}=repository"


def prd_format(prd: model.Prd) -> str:
    """The frontmatter's `format` value, or 1 where it has none (AC-509.7)."""
    return prd.frontmatter.get("format") or "1"


def format_2(prd: model.Prd) -> bool:
    """Is the PRD folder a format-2 PRD (`format: 2` in prd.md's frontmatter)?"""
    return prd.frontmatter.get("format") == "2"


def check_next_format(prd: model.Prd) -> None:
    """Refuse `ids next` on a PRD whose format is neither 1 nor 2 (AC-509.7)."""
    n = prd_format(prd)
    if n not in ("1", "2"):
        raise ChangeError(f"ids next reads formats 1 and 2; {Path(prd.root).resolve().name} is format {n}")


def _put(numbers: dict, key, n: int, kind: str) -> None:
    if key not in numbers or n > numbers[key][0]:
        numbers[key] = (n, kind)


def tree_numbers(prd: model.Prd) -> dict:
    """Sequence -> (highest number, the kind that holds it), as AC-509.3 finds them in a PRD folder. The sequences
    are UJ, FR (FR and NFR), ("AC", <block number>), ("T", <block number>), E, S, P, A and CS."""
    from . import practices
    from .rules.structure import all_lines

    out: dict = {}
    log = _changelog_ids(prd)
    for n in _uj_numbers(prd, log):
        _put(out, "UJ", n, "UJ")
    for n, kind in _fr_numbers(prd, log):
        _put(out, "FR", n, kind)
    for b in prd.blocks:
        if b.kind in ("FR", "NFR"):
            for a in b.acs:
                _put(out, ("AC", int(b.id.split("-")[1])), int(a.id.split(".")[1]), "AC")
    for i in _t_ids(prd, prd.blocks, log):
        if f := re.fullmatch(r"T-(\d+)\.(\d+)", i):
            _put(out, ("T", int(f.group(1))), int(f.group(2)), "T")
    rec = practices.load(prd)
    for letter in ("S", "P"):
        for n in _sp_numbers(rec, letter, log):
            _put(out, letter, n, letter)
    for eid in prd.errors_ledger:
        _put(out, "E", int(eid[2:]), "E")
    for r in prd.assumptions:
        if r.cells and (f := re.fullmatch(r"A-(\d+)", r.cells[0].strip("`"))):
            _put(out, "A", int(f.group(1)), "A")
    for _rel, _n, text in all_lines(prd):
        for f in _ASSUMPTION_ID.finditer(text):
            _put(out, "A", int(f.group(1)), "A")
    for cid in prd.change_sets:
        _put(out, "CS", int(cid[3:]), "CS")
    for n in _change_numbers(prd):
        _put(out, "CH", n, "CH")
    return out


def _change_numbers(prd: model.Prd) -> list[int]:
    """The numbers of the change numbers in §14's Change no. cells of a format-2 PRD (AC-514.3); none on format 1."""
    s = _section(prd, 14)
    if s is None or not format_2(prd):
        return []
    out = []
    for t in tables(s.body):
        col = log_columns(t.header, True)[CHANGE_NO]
        out += [int(m.group(1)) for r in t.rows for m in _CH_ID.finditer(cell_at(r.cells, col))]
    return out


def _ledger_numbers(text: str) -> dict:
    """Sequence -> (highest number, kind) of the IDs the ID ledger file's lines name (each line's first word)."""
    out: dict = {}
    for line in text.split("\n"):
        word = line.split(" ", 1)[0]
        m = _LEDGER_ID.fullmatch(word)
        if not m:
            continue
        if m.group(1):
            _put(out, _SEQUENCE.get(m.group(1), m.group(1)), int(m.group(2)), m.group(1))
        else:
            _put(out, (m.group(3), int(m.group(4))), int(m.group(5)), m.group(3))
    return out


def _format_id(key, n: int, kind: str) -> str:
    if isinstance(key, tuple):
        return f"{key[0]}-{key[1]:03d}.{n}"
    return f"{kind}-{n:0{_WIDTH[kind]}d}"


def _claim_keys(prd: model.Prd, kinds: list[str]) -> list[tuple]:
    """(sequence, kind) of each given kind, every one checked before any is claimed (AC-509.6)."""
    numbers = {int(b.id.split("-")[1]) for b in prd.blocks if b.kind in ("FR", "NFR")}
    out = []
    for kind in kinds:
        m = _CLAIM_KIND.match(kind)
        if not m:
            raise ChangeError(f"unknown kind {kind}; use FR, NFR, UJ, S, P, A, CS, E, AC-<nnn> or T-<nnn>")
        if m.group(2):
            if int(m.group(3)) not in numbers:
                raise ChangeError(f"no block FR-{m.group(3)} or NFR-{m.group(3)}")
            out.append(((m.group(2), int(m.group(3))), m.group(2)))
        else:
            letter = m.group(1) or m.group(4)
            out.append((_SEQUENCE.get(letter, letter), letter))
    return out


def _numbered(keys: list[tuple], ledger: dict, tree: dict) -> list[str]:
    """Each claimed ID, one above the higher of the ID ledger's and the working tree's highest (AC-509.2)."""
    high = {k: max(ledger.get(k, (0,))[0], tree.get(k, (0,))[0]) for k in {*ledger, *tree}}
    out = []
    for key, kind in keys:
        high[key] = high.get(key, 0) + 1
        out.append(_format_id(key, high[key], kind))
    return out


def _seed_lines(numbers: dict, today: str) -> list[str]:
    """One `<ID> <date> seed` line per sequence that holds a number, in AC-512.2's order."""
    def rank(key):
        return (_SEED_ORDER.index(key[0]), key[1]) if isinstance(key, tuple) else (_SEED_ORDER.index(key), 0)

    return [f"{_format_id(k, *numbers[k])} {today} seed" for k in sorted(numbers, key=rank)]


def _merge(into: dict, numbers: dict) -> None:
    for k, (n, kind) in numbers.items():
        _put(into, k, n, kind)


def _git(cwd: Path, *args: str, input: str | None = None, env: dict | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8", input=input, env=env)


def _plumb(cwd: Path, *args: str, input: str | None = None, env: dict | None = None) -> str:
    """A git plumbing call that must succeed; its stdout, stripped."""
    r = _git(cwd, *args, input=input, env=env)
    if r.returncode != 0:
        raise RuntimeError(f"git {args[0]} failed: {r.stderr.strip()}")
    return r.stdout.strip()


def _unreachable(remote: str, stderr: str) -> ChangeError:
    last = next((ln.strip() for ln in reversed(stderr.splitlines()) if ln.strip()), "")
    return ChangeError(f"cannot reach the remote {remote}: {last}; retry when it is reachable")


def _claim_remote(repo: Path) -> str | None:
    """The remote a claim goes to (AC-510.1), or None when the repository has no remote (AC-510.3)."""
    remotes = _git(repo, "remote").stdout.split()
    if not remotes:
        return None
    named = _git(repo, "config", "branch.main.remote").stdout.strip()
    if named:
        return named
    if "origin" in remotes:
        return "origin"
    raise ChangeError("no remote to claim on: set branch.main.remote or add the remote origin")


def _rev(repo: Path, ref: str) -> str | None:
    r = _git(repo, "rev-parse", "-q", "--verify", f"{ref}^{{commit}}")
    return r.stdout.strip() if r.returncode == 0 else None


def _fetch_remote_tip(repo: Path, remote: str) -> str | None:
    """The remote's `prd-ids` tip, fetched; None when the remote has no `prd-ids`."""
    r = _git(repo, "ls-remote", remote, LEDGER_REF)
    if r.returncode != 0:
        raise _unreachable(remote, r.stderr)
    if not any(ln.split("\t")[-1] == LEDGER_REF for ln in r.stdout.splitlines()):
        return None
    # the refspec is given here and --refmap= drops the configured ones, so a single-branch clone fetches it too
    f = _git(repo, "fetch", "--no-tags", "--quiet", "--refmap=", remote, LEDGER_REF)
    if f.returncode != 0:
        raise _unreachable(remote, f.stderr)
    return _plumb(repo, "rev-parse", "FETCH_HEAD")


def _push(repo: Path, remote: str, sha: str, neutral: bool = False) -> bool:
    """Push `sha` to the remote's `prd-ids` without force: True on success, False when it lost a race (AC-510.2).
    `neutral` says the commit carries the neutral identity, so a refusal names the setting (AC-511.3)."""
    r = _git(repo, "push", "--porcelain", remote, f"{sha}:{LEDGER_REF}")
    status = None
    for ln in r.stdout.splitlines():
        parts = ln.split("\t")
        if len(parts) >= 3 and parts[1].split(":")[-1] == LEDGER_REF:
            status = (parts[0], parts[2])
    if status is None:
        if r.returncode != 0:
            raise _unreachable(remote, r.stderr)
        return True
    flag, summary = status
    if flag != "!":
        return True
    m = re.search(r"\((.*)\)\s*$", summary)
    reason = m.group(1) if m else summary.strip()
    if reason in _RACE:
        return False
    raise ChangeError(f"the remote {remote} refused the claim: {reason}" + (_KNOWN_COMMITTER if neutral else ""))


def _joined_tip(repo: Path, remote: str, remote_tip: str | None) -> str | None | bool:
    """The tip to claim on after joining a local `prd-ids` to the remote's (AC-510.4); False when the join push lost
    a race."""
    local = _rev(repo, LEDGER_REF)
    if local is None:
        return remote_tip
    if remote_tip is not None and (local == remote_tip or _git(repo, "merge-base", "--is-ancestor", local, remote_tip).returncode == 0):
        return remote_tip
    if remote_tip is None or _git(repo, "merge-base", "--is-ancestor", remote_tip, local).returncode == 0:
        return local if _push(repo, remote, local) else False
    raise ChangeError(f"the local {LEDGER_BRANCH} {local[:7]} and {remote}/{LEDGER_BRANCH} {remote_tip[:7]} "
                      "are unrelated ledgers; join them by hand")


def _seed_numbers(repo: Path, remote: str | None, rel: str, prd: model.Prd) -> dict:
    """The highest numbers of every branch's PRD folder (the remote's, fetched, else the local ones; `prd-ids` left
    out) and of the working tree (AC-512.3)."""
    out = dict(tree_numbers(prd))
    if remote is not None:
        f = _git(repo, "fetch", "--no-tags", "--quiet", "--refmap=", remote, f"+refs/heads/*:refs/remotes/{remote}/*", f"^{LEDGER_REF}")
        if f.returncode != 0:
            raise _unreachable(remote, f.stderr)
        prefix = f"refs/remotes/{remote}/"
        skip = {prefix + "HEAD", prefix + LEDGER_BRANCH}
    else:
        prefix = "refs/heads/"
        skip = {LEDGER_REF}
    refs = [r for r in _plumb(repo, "for-each-ref", "--format=%(refname)", prefix).splitlines() if r and r not in skip]
    for ref in refs:
        with tempfile.TemporaryDirectory(prefix="prd-seed-") as tmp:
            try:
                branch_prd = _load_base(repo, rel, ref, Path(tmp))
            except UsageError:  # a branch without this PRD folder holds no number of it
                continue
            _merge(out, tree_numbers(branch_prd))
    return out


def _identity(repo: Path) -> tuple[dict, bool]:
    """The environment that makes the claim commit's author and committer `prd-toolkit <prd-toolkit@invalid>`, or the
    repository's git identity where PRD_IDS_IDENTITY is `repository` (AC-509.4); and whether it is the neutral one."""
    env = dict(os.environ)
    if os.environ.get(IDENTITY_SETTING) != "repository":
        env.update(dict.fromkeys(("GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"), NEUTRAL_NAME))
        env.update(dict.fromkeys(("GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"), NEUTRAL_EMAIL))
        return env, True
    for key, names in (("user.name", ("GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME")),
                       ("user.email", ("GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"))):
        value = _git(repo, "config", key).stdout.strip()
        if value:
            env.update(dict.fromkeys(names, value))
    return env, False


def _ledger_readme(repo: Path) -> str | None:
    """The blob of the ledger README template (AC-562.2): `templates/ledger-readme.md` in the folder that holds
    prd_change.py (a vendored copy), else in its parent (the plugin); None where neither holds it."""
    scripts = Path(__file__).resolve().parent.parent
    for path in (scripts / LEDGER_README_TEMPLATE, scripts.parent / LEDGER_README_TEMPLATE):
        if path.is_file():
            return _plumb(repo, "hash-object", "-w", "--no-filters", "--", str(path))
    return None


def _claim_commit(repo: Path, tip: str | None, name: str, text: str, ids: list[str], env: dict,
                  readme: str | None = None) -> str:
    """A commit on `tip` (none: a root commit) whose tree is the tip's with `name` holding `text` and, given the
    template's blob `readme`, `README.md` holding it (AC-562.1)."""
    put = {name: _plumb(repo, "hash-object", "-w", "--stdin", input=text)}
    if readme is not None:
        put[LEDGER_README] = readme
    entries = [e for e in (_plumb(repo, "ls-tree", "-z", tip).split("\0") if tip else []) if e and e.split("\t", 1)[1] not in put]
    entries += [f"100644 blob {blob}\t{path}" for path, blob in put.items()]
    tree = _plumb(repo, "mktree", "-z", input="".join(e + "\0" for e in entries))
    message = f"ids: claim {', '.join(ids)} [skip ci]"
    return _plumb(repo, "commit-tree", tree, *(["-p", tip] if tip else []), "-m", message, env=env)


def claim(repo_root: Path, prd: model.Prd, kinds: list[str], today: str) -> list[str]:
    """Claim one ID per kind on the ID ledger, in order (FR-509 to FR-512); the working tree, the index and HEAD are
    left as they were. A refusal is a ChangeError and claims none of the IDs."""
    prd_root = Path(prd.root).resolve()
    if not format_2(prd):
        raise ChangeError(f"ids claim needs a format-2 PRD; {prd_root.name} is format {prd_format(prd)}")
    return _claim(repo_root, prd, _claim_keys(prd, kinds), today)


def claim_change(repo_root: Path, prd: model.Prd, today: str) -> str:
    """Claim the next change number `CH-nnn` on the ID ledger as `ids claim` claims an ID (AC-514.3)."""
    return _claim(repo_root, prd, [("CH", "CH")], today)[0]


def _claim(repo_root: Path, prd: model.Prd, keys: list[tuple], today: str) -> list[str]:
    """Claim one ID per (sequence, kind) of `keys` on the ID ledger, as `claim` says."""
    prd_root = Path(prd.root).resolve()
    repo = Path(repo_root).resolve()
    rel = prd_root.relative_to(repo).as_posix()
    name = f"{prd_root.name}.ids"
    tree = tree_numbers(prd)
    env, neutral = _identity(repo)
    remote = _claim_remote(repo)
    readme = _ledger_readme(repo)
    for _ in range(CLAIM_TRIES):
        if remote is not None:
            tip = _joined_tip(repo, remote, _fetch_remote_tip(repo, remote))
            if tip is False:
                continue
        else:
            tip = _rev(repo, LEDGER_REF)
        shown = _git(repo, "cat-file", "blob", f"{tip}:{name}") if tip else None
        if shown is not None and shown.returncode == 0:
            text = shown.stdout
            if text and not text.endswith("\n"):
                text += "\n"
        else:
            text = "".join(ln + "\n" for ln in _seed_lines(_seed_numbers(repo, remote, rel, prd), today))
        ids = _numbered(keys, _ledger_numbers(text), tree)
        text += "".join(f"{i} {today} claim\n" for i in ids)
        commit = _claim_commit(repo, tip, name, text, ids, env, readme)
        if remote is not None:
            if _push(repo, remote, commit, neutral):
                _plumb(repo, "update-ref", f"refs/remotes/{remote}/{LEDGER_BRANCH}", commit)
                return ids
        elif _git(repo, "update-ref", LEDGER_REF, commit, tip or "").returncode == 0:
            return ids
    raise ChangeError(f"{CLAIM_TRIES} claims in a row lost the race to another claim; retry")


# ---------------------------------------------------------------- land, check and migrate (format 2)

_LEVEL_CELL = re.compile(r"\((patch|minor|major)\)")
_SEMVER_CELL = re.compile(r"(\d+)\.(\d+)\.(\d+)")
_MARK_OURS, _MARK_BASE, _MARK_SPLIT, _MARK_THEIRS = "<" * 7, "|" * 7, "=" * 7, ">" * 7
_SECTION_HEAD = re.compile(r"^##\s+(\d+)\.")
_ANY_HEAD = re.compile(r"^#{1,2}\s")
_TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$")
NO_REFS = "Refs: none (no behaviour change)"


def _version(text: str | None) -> tuple[int, int, int] | None:
    m = _SEMVER_CELL.fullmatch((text or "").strip())
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else None


def _vtext(v: tuple[int, int, int]) -> str:
    return f"{v[0]}.{v[1]}.{v[2]}"


def _raised(v: tuple[int, int, int], level: str) -> tuple[int, int, int]:
    """`v` bumped by `level`: major X+1.0.0, minor X.Y+1.0, patch X.Y.Z+1."""
    return {"major": (v[0] + 1, 0, 0), "minor": (v[0], v[1] + 1, 0), "patch": (v[0], v[1], v[2] + 1)}[level]


def _rise(before: tuple[int, int, int], after: tuple[int, int, int]) -> str:
    """The level by which `after` rises from `before`."""
    if after[0] > before[0]:
        return "major"
    if after[0] == before[0] and after[1] > before[1]:
        return "minor"
    return "patch"


def _pick_remote(repo: Path, refusal: str) -> str | None:
    """The remote AC-510.1 picks, None where the repository has none, and `refusal` where it picks none of them."""
    try:
        return _claim_remote(repo)
    except ChangeError:
        raise ChangeError(refusal) from None


def _last_line(stderr: str) -> str:
    return next((ln.strip() for ln in reversed(stderr.splitlines()) if ln.strip()), "")


def _show(repo: Path, ref: str, path: str) -> str | None:
    """The text of `path` at `ref`, LF line endings, or None when the ref holds no such file."""
    r = subprocess.run(["git", "show", f"{ref}:{path}"], cwd=repo, capture_output=True)
    return r.stdout.decode("utf-8", errors="replace").replace("\r\n", "\n") if r.returncode == 0 else None


@dataclass
class _Log:
    """A prd.md text's §14 table, the index of its cells and its frontmatter."""
    rows: list
    header: list[str]
    cols: dict
    fm: dict
    table: object

    @classmethod
    def of(cls, text: str) -> "_Log":
        from .markdown import frontmatter

        fm = frontmatter(text)[0]
        t = _table_of(text, 14)
        header = t.header if t else []
        return cls(t.rows if t else [], header, log_columns(header, fm.get("format") == "2"), fm, t)

    def has_change_no(self) -> bool:
        return CHANGE_NO in [h.strip() for h in self.header]

    def cells(self, row) -> list[str]:
        """A row's cells, given the Change no. cell `-` second when the table has no such column (AC-515.4)."""
        return list(row.cells) if self.has_change_no() else [*row.cells[:1], "-", *row.cells[1:]]

    def number(self, row) -> str | None:
        return change_number(cell_at(row.cells, self.cols[CHANGE_NO])) if self.has_change_no() else None


def _insert_second_cell(line: str, text: str = "-") -> str:
    """A table row with the cell `text` put second, after its first cell."""
    pipes, in_code, i = [], False, 0
    while i < len(line):
        c = line[i]
        if c == "\\" and i + 1 < len(line) and line[i + 1] == "|":
            i += 2
            continue
        if c == "`":
            in_code = not in_code
        elif c == "|" and not in_code:
            pipes.append(i)
        i += 1
    at = pipes[1] if len(pipes) > 1 else len(line.rstrip())
    return line[:at].rstrip() + f" | {text} " + line[at:]


def _segments(text: str) -> list | None:
    """The file's text as ("line", text) and ("hunk", ours, theirs) parts, ours and theirs the two sides of a conflict
    hunk (a diff3 base part left out); None when a hunk has no end."""
    lines = text.split("\n")
    out: list = []
    i = 0
    while i < len(lines):
        if not lines[i].rstrip("\r").startswith(_MARK_OURS):
            out.append(("line", lines[i]))
            i += 1
            continue
        ours: list[str] = []
        theirs: list[str] = []
        part = ours
        i += 1
        while i < len(lines) and not lines[i].rstrip("\r").startswith(_MARK_THEIRS):
            mark = lines[i].rstrip("\r")
            if mark.startswith(_MARK_BASE):
                part = []
            elif mark == _MARK_SPLIT:
                part = theirs
            else:
                part.append(lines[i])
            i += 1
        if i == len(lines):
            return None
        out.append(("hunk", ours, theirs))
        i += 1
    return out


def _resolved(segments: list) -> str:
    """The text with each hunk taken as its own side (HEAD's); `land` rewrites those parts after (AC-515.4)."""
    return "\n".join(ln for seg in segments for ln in ([seg[1]] if seg[0] == "line" else seg[1]))


def _prd_hunks_ok(segments: list) -> bool:
    """Are the lines of each hunk, on both sides, all frontmatter `version:` or `updated:` lines or §14 body rows (AC-515.3)?"""
    fm = None  # None before the first line, True inside the frontmatter, False after it
    section, table_lines = None, 0
    for seg in segments:
        if seg[0] == "line":
            t = seg[1].rstrip("\r")
            if fm is None:
                fm = t.strip() == "---"
            elif fm:
                fm = t.strip() != "---"
            elif m := _SECTION_HEAD.match(t):
                section, table_lines = int(m.group(1)), 0
            elif _ANY_HEAD.match(t):
                section = None
            elif section == 14 and t.lstrip().startswith("|"):
                table_lines += 1
            continue
        ours, theirs = seg[1], seg[2]
        for t in (x.rstrip("\r") for x in ours + theirs):
            if fm:
                ok = re.match(r"^(?:version|updated):", t) is not None
            else:
                ok = fm is False and section == 14 and table_lines >= 2 and t.lstrip().startswith("|") and not _TABLE_SEP.match(t)
            if not ok:
                return False
        if fm is False and section == 14:
            table_lines += sum(1 for x in ours if x.lstrip().startswith("|"))
    return True


def _block_hunks_ok(segments: list) -> bool:
    """Does each hunk lie inside the block prd_block.py manages, neither side holding one of its markers (AC-515.3)?"""
    from_block = _prd_block()
    inside = False
    marks = (from_block.START, from_block.END)
    for seg in segments:
        if seg[0] == "line":
            t = seg[1].strip()
            if t == from_block.START:
                inside = True
            elif t == from_block.END:
                inside = False
            continue
        if not inside or any(x.strip() in marks for x in seg[1] + seg[2]):
            return False
    return True


def _prd_block():
    import sys

    scripts = str(Path(__file__).resolve().parent.parent)
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    import prd_block

    return prd_block


@dataclass
class Landed:
    landed: list[tuple[str, str]]  # (change number, version) per own row, in order
    commit: str | None


def _fetch_main(repo: Path, remote: str | None) -> tuple[str | None, str]:
    """(main's commit, or None when there is no main; the name the refusals give it) (AC-515.1)."""
    if remote is None:
        return _rev(repo, "refs/heads/main"), "main"
    listed = _git(repo, "ls-remote", remote, "refs/heads/main")
    if listed.returncode != 0:
        raise _unreachable(remote, listed.stderr)
    if not any(ln.split("\t")[-1] == "refs/heads/main" for ln in listed.stdout.splitlines()):
        return None, f"{remote}/main"
    # the refspec is given here and --refmap= drops the configured ones (AC-515.1)
    f = _git(repo, "fetch", "--no-tags", "--quiet", "--refmap=", remote, f"+refs/heads/main:refs/remotes/{remote}/main")
    if f.returncode != 0:
        raise _unreachable(remote, f.stderr)
    return _rev(repo, f"refs/remotes/{remote}/main"), f"{remote}/main"


def land(repo_root: Path, prd_root: Path, today: str) -> Landed | None:
    """Merge main into HEAD and give each of the branch's own §14 rows its version (FR-515); None when there is
    nothing to land."""
    repo, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    prd = model.load(prd_root)
    rel = prd_root.relative_to(repo).as_posix()
    md_rel = (prd_root / "prd.md").relative_to(repo).as_posix()
    if not format_2(prd):
        raise ChangeError(f"land needs a format-2 PRD; {prd_root.name} is format {prd_format(prd)}")
    if _rev(repo, "MERGE_HEAD") is not None:
        raise ChangeError("a merge is in progress; finish it and commit it first")
    status = _git(repo, "status", "--porcelain", "--untracked-files=no")
    if status.returncode != 0 or status.stdout.strip():
        raise ChangeError("the working tree has uncommitted changes; commit or set them aside first")
    remote = _pick_remote(repo, "no remote to land from: set branch.main.remote or add the remote origin")
    main_sha, main_name = _fetch_main(repo, remote)
    main_text = _show(repo, main_sha, md_rel) if main_sha else None
    if main_text is None:
        raise ChangeError(f"{main_name} has no {rel}/prd.md")
    head_text = _show(repo, "HEAD", md_rel)
    if head_text is None:
        raise RuntimeError(f"HEAD has no {md_rel}")
    head, main = _Log.of(head_text), _Log.of(main_text)
    main_rows = [main.cells(r) for r in main.rows]
    main_numbers = {n for r in main.rows if (n := main.number(r))}
    for n, r in enumerate(head.rows, 1):
        if list(r.cells) not in main_rows and head.number(r) is None:
            raise ChangeError(f"§14 row {n} is not main's and names no change number")
    own = [(n, r) for n, r in enumerate(head.rows, 1) if head.number(r) not in main_numbers | {None}]
    if not own:
        return None
    if _git(repo, "merge-base", "--is-ancestor", main_sha, "HEAD").returncode != 0:
        _merge_main(repo, main_sha, main_name, prd_root)
    # AC-515.4: the versions, from main's frontmatter version, each own row raised by its level
    prev = _version(main.fm.get("version"))
    if prev is None:
        raise RuntimeError(f"{main_name}'s {md_rel} has no frontmatter version")
    vcol = head.cols["Version"]
    landed: list[tuple[str, str]] = []
    new_rows = [ln if main.has_change_no() else _insert_second_cell(ln) for ln in (main_text.split("\n")[r.line - 1] for r in main.rows)]
    head_lines = head_text.split("\n")
    for n, r in own:
        cell = cell_at(r.cells, vcol).strip()
        lv = _LEVEL_CELL.fullmatch(cell)
        if lv:
            level = lv.group(1)
        else:
            mine = _version(cell)
            before = next((v for k in range(n - 2, -1, -1) if (v := _version(cell_at(head.rows[k].cells, vcol)))), (0, 0, 0))
            if mine is None:
                raise RuntimeError(f"§14 row {n}'s Version cell names neither a level nor a version")
            level = _rise(before, mine)
        prev = _raised(prev, level)
        landed.append((head.number(r), _vtext(prev)))
        new_rows.append(_with_cell(head_lines[r.line - 1], vcol, f" {_vtext(prev)} "))
    version = landed[-1][1]
    md_path = prd_root / "prd.md"
    old_md = md_path.read_bytes()
    raw = old_md.decode("utf-8")
    eol = "\r\n" if "\r\n" in raw else "\n"
    lines = raw.replace("\r\n", "\n").split("\n")
    t = _table_of("\n".join(lines), 14)
    if t is None:
        raise RuntimeError(f"{md_rel} has no §14 table after the merge")
    _replace_rows(lines, t, new_rows)
    _set_frontmatter(lines, (("version", version), ("updated", today)))
    _land_index_since(lines, dict(landed))
    md_path.write_bytes(eol.join(lines).encode("utf-8"))
    paths = [md_rel]
    ops_path = prd_root / "operations.md"
    old_ops = _land_deployed(ops_path, dict(landed))
    if old_ops is not None:
        paths.append(ops_path.relative_to(repo).as_posix())
    # AC-515.10: each `Status: live (since <CH-nnn>)` of an own row, in nfr.md and features/*.md
    lived = _land_live(prd_root, dict(landed))
    paths += [path.relative_to(repo).as_posix() for path, _ in lived]
    # AC-515.4: each managed block file of AC-104.1 that exists, its block as prd_block.py renders it; all merged
    # first, so a bad marker writes none of them
    block, landed_prd = _prd_block(), model.load(prd_root)
    planned: list[tuple[Path, bytes, str]] = []
    for path, position, render in _block_files(repo, prd_root):
        old = path.read_bytes()
        try:
            _, merged = block._merged(path, render(landed_prd), position)
        except block.BlockError as e:
            raise RuntimeError(f"{path.relative_to(repo).as_posix()}: {e}") from None
        planned.append((path, old, merged))
    for path, _, merged in planned:
        path.write_bytes(merged.encode("utf-8"))
        paths.append(path.relative_to(repo).as_posix())
    merging = _rev(repo, "MERGE_HEAD") is not None
    same = (md_path.read_bytes() == old_md and all(path.read_bytes() == old for path, old, _ in planned)
            and (old_ops is None or ops_path.read_bytes() == old_ops)
            and all(path.read_bytes() == old for path, old in lived))
    if same and not merging:  # AC-515.8
        return Landed(landed, None)
    _plumb(repo, "add", "--", *paths)
    message = f"docs(prd): land {', '.join(ch for ch, _ in landed)} as {version}\n\n{NO_REFS}\n"
    with tempfile.TemporaryDirectory(prefix="prd-land-") as tmp:
        msg = Path(tmp) / "message"
        msg.write_text(message, encoding="utf-8")
        done = _git(repo, "commit", "-q", "--cleanup=verbatim", "-F", str(msg))
    if done.returncode != 0:
        raise RuntimeError(f"git commit failed: {(done.stderr or done.stdout).strip()}")
    return Landed(landed, _plumb(repo, "rev-parse", "HEAD"))


def _land_deployed(path: Path, versions: dict[str, str]) -> bytes | None:
    """Write the PRD version cell of each `## Deployed` row of `operations.md` that names a landed change number as
    that change's version, leaving every other cell and line as it was (AC-515.9); the file's bytes before, or None
    when the PRD folder has no operations.md."""
    if not path.is_file():
        return None
    old = path.read_bytes()
    raw = old.decode("utf-8")
    eol = "\r\n" if "\r\n" in raw else "\n"
    text = raw.replace("\r\n", "\n")
    lines = text.split("\n")
    s = next((s for s in sections(text) if s.title.strip().lower() == "deployed"), None)
    ts = tables(s.body) if s else []
    for r in ts[0].rows if ts else []:
        number = change_number(cell_at(r.cells, 1).strip().strip("`"))
        if number in versions:
            lines[r.line - 1] = _with_cell(lines[r.line - 1], 1, f" {versions[number]} ")
    path.write_bytes(eol.join(lines).encode("utf-8"))
    return old


_LIVE_SINCE = re.compile(r"^(Status:\s*live\s*\(since\s+)(CH-\d{3,})(\)\s*)$")


def _land_index_since(lines: list[str], versions: dict[str, str]) -> None:
    """In `prd.md`'s lines, write the §11 Since cell of each row whose Status cell is `live` and whose Since cell is
    a landed change number as that change's version, leaving every other cell as it was (AC-515.10)."""
    t = _table_of("\n".join(lines), 11)
    for r in t.rows if t else []:
        since = cell_at(r.cells, 4).strip().strip("`")
        if cell_at(r.cells, 2).strip().strip("`") == "live" and since in versions:
            lines[r.line - 1] = _with_cell(lines[r.line - 1], 4, f" {versions[since]} ")


def _land_live(prd_root: Path, versions: dict[str, str]) -> list[tuple[Path, bytes]]:
    """Write, in the PRD folder's `nfr.md` and each `features/*.md` that exists, each line
    `Status: live (since <CH-nnn>)` of a landed change number as `Status: live (since <its version>)`, leaving every
    other line as it was (AC-515.10); each file it wrote, with its bytes before."""
    out: list[tuple[Path, bytes]] = []
    for path in [prd_root / "nfr.md", *sorted((prd_root / "features").glob("*.md"))]:
        if not path.is_file():
            continue
        old = path.read_bytes()
        raw = old.decode("utf-8")
        eol = "\r\n" if "\r\n" in raw else "\n"
        lines = raw.replace("\r\n", "\n").split("\n")
        hit = False
        for n, ln in enumerate(lines):
            m = _LIVE_SINCE.match(ln)
            if m and m.group(2) in versions:
                lines[n] = m.group(1) + versions[m.group(2)] + m.group(3)
                hit = True
        if hit:
            path.write_bytes(eol.join(lines).encode("utf-8"))
            out.append((path, old))
    return out


def _ignored(repo: Path, path: str) -> bool:
    return _git(repo, "check-ignore", "-q", "--", path).returncode == 0


def _block_files(repo: Path, prd_root: Path) -> list[tuple[Path, str, object]]:
    """The managed block files of AC-104.1 that exist, each with its position and its block's renderer, as
    `prd_block.py`'s targets give them: the repository root's CLAUDE.md where git does not ignore it, the PRD
    folder's README.md, and the parent folder's README.md when that parent is named `prd` (AC-515.4)."""
    block = _prd_block()
    rel = prd_root.relative_to(repo).as_posix()
    under_prd = prd_root.parent.name == "prd"
    out: list[tuple[Path, str, object]] = []
    claude = repo / "CLAUDE.md"
    if claude.is_file() and not _ignored(repo, "CLAUDE.md"):
        out.append((claude, "end", lambda p: block.render_block(p, rel)))
    readme = prd_root / "README.md"
    if readme.is_file():
        out.append((readme, "top", lambda p: block.render_readme(p, under_prd)))
    parent = prd_root.parent / "README.md"
    if under_prd and parent.is_file():
        out.append((parent, "top", lambda p: block.render_parent(prd_root.parent, block.homepage())[0]))
    return out


def _merge_main(repo: Path, main_sha: str, main_name: str, prd_root: Path) -> None:
    """Merge main into HEAD without committing; resolve the conflicts landing expects, refuse any other (AC-515.3,
    AC-515.6)."""
    md_rel = (prd_root / "prd.md").relative_to(repo).as_posix()
    merged = _git(repo, "merge", "--no-commit", "--no-ff", main_sha)
    if _rev(repo, "MERGE_HEAD") is None:
        raise RuntimeError(f"git merge failed: {_last_line(merged.stderr or merged.stdout)}")
    listed = _plumb(repo, "diff", "--name-only", "-z", "--diff-filter=U").split("\0")
    conflicted = list(dict.fromkeys(p for p in listed if p))
    block_rels = {path.relative_to(repo).as_posix() for path, _, _ in _block_files(repo, prd_root)}
    parts = {}
    for p in conflicted:
        path = repo / p
        segs = _segments(path.read_bytes().decode("utf-8", errors="replace")) if (p == md_rel or p in block_rels) and path.is_file() else None
        ok = segs is not None and (_prd_hunks_ok(segs) if p == md_rel else _block_hunks_ok(segs))
        if not ok:
            raise ChangeError(f"the merge of {main_name} conflicts in {', '.join(conflicted)}; finish the merge, commit it and run land again")
        parts[p] = segs
    for p, segs in parts.items():
        (repo / p).write_bytes(_resolved(segs).encode("utf-8"))


@dataclass
class CheckFinding:
    file: str
    line: int
    rule: str
    message: str


_AHEAD = re.compile(r"\(since (\d+\.\d+\.\d+)\)|\(removed in (\d+\.\d+\.\d+)\)|(?<![\w-])PRD (\d+\.\d+\.\d+)(?![\d.]*\d)")
CHECK_RULES = ("history", "version-order", "unlanded", "version-ahead", "id-unclaimed")


def _check_ledger(repo: Path, folder: str) -> str:
    """The ID ledger's `<folder>.ids`, fetched from the remote AC-510.1 picks, else the local `prd-ids`; fails closed
    (AC-516.7)."""
    remote = _pick_remote(repo, "no remote to check against: set branch.main.remote or add the remote origin")
    name = f"{folder}.ids"
    if remote is not None:
        f = _git(repo, "fetch", "--no-tags", "--quiet", "--refmap=", remote, LEDGER_REF)
        if f.returncode != 0:
            raise ChangeError(f"cannot fetch the ID ledger from {remote}: {_last_line(f.stderr)}; check fails closed")
        tip = _plumb(repo, "rev-parse", "FETCH_HEAD")
    else:
        tip = _rev(repo, LEDGER_REF)
    shown = _git(repo, "cat-file", "blob", f"{tip}:{name}") if tip else None
    if shown is None or shown.returncode != 0:
        raise ChangeError(f"the ID ledger holds no {name}; check fails closed")
    return shown.stdout


def _outside_log(text: str) -> set[int]:
    """The 1-based lines of a prd.md text's frontmatter and §14 table, which `version-ahead` leaves out (AC-516.5)."""
    lines = text.split("\n")
    skip: set[int] = set()
    if lines and lines[0].strip() == "---" and "---" in [ln.strip() for ln in lines[1:]]:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
        skip.update(range(1, end + 2))
    t = _table_of(text, 14)
    if t is not None:
        skip.update({t.line, t.line + 1, *(r.line for r in t.rows)})
    return skip


def check(repo_root: Path, prd_root: Path, span: str) -> list[CheckFinding]:
    """The findings of a range `<base>..<head>` of a format-2 PRD, read at the two commits (FR-516)."""
    from .markdown import frontmatter
    from .rules.ids import unclaimed

    repo, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    rel = prd_root.relative_to(repo).as_posix()
    md_rel = (prd_root / "prd.md").relative_to(repo).as_posix()
    parts = span.split("..")
    shas = [_rev(repo, p) if p and not p.startswith("-") else None for p in parts] if len(parts) == 2 else [None]
    if not all(shas) or not all(_git(repo, "cat-file", "-e", f"{s}:{md_rel}").returncode == 0 for s in shas):
        raise UsageError(f"check: {span} does not name two commits that hold {rel}/prd.md")
    (base_ref, head_ref), (base_sha, head_sha) = parts, shas
    base_text, head_text = _show(repo, base_sha, md_rel), _show(repo, head_sha, md_rel)
    fmt = frontmatter(head_text)[0].get("format") or "1"
    if fmt != "2":
        raise ChangeError(f"check needs a format-2 PRD; {prd_root.name} is format {fmt} at {head_ref}")
    ledger = _check_ledger(repo, prd_root.name)
    base, head = _Log.of(base_text), _Log.of(head_text)
    found: dict[str, list[CheckFinding]] = {r: [] for r in CHECK_RULES}
    # AC-516.2: landed rows are never edited or reordered
    for i, cells in enumerate(base.cells(r) for r in base.rows):
        if i >= len(head.rows) or list(head.rows[i].cells) != cells:
            at = head.rows[i].line if i < len(head.rows) else (head.rows[-1].line if head.rows else (head.table.line + 1 if head.table else 1))
            found["history"].append(CheckFinding("prd.md", at, "history",
                                                 f"§14 row {i + 1} differs from {base_ref}'s; landed rows are never edited or reordered"))
            break
    vcol = head.cols["Version"]
    prev_text = base.fm.get("version", "")
    for n, r in enumerate(head.rows[len(base.rows):], len(base.rows) + 1):
        cell = cell_at(r.cells, vcol).strip()
        mine = _version(cell)
        if mine is not None:  # AC-516.3
            before = _version(prev_text)
            if before is not None and mine not in {_raised(before, lv) for lv in LEVELS}:
                found["version-order"].append(CheckFinding("prd.md", r.line, "version-order",
                                                           f"§14 row {n}: {cell} does not follow {prev_text}; each change rises one level"))
            prev_text = cell
        elif _LEVEL_CELL.fullmatch(cell):  # AC-516.4
            number = head.number(r) or cell_at(r.cells, head.cols[CHANGE_NO]).strip()
            found["unlanded"].append(CheckFinding("prd.md", r.line, "unlanded", f"§14 row {n} ({number}) has not landed; run prd change land"))
    base_version = base.fm.get("version", "")
    base_v = _version(base_version)
    with tempfile.TemporaryDirectory(prefix="prd-check-") as tmp:
        head_prd = _load_base(repo, rel, head_sha, Path(tmp))
        if base_v is not None:  # AC-516.5
            for f, data in sorted(_files(head_prd.root).items()):
                text = data.decode("utf-8", errors="replace").replace("\r\n", "\n")
                skip = _outside_log(text) if f == "prd.md" else set()
                for n, line in enumerate(text.split("\n"), 1):
                    if n in skip:
                        continue
                    named = dict.fromkeys(next(g for g in m.groups() if g) for m in _AHEAD.finditer(line))
                    for v in named:
                        if _version(v) > base_v:
                            found["version-ahead"].append(CheckFinding(f, n, "version-ahead",
                                                                       f"names PRD version {v}, above {base_ref}'s {base_version}; name the change number until it lands"))
        for f, n, message in unclaimed(head_prd, ledger):  # AC-516.6
            found["id-unclaimed"].append(CheckFinding(f, n, "id-unclaimed", message))
    return [x for r in CHECK_RULES for x in sorted(found[r], key=lambda c: (c.file, c.line))]


def _release() -> str:
    """The toolkit's release: the vendored copy's VERSION line, else the plugin's plugin.json version (AC-517.1)."""
    scripts = Path(__file__).resolve().parent.parent
    if scripts.name == ".prd-toolkit":
        return (scripts / "VERSION").read_text(encoding="utf-8").strip().splitlines()[0].strip()
    return str(json.loads((scripts.parent / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["version"])


def _changing_branches(repo: Path, rel: str) -> list[str]:
    """The branches other than main whose PRD folder differs from main's, by name (AC-517.2); none where AC-510.1
    picks no remote, or there is no main."""
    try:
        remote = _claim_remote(repo)
    except ChangeError:
        return []
    if remote is not None:
        f = _git(repo, "fetch", "--no-tags", "--quiet", "--refmap=", remote, f"+refs/heads/*:refs/remotes/{remote}/*", f"^{LEDGER_REF}")
        if f.returncode != 0:
            raise _unreachable(remote, f.stderr)
        prefix = f"refs/remotes/{remote}/"
        skip = {prefix + "HEAD", prefix + LEDGER_BRANCH}
    else:
        prefix = "refs/heads/"
        skip = {LEDGER_REF}
    refs = [r for r in _plumb(repo, "for-each-ref", "--format=%(refname)", prefix).splitlines() if r and r not in skip]
    main = prefix + "main"
    if main not in refs:
        return []

    def tree(ref: str) -> str:
        r = _git(repo, "rev-parse", "-q", "--verify", f"{ref}:{rel}")
        return r.stdout.strip() if r.returncode == 0 else ""

    want = tree(main)
    return sorted(r[len(prefix):] for r in refs if r != main and tree(r) != want)


def migrate(repo_root: Path, prd_root: Path, today: str, release: str | None = None) -> Recorded:
    """Move a format-1 PRD to format 2: `format: 2`, the §14 Change no. column, and the move recorded as a patch under
    the first change number (FR-517); nothing is staged or committed."""
    import sys

    repo, prd_root = Path(repo_root).resolve(), Path(prd_root).resolve()
    prd = model.load(prd_root)
    name, n = prd_root.name, prd_format(prd)
    if n == "2":
        raise ChangeError(f"{name} is already format 2")
    if n != "1":
        raise ChangeError(f"migrate moves a format-1 PRD; {name} is format {n}")
    rel = prd_root.relative_to(repo).as_posix()
    dirty = _git(repo, "status", "--porcelain", "--untracked-files=all", "--", rel)
    if dirty.returncode != 0 or dirty.stdout.strip():
        raise ChangeError(f"{rel} has uncommitted changes; commit or set them aside first")
    path = prd_root / "prd.md"
    was = path.read_bytes()
    raw = was.decode("utf-8")
    eol = "\r\n" if "\r\n" in raw else "\n"
    text = raw.replace("\r\n", "\n")
    log = _table_of(text, 14)
    if log is None:
        raise ChangeError("§14 has no changelog table")
    if [h.strip() for h in log.header] != ["Version", "Date", "Change", "IDs"]:
        raise ChangeError("§14's header is not | Version | Date | Change | IDs |")
    for branch in _changing_branches(repo, rel):  # AC-517.2: warned of before any write, never blocking
        print(f"migrate: {branch} changes {rel}; land it before the first format-2 change", file=sys.stderr)
    lines = text.split("\n")
    for r in log.rows:
        lines[r.line - 1] = _insert_second_cell(lines[r.line - 1])
    lines[log.line - 1] = "| Version | Change no. | Date | Change | IDs |"
    lines[log.line] = "|---|---|---|---|---|"
    end = lines.index("---", 1) if lines and lines[0].strip() == "---" and "---" in lines[1:] else 0
    at = next((i for i in range(1, end) if re.fullmatch(r"format:\s*1\s*", lines[i])), None)
    if at is not None:
        lines[at] = "format: 2"
    else:
        after = next((i for i in range(1, end) if lines[i].startswith("version:")), None)
        if after is not None:
            lines.insert(after + 1, "format: 2")
    try:
        path.write_bytes(eol.join(lines).encode("utf-8"))
        return record(repo, prd_root, "HEAD", "patch", f"format: 2 (prd-toolkit {release or _release()})", today)
    except BaseException:  # AC-517.4: a refused record leaves prd.md as it was
        path.write_bytes(was)
        raise


from .change_approve import Approved, approve  # noqa: E402,F401  (the approve step lives in its own module)
