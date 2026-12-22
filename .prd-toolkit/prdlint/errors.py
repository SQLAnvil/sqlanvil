"""errors.md writes: each command replaces or inserts lines inside one entry and nothing else in the file moves."""
import dataclasses
import hashlib
import re
import subprocess
import tempfile
from datetime import date
from pathlib import Path

from . import deploy, errorreopen, trace
from .buildcheck import _resolve, _show
from .cardcontext import ENTRY_URL, well_formed
from .deploy import LEDGER_PLACEHOLDER, Refused
from .markdown import tables
from .model import CLASSES, ErrorEntry, Prd, _errors_ledger, _operations, load, repo_root as _repo_root

MAX_EVIDENCE = 20
ORDER = ("Detected", "Classification", "Reopened", "Confirmed", "Touches", "Evidence", "Explanation", "Diagnosis", "Resolution",
         "Recurrence of")
_FIELD = re.compile(r"^(" + "|".join(ORDER) + r"):")
_VERSION = re.compile(r"\d+\.\d+\.\d+")
_COMMIT = re.compile(r"[0-9a-f]{7,40}")
_TID = re.compile(r"T-\d{3}\.\d+")
_RUN = re.compile(r"[^\s,]+")
CH_VERSION = re.compile(r"CH-[0-9]{3,}")  # FR-518: a change number, the PRD version of a resolution on a format-2 PRD
_CH = r"|CH-[0-9]{3,}"  # the alternative each form's PRD version group takes (AC-518.3)


def version_usage(version: str, fmt2: bool, form: re.Pattern, got: str) -> str | None:
    """The usage error of a resolution's `--version`, or None: on a format-2 PRD it may also be a change number, and the
    line names both forms (AC-518.1, AC-518.2); on a format-1 PRD the form's own line, `got` its value as that line
    quotes it."""
    if form.fullmatch(version) or (fmt2 and CH_VERSION.fullmatch(version)):
        return None
    return f"version must be X.Y.Z or CH-nnn; got '{version}'" if fmt2 else f"version must be X.Y.Z; got {got}"


def _one(text: str) -> str:
    """Line breaks and runs of spaces collapse to single spaces."""
    return " ".join(text.split())


_OPENS_FENCE = re.compile(r"^\s*(```|~~~)")
_FENCE_FIX = "would open a code fence; drop it or put text before it"


def _no_fence(flag: str, value: str) -> None:
    """A value whose first characters open a code fence would end the ledger's parse; refuse it."""
    if _OPENS_FENCE.match(value):
        raise Refused([f"{flag} {_FENCE_FIX}"])


def _path(prd: Prd) -> Path:
    return prd.root / "errors.md"


def _read(prd: Prd) -> str:
    p = _path(prd)
    return p.read_text(encoding="utf-8") if p.is_file() else ""


def _entry(text: str, eid: str) -> ErrorEntry:
    e = _errors_ledger(text).get(eid)
    if e is None:
        raise Refused([f"{eid} is not an entry"])
    return e


def _set(text: str, eid: str, name: str, value: str) -> str:
    """Replace the entry's `name:` line, or insert it after the last earlier field in the canonical order."""
    e = _entry(text, eid)
    lines = text.split("\n")
    at = ORDER.index(name)
    last = e.line  # 1-based line to insert after; the heading when no earlier field exists
    n = e.line + 1
    while n <= e.end:
        m = _FIELD.match(lines[n - 1])
        if m:
            end = n
            if m.group(1) == "Evidence":
                while end < e.end and lines[end].startswith("  "):
                    end += 1
            if m.group(1) == name:
                lines[n - 1:end] = [f"{name}: {value}"]
                return "\n".join(lines)
            if ORDER.index(m.group(1)) < at:
                last = end
            n = end
        n += 1
    lines.insert(last, f"{name}: {value}")
    return "\n".join(lines)


def _write(prd: Prd, text: str) -> None:
    _path(prd).write_text(text, encoding="utf-8")


def _check_class(cls: str) -> None:
    if cls not in CLASSES or cls == "unclassified":
        raise ValueError(f"class must be one of {', '.join(c for c in CLASSES if c != 'unclassified')}; got {cls!r}")


def parse_touches(raw: str) -> list[str]:
    """`--touches` as a list: [] for none given, ["-"] for "none", else the IDs; "-" with IDs is refused."""
    items = [t.strip() for t in raw.split(",") if t.strip()]
    if "-" in items and items != ["-"]:
        raise Refused(["Touches: - cannot be combined with IDs"])
    return items


def _format_2(prd: Prd) -> bool:
    from . import change  # imported here: change.py pulls in sqlglot, which status and the lint rules need not load

    return change.format_2(prd)


def _claim_eid(prd: Prd, today: date) -> str:
    """AC-343.9 and AC-343.10: the E-id `prd change ids claim <prd_dir> E` claims, with no title or other note; a refused
    claim is this command's refusal, with errors.md left as it was."""
    from . import change

    try:
        return change.claim(change.repo_root(prd.root), prd, ["E"], today.isoformat())[0]
    except change.ChangeError as e:
        raise Refused([str(e)]) from None


def new(prd: Prd, title: str, source: str, touches: list[str], evidence: list[str], today: date, url: str | None = None) -> str:
    title, source = _one(title), _one(source)
    if not title or not source:
        raise ValueError("a title and a source are required")
    _no_fence("--title", title)
    if url is not None and not well_formed(url):  # FR-064: `-` is no address for new
        raise Refused([ENTRY_URL])
    reasons = []
    known = {b.id for b in prd.blocks}
    unknown = [t for t in touches if t != "-" and t not in known]
    if unknown:
        reasons.append(f"Touches: {', '.join(unknown)} {'is' if len(unknown) == 1 else 'are'} not defined in the PRD")
    evidence = [ln.rstrip() for ln in evidence]
    while evidence and not evidence[0]:  # AC-343.4: the empty lines at the file's start go too (E-123)
        evidence.pop(0)
    while evidence and not evidence[-1]:
        evidence.pop()
    if len(evidence) > MAX_EVIDENCE:
        reasons.append(f"Evidence: is {len(evidence)} lines; at most {MAX_EVIDENCE}")
    reasons += [f"Evidence: line {n} {_FENCE_FIX}" for n, ln in enumerate(evidence, 1) if _OPENS_FENCE.match(ln)]
    if reasons:
        raise Refused(reasons)
    text = _read(prd)
    ledger = _errors_ledger(text)
    eid = _claim_eid(prd, today) if _format_2(prd) else "E-%03d" % (max((int(i[2:]) for i in ledger), default=0) + 1)
    block = [f"### {eid} {title}", f"Detected: {today.isoformat()}, {source}", "Classification: unclassified"]
    if touches:
        block.append("Touches: " + ", ".join(touches))
    if url is not None:
        block.append(f"URL: {url}")  # after Touches:, or after Classification: with no Touches:
    if evidence:
        block.append("Evidence: " + evidence[0])
        block += ["  " + ln for ln in evidence[1:]]
    block += ["Diagnosis: -", "Resolution: -", "Recurrence of: -"]
    entry = "\n".join(block)
    lines = text.split("\n")
    if not ledger and LEDGER_PLACEHOLDER in (ln.strip() for ln in lines):
        out = "\n".join(entry if ln.strip() == LEDGER_PLACEHOLDER else ln for ln in lines)
    elif text.strip():
        out = text.rstrip("\n") + "\n\n" + entry + "\n"
    else:
        out = "# Error ledger\n\n" + entry + "\n"
    _write(prd, out)
    return eid


def set_url(prd: Prd, eid: str, address: str) -> None:
    """FR-064: write the entry's `URL:` line, or remove it for `-`; every other line of errors.md stays as it was."""
    if address != "-" and not well_formed(address):
        raise Refused([ENTRY_URL])
    text = _read(prd)
    e = _entry(text, eid)
    lines = text.split("\n")
    if address == "-":
        if not e.url_line:
            return  # no URL: line: errors.md is left byte for byte as it was
        del lines[e.url_line - 1]
    elif e.url_line:
        lines[e.url_line - 1] = f"URL: {address}"
    else:
        after = max(e.detected_line, e.classification_line, e.confirmed_line, e.touches_line) or e.line
        lines.insert(after, f"URL: {address}")
    _write(prd, "\n".join(lines))


def propose(prd: Prd, eid: str, cls: str, diagnosis: str, recurrence: str | None, touches: list[str] | None = None,
            explanation: str | None = None) -> None:
    if cls != "unclassified":  # AC-253.4: propose takes unclassified, for an entry that did not reproduce
        _check_class(cls)
    diagnosis = _one(diagnosis)
    if not diagnosis:
        raise ValueError("a diagnosis is required")
    _no_fence("--diagnosis", diagnosis)
    if explanation is not None:  # AC-253.3
        explanation = _one(explanation)
        if not explanation:
            raise ValueError("the explanation is empty")
        _no_fence("--explanation", explanation)
    text = _read(prd)
    e = _entry(text, eid)
    if e.state in ("confirmed", "resolved"):
        raise Refused([f"{eid} is {e.state}; its class is settled" if e.state == "confirmed" else f"{eid} is resolved"])
    if recurrence is not None and recurrence not in _errors_ledger(text):
        raise Refused([f"Recurrence of: {recurrence} is not an entry"])
    unknown = [t for t in touches or [] if t != "-" and t not in {b.id for b in prd.blocks}]
    if unknown:
        raise Refused([f"Touches: {', '.join(unknown)} {'is' if len(unknown) == 1 else 'are'} not defined in the PRD"])
    text = _set(text, eid, "Classification", cls)
    if touches:
        text = _set(text, eid, "Touches", ", ".join(touches))
    text = _set(text, eid, "Diagnosis", diagnosis)
    if explanation is not None:
        text = _explain(text, eid, explanation)
    if recurrence is not None:
        text = _set(text, eid, "Recurrence of", recurrence)
    _write(prd, text)


def _explain(text: str, eid: str, explanation: str) -> str:
    """AC-253.1: `Explanation: <x>` in place of the entry's line that starts with `Explanation:`, else directly before its
    `Diagnosis:` line."""
    e = _entry(text, eid)
    lines = text.split("\n")
    span = range(e.line, e.end)  # 0-based indexes of the lines after the heading
    at = next((i for i in span if lines[i].startswith("Explanation:")), None)
    if at is not None:
        lines[at] = f"Explanation: {explanation}"
    else:
        lines.insert(next(i for i in span if lines[i].startswith("Diagnosis:")), f"Explanation: {explanation}")
    return "\n".join(lines)


def confirm(prd: Prd, eid: str, reply: str, today: date, cls: str | None = None) -> None:
    reply = _one(reply)
    if not reply:
        raise ValueError("the reply is empty")
    _no_fence("--reply", reply)
    if cls is not None:
        _check_class(cls)
    text = _read(prd)
    e = _entry(text, eid)
    if e.state == "resolved":
        raise Refused([f"{eid} is resolved"])
    if e.state == "unclassified":
        raise Refused([f"{eid} is unclassified; propose a class first"])
    if e.state == "confirmed":
        raise Refused([f"{eid} is already confirmed"])
    if cls is not None:
        text = _set(text, eid, "Classification", cls)
    value = f'{today.isoformat()}, "{reply}"'
    e = _entry(text, eid)
    if e.reopened and e.confirmed_raw is None:  # AC-251.6: directly after the entry's last Reopened: line
        lines = text.split("\n")
        lines.insert(e.reopened[-1][1], f"Confirmed: {value}")
        _write(prd, "\n".join(lines))
        return
    _write(prd, _set(text, eid, "Confirmed", value))


def resolve(prd: Prd, eid: str, *, t: str | None, level: str | None, version: str, commit: str | None,
            run: str | None, not_a_defect: str | None) -> None:
    if not_a_defect is not None:
        if any((t, level, commit, run)) or version:
            raise ValueError("--not-a-defect stands alone")
        why = _one(not_a_defect)
        if not why:
            raise ValueError("say why it is not a defect")
        _no_fence("--not-a-defect", why)
        value = f"not a defect: {why}"
    else:
        resolve_usage(t=t, version=version or "", commit=commit, run=run, fmt2=_format_2(prd))
        if run is not None:
            value = f"{t or '-'}, PRD {version}, run {run}"
        else:
            if not level:
                raise ValueError("a fix needs a T-id, its level and a commit")
            value = f"{t} [{level}], PRD {version}, fixed in {commit}"
    text = _read(prd)
    e = _entry(text, eid)
    if e.state == "resolved":
        raise Refused([f"{eid} is already resolved"])
    if e.state != "confirmed":
        raise Refused([f"{eid} is not confirmed"])
    if run is not None and _by_hand(prd, run):  # AC-347.6 (E-213)
        raise Refused([f"run {run} {BY_HAND}"])
    _write(prd, _set(text, eid, "Resolution", value))


BY_HAND = "is a by-hand record, which resolves no entry"


def _header(recs: list) -> dict:
    """A deploy run log's header record; empty when the log holds none."""
    return next((r for r in recs if isinstance(r, dict) and r.get("kind") == "header"), {})


def _by_hand(prd: Prd, run_id: str) -> bool:
    """AC-347.6: the run's deploy log, in the folder AC-081.3 gives, is a by-hand record (its header has `by` `hand`). A
    run with no log, or a log whose header cannot be read, is not one."""
    try:
        recs = deploy.read_log(_repo_root(prd.root), run_id)
    except (OSError, ValueError, RuntimeError):  # RuntimeError: no git, so no log folder
        return False
    return _header(recs).get("by") == "hand"


def resolve_usage(*, t: str | None, version: str, commit: str | None, run: str | None, fmt2: bool = False) -> None:
    """AC-347.3: the usage errors of a T-id or run resolution, the first that applies, raised as ValueError before
    anything looks up the T-id's test case (E-122); on a format-2 PRD the version may be a change number (AC-518.2)."""
    bad = version_usage(version, fmt2, _VERSION, repr(version))
    if bad:
        raise ValueError(bad)
    if t is not None and not _TID.fullmatch(t):
        raise ValueError(f"not a T-id: {t!r}")
    if run is not None:
        if commit is not None:
            raise ValueError("--run takes a run id and no commit")
        if not _RUN.fullmatch(run):  # E-125: the run id's own form, named as such
            raise ValueError(f"--run takes one run id with no white space and no comma; got '{run}'")
        return
    if not t or not commit:
        raise ValueError("a fix needs a T-id, its level and a commit")
    if not _COMMIT.fullmatch(commit):
        raise ValueError(f"commit must be 7 to 40 lowercase hex digits; got {commit!r}")


def resolve_ci_run(prd: Prd, eid: str, url: str, version: str) -> None:
    """`resolve --ci-run <url> --version <X.Y.Z>` (AC-081.6, AC-081.8), once its flags passed AC-081.7: write
    `Resolution: -, PRD <X.Y.Z>, CI run <url>` on a confirmed environment or standard entry, with no run."""
    text = _read(prd)
    e = _entry(text, eid)
    if e.state == "resolved":
        raise Refused([f"{eid} is already resolved"])
    if e.state != "confirmed":
        raise Refused([f"{eid} is not confirmed"])
    if e.classification not in CI_CLASSES:
        raise Refused([f"{eid} is classed {e.classification}; a CI run resolves an environment or standard entry only"])
    _write(prd, _set(text, eid, "Resolution", f"-, PRD {version}, CI run {url}"))


def entry_lines(prd: Prd, eid: str) -> list[str]:
    text = _read(prd)
    e = _entry(text, eid)
    out = text.split("\n")[e.line - 1:e.end]
    while out and not out[-1].strip():
        out.pop()
    return out


def summary(e: ErrorEntry) -> str:
    """`confirmed code bug`, or just `unclassified`: the state, then the class when it adds something."""
    cls = e.classification
    return e.state if cls in ("", e.state) else f"{e.state} {cls}"


def list_lines(prd: Prd, open_only: bool) -> list[str]:
    return [f"{e.id} {summary(e)} {', '.join(t for t, _ in e.touches) or '-'} {e.title}".rstrip()
            for e in _errors_ledger(_read(prd)).values() if e.open or not open_only]


_FIX = re.compile(r"(T-\d{3}\.\d+) \[[^\]\s][^\]]*\], PRD (\d+\.\d+\.\d+" + _CH + r"), fixed in ([0-9a-f]{7,40})")
_ENV = re.compile(r"(T-\d{3}\.\d+|-), PRD (\d+\.\d+\.\d+" + _CH + r"), run (\S+)")
_NOT_A_DEFECT = re.compile(r"not a defect: \S.*")
CI_URL = re.compile(r"https?://\S*")  # FR-081: the address of a forge CI run
CI_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")
CI_RUN = re.compile(r"-, PRD ([0-9]+\.[0-9]+\.[0-9]+" + _CH + r"), CI run (https?://\S*)")  # an environment run (E-075)
CI_CLASSES = ("environment", "standard")
_RANGE = re.compile(r"^([^.\s][^\s]*?)\.\.([^.\s][^\s]*)$")
_STEP = re.compile(r"\bstep\s+(\d+)\b")
_TOKEN = re.compile(r"[0-9A-Za-z][0-9A-Za-z._-]*")


def _ver(v: str) -> tuple[int, ...]:
    return tuple(int(x) for x in v.split("."))


def _structure(prev: dict[str, ErrorEntry], cur: dict[str, ErrorEntry]) -> list[tuple[str, str]]:
    """What one write did to the ledger besides adding entries and filling in lines: (E-id, finding)."""
    out: list[tuple[str, str]] = []
    added = [e for i, e in cur.items() if i not in prev]
    for eid, e in prev.items():
        if eid not in cur:
            twin = next((a for a in added if a.title == e.title), None)
            out.append((eid, f"renumbered to {twin.id}" if twin else "deleted"))
    common = [i for i in cur if i in prev]
    before = {i: n for n, i in enumerate(prev)}
    for n, x in enumerate(common):
        later = next((y for y in common[n + 1:] if before[y] < before[x]), None)
        if later:
            out.append((x, f"moved before {later}"))
    for eid in common:
        a, b = prev[eid], cur[eid]
        if a.detected != b.detected:
            out.append((eid, "Detected: changed"))
        reopen, reopened = errorreopen.findings(a, b)  # FR-252
        if a.confirmed_raw is not None:
            if a.classification != b.classification:
                out.append((eid, "Classification: changed after Confirmed:"))
            if a.confirmed_raw != b.confirmed_raw and not reopen:
                out.append((eid, "Confirmed: changed"))
        out += [(eid, f) for f in reopened]
    return out


def _resolution(prd: Prd, repo_root: Path, head: str, e: ErrorEntry, cited: dict, tagged: dict, versions: set[str],
                prefix: str) -> list[str]:
    """Findings on a resolution added in the range, judged against the PRD at head; a run, against the runbook it ran."""
    from . import errorreplay  # FR-081: the red run is the error-replay area's

    text = e.resolution
    fix, env, nad = _FIX.fullmatch(text), _ENV.fullmatch(text), _NOT_A_DEFECT.fullmatch(text)
    if errorreplay.RED_RUN.fullmatch(text):
        return errorreplay.check_red_run(prd, repo_root, head, e, prefix)
    ci = CI_RUN.fullmatch(text)
    if ci:  # AC-081.9: its class, then its version; no run, and no deploy run log read
        found = [] if e.classification in CI_CLASSES else ["a CI run resolves an environment or standard entry only"]
        return found + _version_findings(prd, ci.group(1), versions)
    if errorreplay.TRACE_FIX.fullmatch(text):  # AC-322.11: no run
        return errorreplay.check_trace(prd, repo_root, head, e, versions)
    if errorreplay.TEST_CORRECTION.fullmatch(text):  # AC-508.13: no run
        return errorreplay.check_correction(prd, repo_root, head, e, versions)
    if not (fix or env or nad):
        return ["resolution is not one of the six forms"]
    out: list[str] = []
    if nad:
        return out
    tid, version = (fix or env).group(1), (fix or env).group(2)
    if tid != "-":
        cases = {tc.id: tc for tc in prd.test_cases}
        if tid not in cases:
            out.append(f"{tid} has no test case")
        else:
            if tid not in cited:
                out.append(f"{tid} is cited by no test")
            if cases[tid].data.get("known-failing") == e.id or (tid, e.id) in tagged:
                out.append(f"{tid} is still known-failing on {e.id}")
    out += _version_findings(prd, version, versions)
    if fix:
        commit = fix.group(3)
        ok = subprocess.run(["git", "merge-base", "--is-ancestor", commit + "^{commit}", head], cwd=repo_root,
                            capture_output=True, timeout=60).returncode == 0
        if not ok:
            out.append(f"commit {commit} is not an ancestor of HEAD")
    else:
        out += _run_finished(prd, repo_root, head, prefix, e, env.group(3))
    return out


def _version_findings(prd: Prd, version: str, versions: set[str]) -> list[str]:
    """A resolution's PRD version against the PRD at head: above its version, else without a section 14 row; a change
    number only without a row whose Change no. cell holds it (AC-518.3), since `versions` holds those too."""
    if CH_VERSION.fullmatch(version):
        return [] if version in versions else [f"PRD {version} has no changelog row"]
    head_version = prd.frontmatter.get("version", "")
    if re.fullmatch(r"\d+\.\d+\.\d+", head_version) and _ver(version) > _ver(head_version):
        return [f"PRD {version} is above the PRD version {head_version}"]
    if version not in versions:
        return [f"PRD {version} has no changelog row"]
    return []


_RUN_NAME = re.compile(r"\d{8}T\d{6}Z-[0-9A-Za-z._-]*[0-9A-Za-z_-]")


def _failed_env(prd: Prd, recs: list[dict], step: int | None) -> str | None:
    """The environment a run failed on: the step `Detected:` names, else the run's failing (or unfinished) step."""
    if step is None:
        rec = next((r for r in recs if r.get("kind") == "step" and r.get("result") == "fail"), None) \
            or next(iter(deploy.unfinished_starts(recs)), None)
        step = rec.get("step") if rec else None
    return next((s.env for s in prd.operations.steps if s.number == step), None)


_RUNBOOK = ("operations.md", "testing.md")
_BATCH = 64  # commits whose runbook one `git cat-file --batch` reads


def runbook_digest(files: dict[str, bytes]) -> str:
    """AC-351.5 (the digest AC-401.3 describes): the lowercase SHA-256 hex digest of, for operations.md and then
    testing.md, the bare name, a NUL, the length in decimal ASCII digits, a NUL and the bytes, a missing file empty."""
    h = hashlib.sha256()
    for name in _RUNBOOK:
        data = files.get(name, b"")
        h.update(name.encode() + b"\0" + str(len(data)).encode() + b"\0" + data)
    return h.hexdigest()


def _runbook_files(repo_root: Path, revs: list[str], prefix: str) -> dict[str, dict[str, bytes]]:
    """Each commit's operations.md and testing.md of the PRD folder, a file missing from its tree read as empty."""
    want = [(rev, name, f"{rev}:{name if prefix == '.' else f'{prefix}/{name}'}") for rev in revs for name in _RUNBOOK]
    got: dict[str, dict[str, bytes]] = {rev: {} for rev in revs}
    if not want:
        return got
    proc = subprocess.run(["git", "cat-file", "--batch=%(objectsize)"], input="".join(w + "\n" for _, _, w in want).encode(),
                          cwd=repo_root, capture_output=True, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(f"git cat-file --batch failed: {(proc.stderr.decode('utf-8', 'replace').strip().splitlines() or ['no output'])[0]}")
    out, at = proc.stdout, 0
    for rev, name, _ in want:
        nl = out.index(b"\n", at)
        line, at = out[at:nl], nl + 1
        if line.isdigit():  # else `<object> missing`: the file is not in that tree
            size = int(line)
            got[rev][name] = out[at:at + size]
            at += size + 1
    return got


def _commit(repo_root: Path, rev: str) -> str | None:
    """The commit `rev` names in the repository, or None."""
    p = subprocess.run(["git", "rev-parse", "--verify", "--quiet", "--end-of-options", f"{rev}^{{commit}}"], cwd=repo_root,
                       capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    return p.stdout.strip() if p.returncode == 0 and rev else None


def _ran(prd: Prd, repo_root: Path, head: str, prefix: str, recs: list) -> Prd | None:
    """AC-351.5: the PRD at head with the runbook the run ran in place of its own, or None when the run's header names a
    runbook that no commit in the history of head holds. That runbook is the one in the tree of the commit the header
    names as `head`, when that commit is in the repository and the header has no `runbook` or the files give its digest;
    else the first commit `git log` lists for the two files from head whose files give the digest. A header with
    neither `head` nor `runbook` takes head's runbook."""
    header = _header(recs)
    named, digest = header.get("head"), header.get("runbook")
    if named is None and digest is None:
        return prd
    found = None
    sha = _commit(repo_root, named) if isinstance(named, str) else None
    if sha:
        files = _runbook_files(repo_root, [sha], prefix)[sha]
        if digest is None or runbook_digest(files) == digest:
            found = files
    if found is None and digest is not None:
        paths = [name if prefix == "." else f"{prefix}/{name}" for name in _RUNBOOK]
        revs = deploy._git(repo_root, "log", "--format=%H", head, "--", *paths).split()
        for i in range(0, len(revs), _BATCH):
            files_at = _runbook_files(repo_root, revs[i:i + _BATCH], prefix)
            found = next((files_at[r] for r in revs[i:i + _BATCH] if runbook_digest(files_at[r]) == digest), None)
            if found is not None:
                break
    if found is None:
        return None
    text = found["operations.md"].decode("utf-8", "replace") if "operations.md" in found else ""
    return dataclasses.replace(prd, operations=_operations(text.replace("\r\n", "\n").replace("\r", "\n")))


def _no_runbook(run_id: str) -> str:
    return f"no commit in the history of HEAD holds the runbook run {run_id} ran"


def _run_finished(prd: Prd, repo_root: Path, head: str, prefix: str, e: ErrorEntry, run_id: str) -> list[str]:
    """A `run R` resolution: R has a log, and it shows the environment of the entry's failed run finished (or, when
    `Detected:` names no run, every environment R's own plan covered), each run read against the runbook it ran
    (AC-351.5); a by-hand record resolves nothing (AC-351.6)."""
    logs = deploy.log_dir(repo_root)
    try:
        recs = deploy.read_log(repo_root, run_id)
    except (OSError, ValueError):
        return [f"run {run_id} has no log in {logs}"]
    if _header(recs).get("by") == "hand":  # AC-351.6: and no runbook read for it
        return [f"run {run_id} {BY_HAND}"]
    step = _STEP.search(e.detected)
    failed = next((m.group(0) for m in _TOKEN.finditer(e.detected) if _RUN_NAME.fullmatch(m.group(0).rstrip("."))), None)
    if failed is None:
        ran = _ran(prd, repo_root, head, prefix, recs)
        if ran is None:
            return [_no_runbook(run_id)]
        try:
            plan = deploy.plan_steps(ran, _header(recs).get("until"))
        except ValueError:
            plan = list(ran.operations.steps)
        envs = list(dict.fromkeys(s.env for s in plan if s.env))
    else:
        failed = failed.rstrip(".")
        try:
            frecs = deploy.read_log(repo_root, failed)
        except (OSError, ValueError):
            return [f"the failed run {failed} named in Detected: has no log in {logs}"]
        failed_ran = _ran(prd, repo_root, head, prefix, frecs)
        ran = _ran(prd, repo_root, head, prefix, recs)
        if failed_ran is None:  # the failed run's environment is unknown, so its line is not printed
            return list(dict.fromkeys([_no_runbook(failed)] + ([_no_runbook(run_id)] if ran is None else [])))
        env = _failed_env(failed_ran, frecs, int(step.group(1)) if step else None)
        if env is None:
            return []
        if ran is None:
            return [_no_runbook(run_id)]
        envs = [env]
    finished = deploy.finished_envs(recs, ran)
    return [f"run {run_id} did not finish {env}" for env in envs if env not in finished]


def _changelog_versions(prd: Prd) -> set[str]:
    """The section 14 table's Version cells, and the change numbers its Change no. cells hold (AC-518.3): none when the
    table has no Change no. column, as on a format-1 PRD, and a change number only from that column."""
    from .change import CHANGE_NO, change_number  # imported here: change.py pulls in sqlglot

    for s in prd.sections:
        if s.title.strip().lower() == "changelog":
            ts = tables(s.body)
            if not ts:
                return set()
            out = {v for r in ts[0].rows if not CH_VERSION.fullmatch(v := r.cells[0].strip())}
            names = [h.strip() for h in ts[0].header]
            if CHANGE_NO in names:
                col = names.index(CHANGE_NO)
                out |= {n for r in ts[0].rows if col < len(r.cells) and (n := change_number(r.cells[col]))}
            return out
    return set()


def _head_citations(prd: Prd, repo_root: Path, head: str) -> tuple[dict, dict]:
    """AC-351.3: the T-ids cited, and the (T-id, E-id) pairs tagged known-failing, by the files under a test root in
    the tree of `head`, each a key; the working tree is never read for them (E-121)."""
    from . import errorreplay  # the test roots, and the files under them in a commit, are the error-replay area's

    files = errorreplay._root_blobs(repo_root, head, errorreplay.replay_roots(prd))
    cited: dict[str, None] = {}
    tagged: dict[tuple[str, str], None] = {}
    for raw in errorreplay._blobs(repo_root, list(files.values())).values():
        text = raw.decode("utf-8", "replace")
        cited.update(dict.fromkeys(trace.cited_tids(text)))
        tagged.update(dict.fromkeys((m.group(1), m.group(2)) for _, m in trace._line_matches(text, trace.TAG)))
    return cited, tagged


def check_findings(prd: Prd, repo_root: Path, rng: str) -> list[str]:
    """Findings for every change to errors.md in `base..head`, each `errors.md: E-nnn: <finding>`.

    BadRange for a bad range. Structure is judged write by write, the code-commit gate against errors.md at each
    commit, a resolution added in the range against the PRD at head."""
    m = _RANGE.match(rng)
    if not m or "..." in rng:
        raise trace.BadRange(f"bad range {rng}: expected <base>..<head>")
    base, head = _resolve(repo_root, rng, m.group(1)), _resolve(repo_root, rng, m.group(2))
    prefix = deploy.prd_rel(prd, repo_root)
    rel = "errors.md" if prefix == "." else f"{prefix}/errors.md"
    commits = [ln.split() for ln in deploy._git(repo_root, "rev-list", "--parents", "--reverse", "--end-of-options", f"{base}..{head}").splitlines()]
    shas = [c[0] for c in commits]

    cache: dict[str, dict[str, ErrorEntry]] = {}

    def ledger_at(rev: str) -> dict[str, ErrorEntry]:
        text = _show(repo_root, rev, rel)
        if text not in cache:
            cache[text] = _errors_ledger(text)
        return cache[text]

    def checked(e: ErrorEntry) -> tuple:
        """An entry's checked lines: what AC-349.3, AC-349.4 and FR-252 compare."""
        return e.detected, e.classification, e.confirmed_raw, [raw for raw, _ in e.reopened]

    bases: dict[tuple[str, str], list[str]] = {}

    def merge_bases(one: str, other: str) -> list[str]:
        if (one, other) not in bases:
            proc = subprocess.run(["git", "merge-base", "--all", one, other], cwd=repo_root, capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", timeout=60)
            if proc.returncode not in (0, 1):  # 1: the two have no merge base
                raise RuntimeError(f"git merge-base --all {one} {other} failed: {(proc.stderr.strip().splitlines() or ['no output'])[0]}")
            bases[one, other] = proc.stdout.split()
        return bases[one, other]

    def taken(cur: dict[str, ErrorEntry], parent: str, parents: list[str]) -> dict[str, ErrorEntry]:
        """AC-349.5: the entries a merge takes from another parent, where `parent` holds them as every merge base of the
        two does. Each commit that changed one was compared with its own parent, so the merge is no second write."""
        prev = ledger_at(parent)
        took: dict[str, ErrorEntry] = {}
        for other in parents:
            if other == parent:
                continue
            theirs = ledger_at(other)
            ids = [i for i, e in cur.items() if i in prev and i in theirs and i not in took
                   and checked(e) == checked(theirs[i]) and checked(e) != checked(prev[i])]
            olds = [ledger_at(b) for b in merge_bases(parent, other)] if ids else []  # no merge base: nothing is left out
            took |= {i: cur[i] for i in ids if olds and all(i in old and checked(old[i]) == checked(prev[i]) for old in olds)}
        return took

    out: list[tuple[str, str]] = []
    for sha, *parents in commits:
        cur = ledger_at(sha)
        for parent in parents:  # a merge is compared with each parent
            prev = ledger_at(parent)
            if cur is not prev:
                # an entry the merge takes from another parent stands for itself: no finding on its checked lines
                out += _structure(prev | taken(cur, parent, parents), cur)

    is_code = trace.outside_prd(prd, repo_root)
    for sha in shas:
        files = [f for f in deploy._git(repo_root, "diff-tree", "-m", "--no-commit-id", "--name-only", "-r", "-z", "--root", sha).split("\0") if f]
        if not any(is_code(f) for f in files):
            continue
        body = deploy._git(repo_root, "log", "-1", "--format=%B", sha)
        cited = [r.strip() for m_ in trace._REFS.finditer(body) for r in m_.group(1).split(",")]
        for eid in dict.fromkeys(r for r in cited if trace._ERR_ID.fullmatch(r)):
            e = ledger_at(sha).get(eid)
            if e is None or e.confirmed_raw is None:
                out.append((eid, f"commit {sha[:8]} changes code and cites {eid}, which was not confirmed at that commit"))

    start, end = ledger_at(base), ledger_at(head)
    new = [e for i, e in end.items() if not e.open and (i not in start or start[i].resolution != e.resolution)]
    if new:
        with tempfile.TemporaryDirectory(prefix="prd-error-check-") as tmp:
            try:
                h_prd = load(deploy._tree(repo_root, head, prefix, Path(tmp)))
            except Exception as ex:
                raise trace.BadRange(f"cannot load the PRD at {head[:7]}: {ex}") from None
            cited, tagged = _head_citations(prd, repo_root, head)
            versions = _changelog_versions(h_prd)
            for e in new:
                if e.confirmed_raw is None:
                    out.append((e.id, "resolved without Confirmed:"))
                out += [(e.id, f) for f in _resolution(h_prd, repo_root, head, e, cited, tagged, versions, prefix)]
    return list(dict.fromkeys(f"errors.md: {eid}: {f}" for eid, f in out))
