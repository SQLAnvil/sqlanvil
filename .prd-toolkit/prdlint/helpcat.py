"""The help catalogue: the folder of fields.yaml, commands.yaml and findings.yaml, each read and checked before use
(FR-036, FR-037)."""
import os
from dataclasses import dataclass
from pathlib import Path

from . import registry
from .deps import require

SCRIPTS = Path(__file__).resolve().parent.parent
PLUGIN_ROOT = SCRIPTS.parent
SETTING = "PRD_HELP_DIR"
FIELDS_FILE, COMMANDS_FILE, FINDINGS_FILE = "fields.yaml", "commands.yaml", "findings.yaml"  # read in this order (AC-036.6)
FIELDS = ("key", "name", "what", "why")  # required, each a non-empty string
LISTS = ("rules", "checked_by")  # optional, each a list of strings; an empty one counts as absent
OPTIONAL = (*LISTS, "see")
TEXTS = ("stage", "when", "usage")  # a command's optional strings; one with no character but white space counts as absent
MAPPINGS = ("arguments", "exit_codes", "outputs", "details")  # a command's optional mappings from a name to its text
COMMAND_KEYS = ("command", "internal", "stage", "what", "when", "usage", "covers", *MAPPINGS)  # the JSON order (AC-035.1)


class CatalogueError(Exception):
    """A catalogue file that cannot be used; the message reads `<path>: <reason>` (AC-036.3, AC-036.6)."""


@dataclass
class Catalogue:
    entries: list[dict]  # fields.yaml, each entry holding only the fields of the format
    commands: list[dict]  # commands.yaml `commands`, each entry holding only the keys of the format
    settings: dict[str, str]  # commands.yaml `settings` in its order, {} when it has none
    findings: dict[str, dict]  # findings.yaml: a rule's name to its `why` and `notes`, each only when it has one


def is_plugin() -> bool:
    """True when running from the plugin: this directory is `scripts` and its parent holds .claude-plugin/plugin.json."""
    return SCRIPTS.name == "scripts" and (PLUGIN_ROOT / ".claude-plugin/plugin.json").is_file()


def path(name: str) -> tuple[Path, str]:
    """One catalogue file to read and the path its messages name: PRD_HELP_DIR as given joined with the file's name when
    the setting is set and not empty (AC-037.1), else the shipped folder's file by its absolute path, references/help/ in
    the plugin, help/ beside a vendored copy's scripts (AC-037.2)."""
    named = os.environ.get(SETTING, "")
    if named:
        shown = os.path.join(named, name)
        return Path(shown), shown
    shipped = (PLUGIN_ROOT / "references/help" if is_plugin() else SCRIPTS / "help") / name
    return shipped, str(shipped)


def rules() -> dict[str, dict[str, str]]:
    """Every registered rule, sorted by name: its severity and its description ("" when it was registered without one)."""
    from . import rules as _rules  # noqa: F401  (importing registers every rule module)

    return {name: {"severity": registry.SEVERITY.get(name, "error"), "description": registry.DESCRIPTION.get(name, "")}
            for name in sorted(registry.RULES)}


def _strings(value) -> bool:
    return isinstance(value, list) and all(isinstance(v, str) for v in value)


def _texts(value) -> bool:
    """A mapping of names to strings."""
    return isinstance(value, dict) and all(isinstance(v, str) for v in value.values())


def _has(entry: dict, field: str) -> bool:
    """An entry has `stage`, `when` or `usage` when it holds a string with a character other than white space."""
    value = entry.get(field)
    return isinstance(value, str) and bool(value.strip())


def _fields_problem(data, known: set[str]) -> str | None:
    """The first reason the parsed fields.yaml cannot be used, in AC-036.3's order, or None."""
    if not isinstance(data, list):
        return "top level must be a list"
    seen: set[str] = set()
    for n, entry in enumerate(data, 1):
        if not isinstance(entry, dict):
            return f"entry {n}: must be a mapping"
        for field in FIELDS:
            if not isinstance(entry.get(field), str) or not entry[field]:
                return f"entry {n}: missing '{field}'"
        for field in LISTS:
            if field in entry and not _strings(entry[field]):
                return f"entry {n}: '{field}' must be a list of strings"
        if "see" in entry and not isinstance(entry["see"], str):
            return f"entry {n}: 'see' must be a string"
        if entry["key"] in seen:
            return f"entry {n}: duplicate key '{entry['key']}'"
        seen.add(entry["key"])
        unknown = next((r for r in entry.get("checked_by") or [] if r not in known), None)
        if unknown is not None:
            return f"entry {n}: checked_by names no rule '{unknown}'"
    return None


def _commands_problem(data) -> str | None:
    """The first reason the parsed commands.yaml cannot be used, in AC-036.6's order, or None."""
    if not isinstance(data, dict) or not isinstance(data.get("commands"), list):
        return "top level must be a mapping with a 'commands' list"
    if "settings" in data and not _texts(data["settings"]):
        return "'settings' must be a mapping of names to strings"
    seen: set[str] = set()
    for n, entry in enumerate(data["commands"], 1):
        if not isinstance(entry, dict):
            return f"command {n}: must be a mapping"
        for field in ("command", "what"):
            if not isinstance(entry.get(field), str) or not entry[field]:
                return f"command {n}: missing '{field}'"
        if not _strings(entry.get("covers")):
            return f"command {n}: 'covers' must be a list of strings"
        bad = next((f for f in TEXTS if f in entry and not isinstance(entry[f], str)), None)
        if bad is not None:
            return f"command {n}: '{bad}' must be a string"
        if "internal" in entry and not isinstance(entry["internal"], bool):
            return f"command {n}: 'internal' must be true or false"
        bad = next((f for f in MAPPINGS if f in entry and not _texts(entry[f])), None)
        if bad is not None:
            return f"command {n}: '{bad}' must be a mapping of names to strings"
        if entry["command"] in seen:
            return f"command {n}: duplicate command '{entry['command']}'"
        seen.add(entry["command"])
    return None


def _note(value) -> bool:
    return isinstance(value, dict) and all(isinstance(value.get(k), str) and value[k] for k in ("message", "fix"))


def _findings_problem(data, known: set[str]) -> str | None:
    """The first reason the parsed findings.yaml cannot be used, in AC-036.6's order, or None."""
    if not isinstance(data, dict):
        return "top level must be a mapping"
    for name, value in data.items():
        if not isinstance(value, dict):
            return f"rule '{name}': must be a mapping"
        if name not in known:
            return f"rule '{name}': names no registered rule"
        if "why" in value and not isinstance(value["why"], str):
            return f"rule '{name}': 'why' must be a string"
        if "notes" in value and not (isinstance(value["notes"], list) and all(_note(v) for v in value["notes"])):
            return f"rule '{name}': 'notes' must be a list of mappings with a 'message' and a 'fix'"
    return None


def _entry(raw: dict) -> dict:
    """The fields the catalogue format names, in its order; an empty `rules` or `checked_by` is left out (AC-035.1)."""
    out = {field: raw[field] for field in FIELDS}
    for field in OPTIONAL:
        if field in raw and (field == "see" or raw[field]):
            out[field] = raw[field]
    return out


def _command(raw: dict) -> dict:
    """The keys the catalogue format names, in AC-035.1's order, each only when the entry has it: an empty `stage`, `when`
    or `usage` and an empty mapping count as absent, and a mapping's keys are written as str() writes them."""
    out: dict = {}
    for field in COMMAND_KEYS:
        if field not in raw or (field in TEXTS and not _has(raw, field)) or (field in MAPPINGS and not raw[field]):
            continue
        out[field] = {str(k): v for k, v in raw[field].items()} if field in MAPPINGS else raw[field]
    return out


def _finding(raw: dict) -> dict:
    """A rule's `why` and `notes`, each only when findings.yaml gives it one (AC-035.1); an empty one counts as absent."""
    out: dict = {}
    if raw.get("why"):
        out["why"] = raw["why"]
    if raw.get("notes"):
        out["notes"] = [{"message": n["message"], "fix": n["fix"]} for n in raw["notes"]]
    return out


def _read(name: str):
    """One catalogue file parsed, and the path its messages name; CatalogueError for a file that is not there, cannot be
    read or is not YAML (AC-036.3)."""
    yaml = require("yaml", "pyyaml")
    where, shown = path(name)
    if not where.is_file():
        raise CatalogueError(f"{shown}: no such file")
    try:
        raw = where.read_bytes()
    except OSError as e:  # there, and reading it fails: the operating system's text, e.g. Permission denied (AC-036.3)
        raise CatalogueError(f"{shown}: cannot read: {e.strerror or e}") from None
    try:
        return yaml.safe_load(raw), shown
    except yaml.YAMLError as e:
        problem = getattr(e, "problem", None) or (str(e).splitlines() or ["not valid YAML"])[0]
        raise CatalogueError(f"{shown}: YAML parse error: {problem}") from None


def load() -> Catalogue:
    """The catalogue, its three files read and checked in turn, fields.yaml, commands.yaml, findings.yaml; CatalogueError
    naming the first that cannot be used (AC-036.3, AC-036.6)."""
    known = set(rules())
    fields, shown = _read(FIELDS_FILE)
    reason = _fields_problem(fields, known)
    if reason:
        raise CatalogueError(f"{shown}: {reason}")
    commands, shown = _read(COMMANDS_FILE)
    reason = _commands_problem(commands)
    if reason:
        raise CatalogueError(f"{shown}: {reason}")
    findings, shown = _read(FINDINGS_FILE)
    reason = _findings_problem(findings, known)
    if reason:
        raise CatalogueError(f"{shown}: {reason}")
    return Catalogue(entries=[_entry(e) for e in fields],
                     commands=[_command(c) for c in commands["commands"]],
                     settings={str(k): v for k, v in (commands.get("settings") or {}).items()},
                     findings={name: _finding(value) for name, value in findings.items()})


def checks(entries: list[dict], rule: str) -> list[dict]:
    """The entries that name `rule` in `checked_by`, in the catalogue's order."""
    return [e for e in entries if rule in e.get("checked_by", [])]


def command(commands: list[dict], words: str) -> dict | None:
    """The entry whose `command` equals `words` split at white space and joined by single spaces (AC-034.3), or None."""
    wanted = " ".join(words.split())
    return next((c for c in commands if c["command"] == wanted), None)


def subcommands(commands: list[dict], entry: dict) -> list[dict]:
    """The entries whose `command` starts with `entry`'s `command` and a space, in the catalogue's order."""
    prefix = entry["command"] + " "
    return [c for c in commands if c["command"].startswith(prefix)]
