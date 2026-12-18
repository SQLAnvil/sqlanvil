"""prd error replay: run an errors.md entry's test on the commit before its fix, where it must fail, and on the fix,
where it must pass, each run in a git clone of its own that is removed after it (FR-075 to FR-081); for a trace fix,
the toolkit's own trace on each (FR-322); for a test correction, its test on the fix alone (FR-508)."""
import functools
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import deploy, errors, trace
from .deploy import Refused
from .model import ErrorEntry, Prd, _errors_ledger, gate_of
from .yamlload import yaml

KIND = "error-replay"
DEFAULT_TIMEOUT = 600
RED_RUN = re.compile(r"fixed in ([0-9a-f]{7,40}), red run ([^\s-]\S*) \[([^\]\s]+)\]")
TRACE_FIX = re.compile(  # FR-322 (E-111); its version a change number too (FR-518)
    r"trace, PRD ([0-9]+\.[0-9]+\.[0-9]+" + errors._CH + r"), fixed in ([0-9a-f]{7,40})")
TRACE_SCRIPT = Path(__file__).resolve().parent.parent / "prd_trace.py"  # the trace beside this toolkit's prd_error.py
STALE_CITATION = ": test-cites-live: "
TEST_CORRECTION = re.compile(  # FR-508 (E-190); its version a change number too (FR-518)
    r"(T-\d{3}\.\d+) \[([^\]\s][^\]]*)\], PRD ([0-9]+\.[0-9]+\.[0-9]+" + errors._CH
    + r"), test corrected in ([0-9a-f]{7,40})")
_FIX_LEVEL = re.compile(r"T-\d{3}\.\d+ \[([^\]]*)\]")
_SHELL_WORDS = ("cd", "env", "sh", "bash", "zsh", "eval", "exec")
_WHOLE = re.compile(r"[0-9]+")
_NO_COMMIT, _MANY_COMMITS, _NO_PARENT = "names no commit", "names more than one commit", "has no parent"


@dataclass
class Run:
    commit: str  # the full SHA of the commit whose tree ran
    when: str  # "before" (on <sha>^), "after" (on <sha>) or "known-failing" (a marked file on <sha>^, AC-076.6)
    argument: str
    exit: int | None  # None when it timed out or cannot start
    seconds: float
    timed_out: bool
    cannot_start: bool = False  # the operating system could not start its program (AC-078.14)

    @property
    def passed(self) -> bool:
        return not self.timed_out and not self.cannot_start and self.exit == 0

    @property
    def failed(self) -> bool:
        return not self.timed_out and not self.cannot_start and self.exit != 0


@dataclass
class Replay:
    entry: str
    outcome: str  # "holds", "skipped" or "findings"
    subject: str | None = None
    reason: str | None = None
    findings: list[str] = field(default_factory=list)
    runs: list[Run] = field(default_factory=list)
    sha: str = ""  # the <sha> text of the Resolution line, for the line that says the proof holds
    corrected: bool = False  # a test correction, proven on <sha> alone (FR-508)

    def lines(self) -> list[str]:
        """What the text form prints on stdout (AC-078.3, AC-078.5, AC-076.2, AC-077.2, AC-078.8, AC-508.9)."""
        if self.outcome == "holds" and self.corrected:
            return [f"{self.entry}: {self.subject} passes on {self.sha}, which changes tests only"]
        if self.outcome == "holds":
            return [f"{self.entry}: {self.subject} fails on {self.sha}^ and passes on {self.sha}"]
        if self.outcome == "skipped":
            return [f"skipped: {self.entry}: {self.reason}"]
        return list(self.findings)

    def payload(self) -> dict:
        """The --json document after `interface` and `kind` (AC-078.11)."""
        return {"entry": self.entry, "outcome": self.outcome, "subject": self.subject, "reason": self.reason,
                "findings": list(self.findings),
                "runs": [{"commit": r.commit, "when": r.when, "argument": r.argument, "exit": r.exit,
                          "seconds": r.seconds, "timed_out": r.timed_out} for r in self.runs]}


def simple_command(cell: str) -> list[str] | None:
    """The words of a cell that is one simple command in backticks (FR-075), else None."""
    c = cell.strip()
    if len(c) < 2 or not (c.startswith("`") and c.endswith("`")) or c.count("`") != 2:
        return None
    text = c[1:-1]
    if any(ch in text for ch in "${~;|") or "&&" in text:
        return None
    try:
        words = shlex.split(text)
    except ValueError:
        return None
    if not words or words[0] in _SHELL_WORDS or "=" in words[0]:
        return None
    return words


def one_test_command(prd: Prd, level: str) -> list[str] | None:
    """A level's One test command (AC-075.1); None for an empty cell, a malformed one or no One test column."""
    return simple_command(prd.testing.one_tests.get(level, ""))


def malformed_one_test(cell: str) -> bool:
    """A One test cell lint reports (AC-075.2): not empty, and not one simple command in backticks."""
    return bool(cell.strip()) and simple_command(cell) is None


_ARGUMENT_FORMS = ("path", "name")


def _argument_cell(cell: str) -> str:
    """A One test argument cell, the white space around it and its backticks removed (AC-353.1, AC-353.3)."""
    return cell.strip().replace("`", "").strip()


def argument_form(prd: Prd, level: str) -> str:
    """A level's argument form (AC-353.1): its One test argument cell in lowercase when that is path or name, else
    path, as for every level of a Levels table with no such column."""
    form = _argument_cell(prd.testing.one_test_args.get(level, "")).lower()
    return form if form in _ARGUMENT_FORMS else "path"


def malformed_one_test_argument(cell: str) -> bool:
    """A One test argument cell lint reports (AC-353.3): not empty, and not path or name in any letter case."""
    text = _argument_cell(cell)
    return bool(text) and text.lower() not in _ARGUMENT_FORMS


def file_name(path: str) -> str:
    """A cited file's name (AC-353.2): the last part of its path, without its last `.` and what follows when that `.`
    is not the part's first character."""
    part = path.rsplit("/", 1)[-1]
    dot = part.rfind(".")
    return part[:dot] if dot > 0 else part


def _timeout(prd: Prd, level: str, given: int | None) -> int:
    """The --timeout value, else the level's Timeout cell when it holds a whole number of at least 1, else 600 s."""
    if given is not None:
        return given
    cell = prd.testing.timeouts.get(level, "")
    return int(cell) if _WHOLE.fullmatch(cell) and int(cell) >= 1 else DEFAULT_TIMEOUT


@functools.cache
def _local_env_vars() -> frozenset[str]:
    """The variables `git rev-parse --local-env-vars` lists: those that point git at one repository."""
    out = subprocess.run(["git", "rev-parse", "--local-env-vars"], capture_output=True, timeout=600, check=True).stdout
    return frozenset(out.decode().split())


def _run_env() -> dict[str, str]:
    """The command's environment less the variables that point git at a repository (FR-079, E-036)."""
    local = _local_env_vars()
    return {k: v for k, v in os.environ.items() if k not in local}


def _git_env() -> dict[str, str]:
    """A run's environment, with git's pathspecs taken literally (FR-079, E-033)."""
    return {**_run_env(), "GIT_LITERAL_PATHSPECS": "1"}


def _git(repo_root: Path, *args: str, check: bool = True, stdin: bytes | None = None) -> subprocess.CompletedProcess:
    proc = subprocess.run(["git", *args], cwd=repo_root, input=stdin, capture_output=True, timeout=600,
                          env=_git_env())
    if check and proc.returncode != 0:
        err = proc.stderr.decode("utf-8", "replace").strip().splitlines() or ["no output"]
        raise RuntimeError(f"git {' '.join(args)} failed: {err[0]}")
    return proc


def _commit_of(repo_root: Path, sha: str) -> tuple[str | None, str | None]:
    """(the one commit `sha` names, None), or (None, why not): no commit, more than one, or no parent."""
    names = _git(repo_root, "rev-parse", f"--disambiguate={sha}", check=False).stdout.decode().split()
    types = _git(repo_root, "cat-file", "--batch-check", stdin="".join(n + "\n" for n in names).encode(),
                 check=False).stdout.decode().splitlines() if names else []
    commits = [ln.split()[0] for ln in types if len(ln.split()) == 3 and ln.split()[1] == "commit"]
    if not commits:
        return None, _NO_COMMIT
    if len(commits) > 1:
        return None, _MANY_COMMITS
    if _git(repo_root, "rev-parse", "--verify", "--quiet", f"{commits[0]}^1", check=False).returncode != 0:
        return None, _NO_PARENT
    return commits[0], None


def _parent(repo_root: Path, commit: str) -> str:
    return _git(repo_root, "rev-parse", "--verify", f"{commit}^1").stdout.decode().strip()


def _blobs(repo_root: Path, shas: list[str]) -> dict[str, bytes]:
    """The content of each blob, read with one `git cat-file --batch`."""
    want = list(dict.fromkeys(shas))
    if not want:
        return {}
    out = _git(repo_root, "cat-file", "--batch", stdin="".join(s + "\n" for s in want).encode()).stdout
    got, at = {}, 0
    for s in want:
        nl = out.index(b"\n", at)
        head = out[at:nl].split()
        at = nl + 1
        if len(head) == 3:
            size = int(head[2])
            got[s] = out[at:at + size]
            at += size + 1
    return got


def _resolving_commit(prd: Prd, repo_root: Path, eid: str, resolution: str) -> str:
    """The first commit, in `git rev-list --topo-order --reverse HEAD` order, whose errors.md holds the entry with this
    Resolution line; HEAD when none does."""
    prefix = deploy.prd_rel(prd, repo_root)
    rel = "errors.md" if prefix == "." else f"{prefix}/errors.md"
    revs = _git(repo_root, "rev-list", "--topo-order", "--reverse", "HEAD").stdout.decode().split()
    checks = _git(repo_root, "cat-file", "--batch-check", stdin="".join(f"{r}:{rel}\n" for r in revs).encode(),
                  check=False).stdout.decode().splitlines() if revs else []
    blob_of = {}
    for rev, ln in zip(revs, checks):
        parts = ln.split()
        if len(parts) == 3 and parts[1] == "blob":
            blob_of[rev] = parts[0]
    texts = _blobs(repo_root, list(blob_of.values()))
    holds: dict[str, bool] = {}
    for rev in revs:
        blob = blob_of.get(rev)
        if blob is None:
            continue
        if blob not in holds:
            e = _errors_ledger(texts.get(blob, b"").decode("utf-8", "replace")).get(eid)
            holds[blob] = e is not None and e.resolution == resolution
        if holds[blob]:
            return rev
    return _git(repo_root, "rev-parse", "HEAD").stdout.decode().strip()


def replay_roots(prd: Prd) -> list[str]:
    """The backticked paths of `Test roots:` in testing.md, less white space and trailing `/`; else `tests`."""
    roots = [r.strip().rstrip("/") for r in (prd.testing.harness.test_roots or [])]
    roots = [r for r in roots if r]
    return roots or ["tests"]


def _under(path: str, roots: list[str]) -> bool:
    return any(path == r or path.startswith(r + "/") for r in roots)


def _root_blobs(repo_root: Path, commit: str, roots: list[str]) -> dict[str, str]:
    """Path -> blob of each file under a test root in `commit`'s tree."""
    listing = _git(repo_root, "ls-tree", "-r", "-z", "--full-tree", commit).stdout.decode("utf-8", "surrogateescape")
    files = {}
    for item in filter(None, listing.split("\0")):
        meta, path = item.split("\t", 1)
        mode, kind, blob = meta.split()
        if kind == "blob" and mode in ("100644", "100755") and _under(path, roots):
            files[path] = blob
    return files


def _cited_files(repo_root: Path, commit: str, roots: list[str], tid: str) -> list[str]:
    """Each file under a test root in `commit`'s tree whose text cites `tid`, sorted by path."""
    files = _root_blobs(repo_root, commit, roots)
    texts = _blobs(repo_root, list(files.values()))
    return sorted(p for p, b in files.items() if tid in trace.cited_tids(texts.get(b, b"").decode("utf-8", "replace")))


def _refs(repo_root: Path, rev: str) -> list[str]:
    """The values of the commit message's `Refs:` lines, split on commas and trimmed, as the commit rule reads them."""
    body = _git(repo_root, "log", "-1", "--format=%B", rev, "--").stdout.decode("utf-8", "replace")
    return [r.strip() for m in trace._REFS.finditer(body) for r in m.group(1).split(",")]


class _Cases:
    """The test case of one T-id in a commit (AC-076.1, E-112): the mapping at its key in a `test-cases/*.yaml` file of
    the PRD folder in that commit's tree, its `known-failing` and `symptom` keys left out; None when no file holds it."""

    def __init__(self, repo_root: Path, prefix: str, tid: str):
        self.repo_root, self.tid = repo_root, tid
        self.folder = "test-cases" if prefix == "." else f"{prefix}/test-cases"
        self.parsed: dict[str, dict] = {}  # blob -> its YAML mapping
        self.memo: dict[str, tuple | None] = {}  # commit -> ("case", the case) or None

    def at(self, rev: str) -> tuple | None:
        if rev not in self.memo:
            self.memo[rev] = self._read(rev)
        return self.memo[rev]

    def _read(self, rev: str) -> tuple | None:
        listing = _git(self.repo_root, "ls-tree", "-z", f"{rev}:{self.folder}", check=False)
        if listing.returncode != 0:
            return None
        files = []
        for item in filter(None, listing.stdout.decode("utf-8", "surrogateescape").split("\0")):
            meta, name = item.split("\t", 1)
            if meta.split()[1] == "blob" and name.endswith(".yaml"):
                files.append((name, meta.split()[2]))
        for blob, raw in _blobs(self.repo_root, [b for _, b in files if b not in self.parsed]).items():
            try:
                data = yaml.safe_load(raw.decode("utf-8", "replace"))
            except yaml.YAMLError:
                data = None
            self.parsed[blob] = data if isinstance(data, dict) else {}
        for _name, blob in sorted(files):
            data = self.parsed.get(blob, {})
            if self.tid in data:
                case = data[self.tid]
                if isinstance(case, dict):
                    case = {k: v for k, v in case.items() if k not in ("known-failing", "symptom")}
                return ("case", case)
        return None


def _numbers(prd: Prd, repo_root: Path, path: list[str], eid: str) -> set[str]:
    """The entry's numbers (E-132): its E-id and each E-id that errors.md of the PRD folder, in the tree of a commit of
    the proof path, gives an entry whose title is the entry's title in errors.md in the working tree."""
    numbers = {eid}
    entry = prd.errors_ledger.get(eid)
    if entry is None:
        return numbers
    prefix = deploy.prd_rel(prd, repo_root)
    rel = "errors.md" if prefix == "." else f"{prefix}/errors.md"
    checks = _git(repo_root, "cat-file", "--batch-check", stdin="".join(f"{r}:{rel}\n" for r in path).encode(),
                  check=False).stdout.decode().splitlines() if path else []
    blobs = [p[0] for p in (ln.split() for ln in checks) if len(p) == 3 and p[1] == "blob"]
    for raw in _blobs(repo_root, blobs).values():
        numbers |= {n for n, e in _errors_ledger(raw.decode("utf-8", "replace")).items() if e.title == entry.title}
    return numbers


def _proof_path(repo_root: Path, commit: str, resolving: str) -> list[str]:
    """The proof path: `commit`, then the commits `git rev-list --topo-order --reverse --ancestry-path
    <commit>..<resolving>` prints, in that order."""
    later = _git(repo_root, "rev-list", "--topo-order", "--reverse", "--ancestry-path",
                 f"{commit}..{resolving}").stdout.decode().split()
    return [commit, *later]


def _in_prd(prefix: str, path: str) -> bool:
    """A path in the PRD folder, `errors.md` among it."""
    return prefix == "." or path == prefix or path.startswith(prefix + "/")


_CI_FILES = (".github/workflows/prd-toolkit.yml", ".gitlab/prd-toolkit.yml")


def _approval_file(prefix: str, path: str) -> bool:
    """AC-076.8 (E-191): a path `prd change approve` commits beside the PRD folder that no test runs: `CLAUDE.md`,
    `README.md` in the folder that holds the PRD folder when that is not the repository root, and the generated CI
    files. A path under `.prd-toolkit/` is none."""
    if path == "CLAUDE.md" or path in _CI_FILES:
        return True
    if prefix == ".":
        return False
    parent = prefix.rpartition("/")[0]
    return path == (f"{parent}/README.md" if parent else "README.md")


def _proof_commit(prd: Prd, repo_root: Path, path: list[str], resolving: str, roots: list[str], tid: str,
                  numbers: set[str]) -> str:
    """AC-076.1, AC-076.8 (E-099, E-112, E-132, E-182, E-185, E-191): on the proof path, the first proof is the first
    test rewrite after the last case correction, when there is one; else the first un-marked commit, whose tree holds a
    file under a test root that cites `tid` and no file under a test root with a line that tags `tid` known-failing on
    one of the entry's numbers; else the resolving commit. The proof commit is the last test-only commit of the run of commits right after
    the first proof that are each test-only or PRD-only, un-marked and take no other entry's tag away; the first proof
    when that run holds no test-only commit. A PRD-only commit of the run is passed over."""
    prefix = deploy.prd_rel(prd, repo_root)
    cases = _Cases(repo_root, prefix, tid)
    seen: dict[str, tuple[bool, bool, frozenset]] = {}  # blob -> (cites tid, tags tid on a number, other tags)
    files_of: dict[str, dict[str, str]] = {}  # commit -> path -> blob, under the test roots

    def scan(rev: str) -> set[str]:
        if rev not in files_of:
            files_of[rev] = _root_blobs(repo_root, rev, roots)
        blobs = set(files_of[rev].values())
        for b, raw in _blobs(repo_root, [b for b in blobs if b not in seen]).items():
            text = raw.decode("utf-8", "replace")
            tags = [m.groups() for _, m in trace._line_matches(text, trace.TAG)]
            seen[b] = (tid in trace.cited_tids(text), any(t == tid and e in numbers for t, e in tags),
                       frozenset((t, e) for t, e in tags if e not in numbers))
        return blobs

    def info(b: str) -> tuple[bool, bool, frozenset]:
        return seen.get(b, (False, False, frozenset()))

    def unmarked(rev: str) -> bool:
        blobs = scan(rev)
        return any(info(b)[0] for b in blobs) and not any(info(b)[1] for b in blobs)

    def rewrites(rev: str) -> bool:
        """A test rewrite: un-marked, and it changes a path under a test root whose file in its tree cites `tid`."""
        return unmarked(rev) and any(_under(p, roots) and info(files_of[rev].get(p, ""))[0]
                                     for p in changed_paths(repo_root, rev))

    def other_tags(rev: str) -> frozenset:
        """Each (T-id, E-id) a line under a test root of `rev`'s tree tags known-failing, the E-id none of the
        entry's numbers."""
        return frozenset().union(*(info(b)[2] for b in scan(rev)))

    def prd_only(rev: str, changed: list[str]) -> bool:
        """Each changed path in the PRD folder or an approval file, and the T-id's test case the one of its first
        parent (E-185, E-191)."""
        return all(_in_prd(prefix, p) or _approval_file(prefix, p) for p in changed) \
            and cases.at(rev) == cases.at(_parent(repo_root, rev))

    def first_proof() -> str:
        corrections = [i for i, rev in enumerate(path) if i and numbers & set(_refs(repo_root, rev))
                       and cases.at(rev) != cases.at(_parent(repo_root, rev))]
        if corrections:
            rewrite = next((rev for rev in path[corrections[-1] + 1:] if rewrites(rev)), None)
            if rewrite is not None:
                return rewrite
        return next((rev for rev in path if unmarked(rev)), resolving)

    proof = first_proof()
    if proof not in path:
        return proof
    for rev in path[path.index(proof) + 1:]:
        changed = changed_paths(repo_root, rev)
        test_only = all(_under(p, roots) for p in changed)
        if not ((test_only or prd_only(rev, changed)) and unmarked(rev)
                and other_tags(_parent(repo_root, rev)) <= other_tags(rev)):  # E-182, E-099, E-185
            break
        if test_only:
            proof = rev
    return proof


def _first_tagged(repo_root: Path, before: str, roots: list[str], numbers: set[str],
                  wanted) -> tuple[str | None, dict[str, frozenset]]:
    """The first commit `git rev-list --topo-order <before>` prints whose tree holds, in a file under a test root, a
    line that tags a T-id `wanted` takes known-failing on one of the entry's numbers, with each such file's path and
    the T-ids it so tags; (None, {}) when no commit does. Commits whose test roots are the same objects are read once."""
    revs = _git(repo_root, "rev-list", "--topo-order", before).stdout.decode().split()
    if not revs:
        return None, {}
    asks = "".join(f"{r}:{root}\n" for r in revs for root in roots).encode()
    checks = _git(repo_root, "cat-file", "--batch-check", stdin=asks, check=False).stdout.decode().splitlines()
    ids = [p[0] if len(p) == 3 else None for p in (ln.split() for ln in checks)]
    tagged: dict[str, frozenset] = {}  # blob -> the wanted T-ids its lines tag on a number
    files_of: dict[tuple, dict[str, frozenset]] = {}  # the test roots' objects -> the tagging files there
    for i, rev in enumerate(revs):
        key = tuple(ids[i * len(roots):(i + 1) * len(roots)])
        if key not in files_of:
            if not any(key):
                files_of[key] = {}
                continue
            files = _root_blobs(repo_root, rev, roots)
            for b, raw in _blobs(repo_root, [b for b in set(files.values()) if b not in tagged]).items():
                text = raw.decode("utf-8", "replace") if b"known-failing" in raw else ""
                tagged[b] = frozenset(t for _, m in trace._line_matches(text, trace.TAG)
                                      for t, e in [m.groups()] if wanted(t) and e in numbers)
            files_of[key] = {p: tagged[b] for p, b in files.items() if tagged.get(b)}
        if files_of[key]:
            return rev, files_of[key]
    return None, {}


def _marked(repo_root: Path, before: str, roots: list[str], tid: str, numbers: set[str]) -> tuple[str | None, list[str]]:
    """AC-076.6 (E-187): the marked commit, the first commit `git rev-list --topo-order <sha>^` prints whose tree holds,
    in a file under a test root, a line that tags `tid` known-failing on one of the entry's numbers, and its marked
    files, sorted by path; (None, []) when no commit does."""
    rev, files = _first_tagged(repo_root, before, roots, numbers, lambda t: t == tid)
    return rev, sorted(files)


def _earlier_tid(prd: Prd, repo_root: Path, commit: str, roots: list[str], tid: str, numbers: set[str]) -> str | None:
    """AC-076.7 (E-192): when the tree of <sha> holds no test case of `tid` and no commit before the fix tags it
    known-failing on one of the entry's numbers, the one T-id of the same requirement that such lines tag in the first
    commit `git rev-list --topo-order <sha>^` prints whose tree holds a line that tags a T-id of that requirement so;
    else None."""
    if _Cases(repo_root, deploy.prd_rel(prd, repo_root), tid).at(commit) is not None:
        return None
    before = _parent(repo_root, commit)
    if _marked(repo_root, before, roots, tid, numbers)[0] is not None:
        return None
    req = tid.split(".")[0] + "."
    _rev, files = _first_tagged(repo_root, before, roots, numbers, lambda t: t.startswith(req))
    tids = frozenset().union(*files.values())
    return next(iter(tids)) if len(tids) == 1 else None


class _Clones:
    """Clones under one new folder in the system temporary folder; each is removed after its run, the folder at the end.
    A clone is `git clone --shared --no-checkout` of the repository, then a checkout of the commit with HEAD detached:
    nothing is written in the repository's git folder and no worktree is added to it (FR-079, E-035)."""

    def __init__(self, repo_root: Path):
        common = _git(repo_root, "rev-parse", "--git-common-dir").stdout.decode().strip()
        self.source = str((repo_root / common).resolve())
        self.folder = Path(tempfile.mkdtemp(prefix="prd-error-replay-", dir=os.environ.get("TMPDIR") or None))
        self.n = 0

    def add(self, commit: str) -> Path:
        self.n += 1
        path = self.folder / f"run-{self.n}"
        try:
            _git(self.folder, "clone", "--shared", "--no-checkout", "--quiet", "--", self.source, str(path))
            _git(path, "checkout", "--quiet", "--detach", commit)
        except BaseException:
            self.drop(path)
            raise
        return path

    def drop(self, path: Path) -> None:
        """Removing a clone is removing its folder."""
        _remove(path)

    def close(self) -> None:
        _remove(self.folder)


def _remove(path: Path) -> None:
    """Remove a folder whatever a test left in it (FR-079, E-037): every folder under it, a symlink never followed,
    is first given its owner's read, write and search permission, so a folder left at mode 0500 or 0000 goes too."""
    stack = [str(path)]
    while stack:
        here = stack.pop()
        try:
            mode = os.lstat(here).st_mode
            if not stat.S_ISDIR(mode):
                continue
            os.chmod(here, stat.S_IMODE(mode) | stat.S_IRWXU)
            with os.scandir(here) as entries:
                stack.extend(e.path for e in entries if e.is_dir(follow_symlinks=False))
        except OSError:
            continue
    shutil.rmtree(path, ignore_errors=True)


def _left_out(repo_root: Path, under: str, other: str, roots: list[str], tid: str) -> list[str]:
    """AC-076.1 (E-186): each file of `other`'s test roots that the tree of `under`, the commit under test, does not
    hold and whose text cites one or more T-ids, none of them `tid`, sorted by path."""
    listing = _git(repo_root, "ls-tree", "-r", "-z", "--full-tree", "--name-only", under).stdout
    held = set(listing.decode("utf-8", "surrogateescape").split("\0"))
    files = {p: b for p, b in _root_blobs(repo_root, other, roots).items() if p not in held}
    texts = _blobs(repo_root, list(files.values()))
    out = []
    for p, b in files.items():
        cited = trace.cited_tids(texts.get(b, b"").decode("utf-8", "replace"))
        if cited and tid not in cited:
            out.append(p)
    return sorted(out)


def _replace_roots(wt: Path, proof: str, roots: list[str], left_out: list[str] | tuple[str, ...] = ()) -> None:
    """The clone's tree with the roots of `proof` (AC-076.1): every test root replaced, whole, by that root of `proof`'s
    tree, less each file of `left_out` (E-186)."""
    for root in roots:
        _git(wt, "rm", "-r", "-q", "--ignore-unmatch", "--", root)
        p = wt / root
        if p.is_dir() and not p.is_symlink():
            shutil.rmtree(p, ignore_errors=True)
        elif p.exists() or p.is_symlink():
            p.unlink()
        if _git(wt, "cat-file", "-e", f"{proof}:{root}", check=False).returncode == 0:
            _git(wt, "checkout", proof, "--", root)
    if left_out:
        _git(wt, "rm", "-q", "-f", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul",
             stdin="".join(p + "\0" for p in left_out).encode("utf-8", "surrogateescape"))


def _kill(proc: subprocess.Popen) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _execute(argv: list[str], cwd: Path, timeout: int, stdout=None) -> tuple[int | None, float, bool, bool]:
    """One run, without a shell, in a process group of its own: (exit or None, seconds, timed out, cannot start).
    Its stdout goes to `stdout`, a file, when one is given, else nowhere."""
    start = time.monotonic()
    try:
        proc = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=stdout or subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, start_new_session=True, env=_run_env())
    except OSError:  # AC-078.14: the operating system cannot start the program
        return None, round(time.monotonic() - start, 3), False, True
    try:
        code: int | None = proc.wait(timeout=timeout)
        timed_out = False
    except subprocess.TimeoutExpired:
        code, timed_out = None, True
    except BaseException:
        _kill(proc)
        proc.wait()
        raise
    _kill(proc)  # what the run left behind in its group goes with it
    if timed_out:
        proc.wait()
    return code, round(time.monotonic() - start, 3), timed_out, False


def _quiet_cleanup(fn) -> None:
    """Clean up with SIGINT held off, so a second interrupt cannot leave a clone behind."""
    try:
        old = signal.signal(signal.SIGINT, signal.SIG_IGN)
    except ValueError:  # not the main thread
        old = None
    try:
        fn()
    finally:
        if old is not None:
            signal.signal(signal.SIGINT, old)


def _runs(repo_root: Path, rep: Replay, sha: str, commit: str, command: list[str], arguments: list[str],
          timeout: int, proof: str | None, roots: list[str], form: str = "path", marked: str | None = None,
          marked_files: list[str] | tuple[str, ...] = (), before: bool = True, tid: str | None = None) -> None:
    """Every run on <sha>^, then every run on <sha>, then every known-failing run, each in its own clone; then the
    findings (AC-078.8). Each run of a cited file takes the argument its level's form gives it (AC-353.2); a finding
    names the file by its path. A known-failing run (AC-076.6) runs a marked file on <sha>^ with the marked commit's
    roots. With `before` False, a test correction's, none on <sha>^ (AC-508.8). `tid`, the T-id the cited files cite
    (the earlier T-id, AC-076.7), keeps them in each tree (E-186); the findings name the subject."""
    tid = rep.subject if tid is None else tid
    parent = _parent(repo_root, commit)
    groups = ([("before", parent, proof, arguments)] if before else []) + [("after", commit, proof, arguments)]
    if marked is not None:
        groups.append(("known-failing", parent, marked, list(marked_files)))
    trees = _Clones(repo_root)
    shown: dict[int, str] = {}  # the index of a run in rep.runs -> the file or test id its finding names
    try:
        for when, rev, source, items in groups:
            left_out = _left_out(repo_root, rev, source, roots, tid) if source is not None else []
            for item in items:
                arg = file_name(item) if form == "name" else item
                wt = trees.add(rev)
                try:
                    if source is not None:
                        _replace_roots(wt, source, roots, left_out)
                    code, seconds, timed_out, cannot_start = _execute(command + [arg], wt, timeout)
                finally:
                    _quiet_cleanup(lambda: trees.drop(wt))
                shown[len(rep.runs)] = item
                rep.runs.append(Run(rev, when, arg, code, seconds, timed_out, cannot_start))
    finally:
        _quiet_cleanup(trees.close)
    first = [r for r in rep.runs if r.when == "before"]
    then = [(i, r) for i, r in enumerate(rep.runs) if r.when == "after"]
    tagged = [(i, r) for i, r in enumerate(rep.runs) if r.when == "known-failing"]
    out = []
    for r in first:
        if r.timed_out:
            out.append(f"{rep.entry}: timed out after {timeout} s on {sha}^")
        elif r.cannot_start:
            out.append(f"{rep.entry}: {command[0]} cannot start on {sha}^")
    if before and all(r.passed for r in first):
        out.append(f"{rep.entry}: {rep.subject} passes on {sha}^; {sha} did not turn it green")
    for i, r in then:
        if r.timed_out:
            out.append(f"{rep.entry}: timed out after {timeout} s on {sha}")
        elif r.cannot_start:
            out.append(f"{rep.entry}: {command[0]} cannot start on {sha}")
        elif r.failed:
            out.append(f"{rep.entry}: {rep.subject} fails on {sha}: {shown.get(i, r.argument)}")
    for i, r in tagged:  # a known-failing run is a run on <sha>^ (AC-076.6, AC-078.8)
        if r.timed_out:
            out.append(f"{rep.entry}: timed out after {timeout} s on {sha}^")
        elif r.cannot_start:
            out.append(f"{rep.entry}: {command[0]} cannot start on {sha}^")
        elif r.failed:
            out.append(f"{rep.entry}: {rep.subject} known-failing fails on {sha}^: {shown.get(i, r.argument)}")
    rep.findings = out
    rep.outcome = "findings" if out else "holds"


def _trace_runs(repo_root: Path, rep: Replay, sha: str, commit: str, prd_dir: str, timeout: int) -> None:
    """AC-322.7 to AC-322.9: a trace run in a clone of <sha>^, then one in a clone of <sha>, each as committed; then the
    findings, those of the run on <sha>^ first (AC-078.8)."""
    before = _parent(repo_root, commit)
    argv = [sys.executable, str(TRACE_SCRIPT), prd_dir]
    printed: dict[str, list[str]] = {}
    trees = _Clones(repo_root)
    try:
        for when, rev in (("before", before), ("after", commit)):
            wt = trees.add(rev)
            try:
                with tempfile.TemporaryFile(dir=trees.folder) as out:
                    code, seconds, timed_out, cannot_start = _execute(argv, wt, timeout, out)
                    out.seek(0)
                    printed[when] = out.read().decode("utf-8", "replace").splitlines()
            finally:
                _quiet_cleanup(lambda: trees.drop(wt))
            rep.runs.append(Run(rev, when, prd_dir, code, seconds, timed_out, cannot_start))
    finally:
        _quiet_cleanup(trees.close)
    first, then = rep.runs
    found = []
    for r, at in ((first, f"{sha}^"), (then, sha)):
        if r.timed_out:
            found.append(f"{rep.entry}: timed out after {timeout} s on {at}")
        elif r.cannot_start:
            found.append(f"{rep.entry}: trace cannot start on {at}")
        if r is first and not any(STALE_CITATION in ln for ln in printed["before"]):
            found.append(f"{rep.entry}: trace finds no stale citation on {sha}^; {sha} did not turn it green")
        if r is then and r.failed:
            found += [f"{rep.entry}: trace fails on {sha}: {ln}" for ln in printed["after"]] \
                or [f"{rep.entry}: trace fails on {sha}: exit {r.exit}"]
    rep.findings = found
    rep.outcome = "findings" if found else "holds"


def _replay_line(prd: Prd, repo_root: Path, eid: str, line: str, timeout: int | None) -> Replay:
    """Replay a resolved entry's Resolution line: the checks of AC-078.7 in order, then the runs."""
    fmt2 = errors._format_2(prd)

    def form(pattern: re.Pattern, version: int) -> re.Match | None:
        """The line as this form, its PRD version a change number only on a format-2 PRD (FR-518)."""
        m = pattern.fullmatch(line)
        return m if m and (fmt2 or not errors.CH_VERSION.fullmatch(m.group(version))) else None

    fix, red, traced = form(errors._FIX, 2), RED_RUN.fullmatch(line), form(TRACE_FIX, 1)
    corrected = form(TEST_CORRECTION, 3)
    if form(errors._ENV, 2) or form(errors.CI_RUN, 1):  # a CI run is an environment run (AC-078.3)
        return Replay(eid, "skipped", reason="resolved by an environment run")
    if errors._NOT_A_DEFECT.fullmatch(line):
        return Replay(eid, "skipped", reason="resolved as not a defect")
    if not (fix or red or traced or corrected):
        return Replay(eid, "findings", findings=[f"{eid}: resolution is not one of the six forms"])
    if traced:  # FR-322: no level, so none of the level's checks (AC-078.7)
        rep = Replay(eid, "findings", subject="trace", sha=traced.group(2))
        commit, why = _commit_of(repo_root, rep.sha)
        if commit is None:
            rep.findings = [f"{eid}: {rep.sha} {why}"]
            return rep
        _trace_runs(repo_root, rep, rep.sha, commit, deploy.prd_rel(prd, repo_root),
                    DEFAULT_TIMEOUT if timeout is None else timeout)
        return rep
    if fix:
        subject, level, sha = fix.group(1), _FIX_LEVEL.match(line).group(1), fix.group(3)
    elif corrected:
        subject, level, sha = corrected.group(1), corrected.group(2), corrected.group(4)
    else:
        sha, subject, level = red.group(1), red.group(2), red.group(3)
    rep = Replay(eid, "findings", subject=subject, sha=sha, corrected=bool(corrected))
    if level not in prd.testing.levels:
        rep.findings = [f"{eid}: {level} is not a level of testing.md"]
        return rep
    if gate_of(prd, level) == "deploy":
        rep.outcome, rep.reason = "skipped", f"{level} is a deploy-gate level"
        return rep
    command = one_test_command(prd, level)
    if command is None:
        rep.outcome, rep.reason = "skipped", f"{level} has no One test command"
        return rep
    commit, why = _commit_of(repo_root, sha)
    if commit is None:
        rep.findings = [f"{eid}: {sha} {why}"]
        return rep
    if corrected:  # FR-508: its own checks (AC-508.10), then one run per cited file on <sha> as committed
        _correction(prd, repo_root, rep, commit, command, level, timeout)
        return rep
    proof, roots, arguments, form = None, [], [subject], "path"  # a red run passes its test id as given
    marked, marked_files, tid = None, [], subject
    if fix:
        roots = replay_roots(prd)
        resolving = _resolving_commit(prd, repo_root, eid, line)
        if not _cited_files(repo_root, resolving, roots, subject):
            rep.findings = [f"{eid}: {subject} is cited by no test in {resolving[:7]}"]
            return rep
        path = _proof_path(repo_root, commit, resolving)
        numbers = _numbers(prd, repo_root, path, eid)
        earlier = _earlier_tid(prd, repo_root, commit, roots, subject, numbers)
        if earlier is not None:  # AC-076.7 (E-192): the path ends before the first commit with a case of the T-id
            new = _Cases(repo_root, deploy.prd_rel(prd, repo_root), subject)
            path = path[:next((i for i, rev in enumerate(path) if new.at(rev) is not None), len(path))]
            tid = earlier
        proof = _proof_commit(prd, repo_root, path, resolving, roots, tid, numbers)
        arguments = _cited_files(repo_root, proof, roots, tid)
        form = argument_form(prd, level)  # FR-353
        marked, marked_files = _marked(repo_root, _parent(repo_root, commit), roots, tid, numbers)  # E-187
    _runs(repo_root, rep, sha, commit, command, arguments, _timeout(prd, level, timeout), proof, roots, form,
          marked, marked_files, tid=tid)
    return rep


def _correction(prd: Prd, repo_root: Path, rep: Replay, commit: str, command: list[str], level: str,
                timeout: int | None) -> None:
    """A test correction once AC-078.7's checks pass: AC-508.10's checks in order, the first that matches the one
    finding, with no run; else one run per cited file in the tree of <sha>, sorted by path, none on <sha>^ (AC-508.8)."""
    eid, tid, sha = rep.entry, rep.subject, rep.sha
    roots = replay_roots(prd)
    outside = next((p for p in changed_paths(repo_root, commit) if not _under(p, roots)), None)
    if outside is not None:
        rep.findings = [f"{eid}: {sha} changes {outside}, which lies under no test root"]
        return
    files = _root_blobs(repo_root, commit, roots)
    blobs = _blobs(repo_root, list(files.values()))
    texts = {p: blobs.get(b, b"").decode("utf-8", "replace") for p, b in files.items()}
    cited = sorted(p for p, text in texts.items() if tid in trace.cited_tids(text))
    if not cited:
        rep.findings = [f"{eid}: {tid} is cited by no test in {sha}"]
        return
    if any(m.groups() == (tid, eid) for text in texts.values() for _, m in trace._line_matches(text, trace.TAG)):
        rep.findings = [f"{eid}: {tid} is tagged known-failing on {eid} in {sha}"]
        return
    _runs(repo_root, rep, sha, commit, command, cited, _timeout(prd, level, timeout), None, roots,
          argument_form(prd, level), before=False)


def replay(prd: Prd, repo_root: Path, eid: str, timeout: int | None = None) -> Replay:
    """`prd error replay <prd_dir> <E-id>` (FR-076 to FR-079). Refused when <E-id> is not an entry (AC-078.1)."""
    e = prd.errors_ledger.get(eid)
    if e is None:
        raise Refused([f"{eid} is not an entry"])
    if e.open:
        return Replay(eid, "findings", findings=[f"{eid} is not resolved"])
    return _replay_line(prd, repo_root, eid, e.resolution, timeout)


def red_run_line(commit: str, test_id: str, level: str) -> str:
    return f"fixed in {commit}, red run {test_id} [{level}]"


def replay_red_run(prd: Prd, repo_root: Path, eid: str, commit: str, test_id: str, level: str,
                   timeout: int | None = None) -> Replay:
    """The replay (FR-077) of the line `resolve --red-run` would write, before it is written."""
    return _replay_line(prd, repo_root, eid, red_run_line(commit, test_id, level), timeout)


def covering_area(prd: Prd, prefix: str, path: str) -> str | None:
    """The first adopted row whose Boundary glob matches `path`; none for a path in the PRD folder or `.prd-toolkit/`."""
    if path == ".prd-toolkit" or path.startswith(".prd-toolkit/"):
        return None
    if prefix == "." or path == prefix or path.startswith(prefix + "/"):
        return None
    for row in prd.adoption or []:
        if row.state == "adopted" and any(trace.glob_re(g).match(path) for g in row.boundary):
            return row.area
    return None


def changed_paths(repo_root: Path, commit: str) -> list[str]:
    """`git diff --no-renames --name-only <sha>^ <sha>`, from the repository root, in its order."""
    out = _git(repo_root, "diff", "--no-renames", "--name-only", "-z", f"{commit}^", commit).stdout
    return [p for p in out.decode("utf-8", "surrogateescape").split("\0") if p]


def _first_covered(prd: Prd, repo_root: Path, prefix: str, sha: str) -> tuple[str, str] | None:
    commit, _why = _commit_of(repo_root, sha)
    if commit is None:
        return None
    for path in changed_paths(repo_root, commit):
        area = covering_area(prd, prefix, path)
        if area is not None:
            return path, area
    return None


def red_run_refusals(prd: Prd, repo_root: Path, entry: str, commit: str, test_id: str, level: str) -> list[str]:
    """Why `resolve --red-run` refuses, in AC-080.10's order after the flags; [] when it may write the line."""
    e = prd.errors_ledger.get(entry)
    if e is None:
        return [f"{entry} is not an entry"]
    if e.state == "resolved":
        return [f"{entry} is already resolved"]
    if e.state != "confirmed":
        return [f"{entry} is not confirmed"]
    if e.classification != "code bug":
        return [f"{entry} is classed {e.classification}; a red run resolves a code bug only"]
    if level not in prd.testing.levels:
        return [f"{level} is not a level of testing.md"]
    if gate_of(prd, level) == "deploy":
        return [f"{level} is a deploy-gate level"]
    if one_test_command(prd, level) is None:
        return [f"{level} has no One test command; add the One test column to testing.md Levels through /prd-toolkit:prd-change"]
    if re.search(r"\s", test_id) or test_id.startswith("-"):
        return ["the test id must hold no white space and must not start with -"]
    if prd.adoption is None:
        return ["the PRD has no adoption map, so every path is covered; resolve with a regression T-id"]
    covered = _first_covered(prd, repo_root, deploy.prd_rel(prd, repo_root), commit)
    if covered:
        return [f"{commit} changes {covered[0]}, which area {covered[1]} covers; resolve with a regression T-id"]
    rep = replay_red_run(prd, repo_root, entry, commit, test_id, level)
    return [] if rep.outcome == "holds" else list(rep.findings)


def write_red_run(prd: Prd, eid: str, commit: str, test_id: str, level: str) -> None:
    """Write `Resolution: fixed in <sha>, red run <test id> [<level>]` into the entry, every other line as it was."""
    text = errors._read(prd)
    errors._write(prd, errors._set(text, eid, "Resolution", red_run_line(commit, test_id, level)))


def check_red_run(prd: Prd, repo_root: Path, head: str, entry: ErrorEntry, prefix: str) -> list[str]:
    """`prd error check` on a red run added in its range, against the PRD at head, with no run (AC-081.1)."""
    m = RED_RUN.fullmatch(entry.resolution)
    sha, level = m.group(1), m.group(3)
    out = []
    if _git(repo_root, "merge-base", "--is-ancestor", sha + "^{commit}", head, check=False).returncode != 0:
        out.append(f"commit {sha} is not an ancestor of HEAD")
    if prd.adoption is None:
        out.append("the PRD has no adoption map, so every path is covered")
    else:
        covered = _first_covered(prd, repo_root, prefix, sha)
        if covered:
            out.append(f"commit {sha} changes {covered[0]}, which area {covered[1]} covers")
    if level not in prd.testing.levels:
        out.append(f"{level} is not a level of testing.md")
    return out


def trace_line(commit: str, version: str) -> str:
    return f"trace, PRD {version}, fixed in {commit}"


def trace_refusals(prd: Prd, repo_root: Path, entry: str, commit: str, version: str) -> list[str]:
    """Why `resolve --trace` refuses, in AC-322.6's order after the flags; [] when it may write the line."""
    e = prd.errors_ledger.get(entry)
    if e is None:
        return [f"{entry} is not an entry"]
    if e.state == "resolved":
        return [f"{entry} is already resolved"]
    if e.state != "confirmed":
        return [f"{entry} is not confirmed"]
    if e.classification != "code bug":
        return [f"{entry} is classed {e.classification}; a trace fix resolves a code bug only"]
    path = _first_outside_roots(repo_root, replay_roots(prd), commit)
    if path is not None:
        return [f"{commit} changes {path}, which lies under no test root; a trace fix changes tests only"]
    rep = _replay_line(prd, repo_root, entry, trace_line(commit, version), DEFAULT_TIMEOUT)
    return [] if rep.outcome == "holds" else list(rep.findings)


def _first_outside_roots(repo_root: Path, roots: list[str], sha: str) -> str | None:
    """The first path the commit `sha` names changes that lies under no test root; none when it names no one commit
    with a parent (AC-322.4, AC-322.11)."""
    commit, _why = _commit_of(repo_root, sha)
    if commit is None:
        return None
    return next((p for p in changed_paths(repo_root, commit) if not _under(p, roots)), None)


def write_trace(prd: Prd, eid: str, commit: str, version: str) -> None:
    """Write `Resolution: trace, PRD <X.Y.Z>, fixed in <sha>` into the entry, every other line as it was (AC-322.1)."""
    text = errors._read(prd)
    errors._write(prd, errors._set(text, eid, "Resolution", trace_line(commit, version)))


def check_trace(prd: Prd, repo_root: Path, head: str, entry: ErrorEntry, versions: set[str]) -> list[str]:
    """`prd error check` on a trace fix added in its range, against the PRD at head, with no run (AC-322.11)."""
    m = TRACE_FIX.fullmatch(entry.resolution)
    version, sha = m.group(1), m.group(2)
    out = [] if entry.classification == "code bug" else ["a trace fix resolves a code bug only"]
    if _git(repo_root, "merge-base", "--is-ancestor", sha + "^{commit}", head, check=False).returncode != 0:
        out.append(f"commit {sha} is not an ancestor of HEAD")
    out += errors._version_findings(prd, version, versions)
    path = _first_outside_roots(repo_root, replay_roots(prd), sha)
    if path is not None:
        out.append(f"commit {sha} changes {path}, which lies under no test root")
    return out


def correction_line(tid: str, level: str, version: str, commit: str) -> str:
    return f"{tid} [{level}], PRD {version}, test corrected in {commit}"


def correction_refusals(prd: Prd, repo_root: Path, entry: str, tid: str, commit: str, version: str) -> list[str]:
    """Why `resolve --test-correction` refuses, in AC-508.7's order after the flags; [] when it may write the line."""
    e = prd.errors_ledger.get(entry)
    if e is None:
        return [f"{entry} is not an entry"]
    if e.state == "resolved":
        return [f"{entry} is already resolved"]
    if e.state != "confirmed":
        return [f"{entry} is not confirmed"]
    if e.classification != "invalid requirement":
        return [f"{entry} is classed {e.classification}; a test correction resolves an invalid requirement only"]
    case = next((tc for tc in prd.test_cases if tc.id == tid), None)
    if case is None:
        return [f"{tid} has no test case"]
    level = case.data.get("level")
    if not level:
        return [f"{tid} has no level in its test case"]
    level = str(level)
    if level not in prd.testing.levels:
        return [f"{level} is not a level of testing.md"]
    if gate_of(prd, level) == "deploy":
        return [f"{level} is a deploy-gate level"]
    if one_test_command(prd, level) is None:
        return [f"{level} has no One test command; add the One test column to testing.md Levels through /prd-toolkit:prd-change"]
    path = _first_outside_roots(repo_root, replay_roots(prd), commit)
    if path is not None:
        return [f"{commit} changes {path}, which lies under no test root; a test correction changes tests only"]
    rep = _replay_line(prd, repo_root, entry, correction_line(tid, level, version, commit), None)
    return [] if rep.outcome == "holds" else list(rep.findings)


def write_correction(prd: Prd, eid: str, tid: str, level: str, version: str, commit: str) -> None:
    """Write `Resolution: <T-id> [<level>], PRD <X.Y.Z>, test corrected in <sha>` into the entry, every other line as it
    was (AC-508.1)."""
    text = errors._read(prd)
    errors._write(prd, errors._set(text, eid, "Resolution", correction_line(tid, level, version, commit)))


def check_correction(prd: Prd, repo_root: Path, head: str, entry: ErrorEntry, versions: set[str]) -> list[str]:
    """`prd error check` on a test correction added in its range, against the PRD at head, with no run (AC-508.13)."""
    m = TEST_CORRECTION.fullmatch(entry.resolution)
    tid, version, sha = m.group(1), m.group(3), m.group(4)
    out = [] if entry.classification == "invalid requirement" else ["a test correction resolves an invalid requirement only"]
    if tid not in {tc.id for tc in prd.test_cases}:
        out.append(f"{tid} has no test case")
    if _git(repo_root, "merge-base", "--is-ancestor", sha + "^{commit}", head, check=False).returncode != 0:
        out.append(f"commit {sha} is not an ancestor of HEAD")
    out += errors._version_findings(prd, version, versions)
    path = _first_outside_roots(repo_root, replay_roots(prd), sha)
    if path is not None:
        out.append(f"commit {sha} changes {path}, which lies under no test root")
    return out
