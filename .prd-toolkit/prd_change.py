#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml>=6.0", "sqlglot>=25", "openapi-spec-validator>=0.7"]
# ///
"""The change bookkeeping of a PRD: next IDs, the digest, the version bump, and on a format-2 PRD landing, the range
check and the move to format 2. Exit 0 done, 1 refused (or check findings), 2 usage, dependency or internal error."""
import argparse
import dataclasses
import datetime
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from prdlint import deps  # noqa: E402

for _module, _package in (("yaml", "pyyaml"), ("sqlglot", "sqlglot"), ("openapi_spec_validator", "openapi-spec-validator")):
    deps.require(_module, _package)

from prdlint import change, interface, model  # noqa: E402


def _flags(parser: argparse.ArgumentParser, leaf: bool) -> None:
    """--json and --interface on the top parser and each leaf; a leaf that does not see them leaves the top value alone."""
    interface.add_flags(parser)
    if leaf:
        for a in parser._actions:
            if a.dest in ("json", "interface"):
                a.default = argparse.SUPPRESS


def _build() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="prd_change.py", description="The change bookkeeping of a PRD.")
    _flags(parser, leaf=False)
    sub = parser.add_subparsers(dest="cmd")
    ids = sub.add_parser("ids", help="work with requirement IDs")
    ids_sub = ids.add_subparsers(dest="ids_cmd")
    nxt = ids_sub.add_parser("next", help="print the next free ID of a kind")
    nxt.add_argument("prd_dir")
    nxt.add_argument("kind", help="FR, NFR, UJ, S, P, AC-<nnn> or T-<nnn>; on a format-2 PRD also A, CS or E, claimed")
    _flags(nxt, leaf=True)
    clm = ids_sub.add_parser("claim", help="claim IDs on the ID ledger of a format-2 PRD")
    clm.add_argument("prd_dir")
    clm.add_argument("kinds", nargs="+", metavar="kind", help="FR, NFR, UJ, S, P, A, CS, E, AC-<nnn> or T-<nnn>")
    _flags(clm, leaf=True)
    dig = sub.add_parser("digest", help="print the SHA-256 digest of the PRD folder")
    dig.add_argument("prd_dir")
    _flags(dig, leaf=True)
    bmp = sub.add_parser("bump", help="propose patch, minor or major from the diff against a ref")
    bmp.add_argument("prd_dir")
    bmp.add_argument("--base", required=True, help="the git ref the PRD folder is compared with")
    _flags(bmp, leaf=True)
    rec = sub.add_parser("record", help="write the version, the changelog row and the index rows for a change")
    rec.add_argument("prd_dir")
    rec.add_argument("--base", required=True, help="the git ref the PRD folder is compared with")
    rec.add_argument("--bump", required=True, choices=change.RECORD_LEVELS, help="the version level")
    rec.add_argument("--change", required=True, help="the changelog text")
    rec.add_argument("--renumbered", action="append", default=[], metavar="<old>=<new>",
                     help="a block this change renumbered from <old> to <new>, noted in the row's IDs cell; repeatable")
    _flags(rec, leaf=True)
    pck = sub.add_parser("pack", help="move every line naming a pack to a new version and record it as a patch")
    pck.add_argument("prd_dir")
    pck.add_argument("name", help="the pack's name")
    pck.add_argument("version", help="the version to move to, X.Y.Z")
    pck.add_argument("--lift", action="store_true",
                     help="move a PRD that names no pack onto a pack declaring its own custom contract types")
    pck.add_argument("--source", help="with --lift: take the pack from that source when more than one holds the name and version")
    _flags(pck, leaf=True)
    app = sub.add_parser("approve", help="record the dry run, set the status and commit the approval")
    app.add_argument("prd_dir")
    app.add_argument("--reply", required=True, help="the owner's reply, verbatim")
    app.add_argument("--dry-run", required=True, help="the dry-run record for the §14 row")
    app.add_argument("--refs", help="the trailer's IDs, for an E-nnn change")
    _flags(app, leaf=True)
    lnd = sub.add_parser("land", help="merge main and write the version of each of the branch's own changelog rows")
    lnd.add_argument("prd_dir")
    _flags(lnd, leaf=True)
    chk = sub.add_parser("check", help="check a range of a format-2 PRD before it merges")
    chk.add_argument("prd_dir")
    chk.add_argument("range", help="<base>..<head>, two refs that each name a commit holding prd.md at the PRD folder's path")
    _flags(chk, leaf=True)
    mig = sub.add_parser("migrate", help="move a format-1 PRD to format 2")
    mig.add_argument("prd_dir")
    _flags(mig, leaf=True)
    return parser


CLAIM_NEXT_WARNING = "prd_change: on a format-2 PRD ids next claims the ID; use ids claim"


def _claim(prd: model.Prd, kinds: list[str]) -> list[str]:
    return change.claim(change.repo_root(prd.root), prd, kinds, datetime.date.today().isoformat())


def _cmd_ids_next(prd: model.Prd, args) -> tuple[str, dict]:
    change.check_next_format(prd)  # AC-509.7: formats 1 and 2 only
    if change.format_2(prd):  # AC-509.8: on a format-2 PRD the next ID is claimed
        value = _claim(prd, [args.kind])[0]
        print(CLAIM_NEXT_WARNING, file=sys.stderr)
        return value + "\n", {"next": value}
    value = change.next_id(prd, args.kind)
    return value + "\n", {"next": value}


def _cmd_ids_claim(prd: model.Prd, args) -> tuple[str, dict]:
    ids = _claim(prd, args.kinds)
    return "".join(i + "\n" for i in ids), {"claimed": ids}


def _cmd_digest(prd: model.Prd, args) -> tuple[str, dict]:
    value = change.digest(prd.root)
    return value + "\n", {"digest": value}


def _cmd_bump(prd: model.Prd, args) -> tuple[str, dict]:
    result = change.bump(change.repo_root(prd.root), prd.root, args.base)
    lines = [f"{i.level} {i.id} {i.file}:{i.line} {i.reason}\n" for i in result.items]
    payload = {"level": result.level, "items": [dataclasses.asdict(i) for i in result.items]}
    return "".join(lines) + f"level {result.level}\n", payload


def _cmd_record(prd: model.Prd, args) -> tuple[str, dict]:
    pairs = [change.renumbered_pair(v) for v in args.renumbered]  # AC-561.3: a usage error before anything is read
    done = change.record(change.repo_root(prd.root), prd.root, args.base, args.bump, args.change, datetime.date.today().isoformat(), pairs)
    return done.lines(), done.payload()


def _cmd_pack(prd: model.Prd, args) -> tuple[str, dict]:
    today = datetime.date.today().isoformat()
    if args.lift:
        done = change.lift(change.repo_root(prd.root), prd.root, args.name, args.version, args.source, today)
        return done.lines(), done.payload()
    if args.source is not None:
        raise change.UsageError("pack: --source belongs to --lift")
    done = change.pack(change.repo_root(prd.root), prd.root, args.name, args.version, today)
    return done.lines(), done.payload()


def _cmd_approve(prd: model.Prd, args) -> tuple[str, dict]:
    if args.refs is not None and ("\n" in args.refs or "\r" in args.refs):
        raise change.UsageError("approve: --refs must be one line")
    done = change.approve(change.repo_root(prd.root), prd.root, args.reply, args.dry_run, args.refs)
    short = subprocess.run(["git", "rev-parse", "--short", done.commit], cwd=prd.root, capture_output=True, text=True).stdout.strip()
    version = done.change or prd.frontmatter["version"]  # the change number on a format-2 PRD (AC-263.7)
    return f"approved {prd.root.name} {version} {short}\n", {"commit": done.commit}


def _cmd_land(prd: model.Prd, args) -> tuple[str, dict]:
    done = change.land(change.repo_root(prd.root), prd.root, datetime.date.today().isoformat())
    if done is None:  # AC-515.2
        return "land: nothing to land\n", {"landed": [], "commit": None}
    landed = [{"change": ch, "version": v} for ch, v in done.landed]
    return "".join(f"landed {ch} as {v}\n" for ch, v in done.landed), {"landed": landed, "commit": done.commit}


def _cmd_check(prd: model.Prd, args) -> tuple[str, dict, int]:
    found = change.check(change.repo_root(prd.root), prd.root, args.range)
    text = "".join(f"{f.file}:{f.line}: {f.rule}: {f.message}\n" for f in found)
    return text, {"findings": [dataclasses.asdict(f) for f in found]}, 1 if found else 0


def _cmd_migrate(prd: model.Prd, args) -> tuple[str, dict]:
    done = change.migrate(change.repo_root(prd.root), prd.root, datetime.date.today().isoformat())
    return done.lines(), done.payload()


# (command, subcommand) -> (document kind, handler)
COMMANDS = {
    ("ids", "next"): ("change.ids", _cmd_ids_next),
    ("ids", "claim"): ("change.ids", _cmd_ids_claim),
    ("digest", None): ("change.digest", _cmd_digest),
    ("bump", None): ("change.bump", _cmd_bump),
    ("record", None): ("change.record", _cmd_record),
    ("pack", None): ("change.pack", _cmd_pack),
    ("approve", None): ("change.approve", _cmd_approve),
    ("land", None): ("change.land", _cmd_land),
    ("check", None): ("change.check", _cmd_check),
    ("migrate", None): ("change.migrate", _cmd_migrate),
}


# the error document's kind, from the subcommand an argv pre-pass finds; `change` when none parses
KINDS = {"ids": "change.ids", **{cmd: kind for (cmd, _), (kind, _h) in COMMANDS.items() if cmd != "ids"}}


def main(argv: list[str]) -> int:
    return interface.run(_main, interface.subcommand_kind(argv, KINDS, "change"), argv)


def _main(argv: list[str]) -> int:
    parser = _build()
    try:
        argv, asked = interface.split_argv(argv)
        args = parser.parse_args(argv)
    except SystemExit as e:
        return 0 if e.code in (0, None) else 2
    if args.interface:
        print(interface.INTERFACE)
        return 0
    bad = interface.check_version(asked)
    if bad:
        print(f"prd_change: {bad}", file=sys.stderr)
        return 2
    entry = COMMANDS.get((args.cmd, getattr(args, "ids_cmd", None)))
    if entry is None:
        parser.print_usage(sys.stderr)
        return 2
    kind, handler = entry
    try:
        prd = model.load(Path(args.prd_dir))
    except model.NotAPrd as e:
        print(f"prd_change: {e}", file=sys.stderr)
        return 2
    except Exception as e:
        print(f"prd_change: internal error: {type(e).__name__}: {e}", file=sys.stderr)
        return 2
    try:
        text, payload, *code = handler(prd, args)
    except change.ChangeError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 1
    except change.UsageError as e:
        print(e, file=sys.stderr)
        return 2
    except Exception as e:
        print(f"prd_change: internal error: {type(e).__name__}: {e}", file=sys.stderr)
        return 2
    sys.stdout.write(interface.dump(kind, payload) if args.json else text)
    return code[0] if code else 0


if __name__ == "__main__":
    for _stream in (sys.stdout, sys.stderr):
        _stream.reconfigure(encoding="utf-8")
    sys.exit(main(sys.argv[1:]))
