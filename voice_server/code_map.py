"""Graphify code maps for Umbra's Claude.

UMBRA_CODE_MAPS lists project folders, separated by ';', that hold a map built
with `graphify update .`. Claude asks the map where something is and then reads
only those lines. Lookups run the graphify command on this PC and use no tokens
beyond the short answer.
"""
import os
import shutil
import subprocess
import time

# What each action runs. The lookups come first because they are far shorter than explain and search.
ACTIONS = {
    "def": ["def"],                 # where a name is defined
    "callers": ["callers"],
    "callees": ["callees"],
    "importers": ["importers"],
    "tests": ["tests"],
    "outline": ["outline"],         # a file's symbols with line numbers
    "explain": ["explain"],
    "search": ["query", "--budget", "800", "--depth", "1"],
}
MAX_CHARS = 6000
TIMEOUT = 30
DESCRIPTION = ("Look up code in a prebuilt map; answers with file and line. def, callers, callees and tests take a "
               "function or class name; importers and outline take a file; explain gives one item's connections; "
               "search takes keywords and is the longest, so use it only when you have no name.")


def _map_file(folder):
    return os.path.join(folder, "graphify-out", "graph.json")


def _program():
    return os.environ.get("UMBRA_GRAPHIFY") or shutil.which("graphify")


def folders():
    """Configured folders that really have a map, or none when graphify isn't installed."""
    if not _program():
        return []
    listed = [p.strip() for p in os.environ.get("UMBRA_CODE_MAPS", "").split(";")]
    return [p for p in listed if p and os.path.isfile(_map_file(p))]


def schema(maps):
    properties = {"action": {"type": "string", "enum": list(ACTIONS)}, "name": {"type": "string"}}
    required = ["action", "name"]
    if len(maps) > 1:
        properties["project"] = {"type": "string", "enum": maps}
        required.append("project")
    return {"type": "object", "properties": properties, "required": required}


def prompt(maps):
    built = ["%s (map from %s)" % (p, time.strftime("%Y-%m-%d", time.localtime(os.path.getmtime(_map_file(p)))))
             for p in maps]
    return ("\nCode maps exist for: %s. For questions about that code, use code_map first, then read only the lines "
            "it points to (its paths are relative to that folder). The files are right where they differ from the map." % "; ".join(built))


def look_up(maps, args):
    """Run one lookup. Returns (text, ok)."""
    action, name = args.get("action"), args.get("name")
    folder = args.get("project") or (maps[0] if len(maps) == 1 else None)
    if action not in ACTIONS or folder not in maps:
        return "Unknown action or project.", False
    # A name starting with "-" would be read by graphify as an option.
    if not isinstance(name, str) or not name.strip() or name.strip().startswith("-") or len(name) > 300:
        return "Give a function, class, file or keywords.", False
    command, *options = ACTIONS[action]
    try:
        p = subprocess.run([_program(), command, name.strip(), *options, "--graph", _map_file(folder)],
                           cwd=folder, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=TIMEOUT, stdin=subprocess.DEVNULL,
                           env={**os.environ, "PYTHONIOENCODING": "utf-8"},
                           creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired) as e:
        return "The code map could not be read: %s" % e, False
    text = (p.stdout.strip() or p.stderr.strip() or "Nothing found.")
    if len(text) > MAX_CHARS:
        text = text[:text.rfind("\n", 0, MAX_CHARS)] + "\n... cut short. Ask for something more specific."
    return text, p.returncode in (0, 3, 4)      # 3 = several matches listed, 4 = no match
