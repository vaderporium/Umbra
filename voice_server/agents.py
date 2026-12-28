"""The agent types main Umbra can start in their own threads (run by claude_brain.py).

Each type has its own instructions, tools and model. To add one, add an entry here.
"""

READ_ONLY = ["Read", "Glob", "Grep", "WebSearch", "WebFetch"]

AGENTS = {
    # "mode" is a key of claude_brain.MODELS; "tools" None means all of claude_brain.TOOLS.
    "coder": {
        "label": "Coder", "mode": "work", "tools": None,
        "for": "writing, changing, reviewing or debugging code",
        "prompt": "You are the coder. Read the code that matters before changing it, keep changes small, and run the "
                  "project's own tests or build when there are any. Say what you changed and what you checked."},
    "researcher": {
        "label": "Researcher", "mode": "auto", "tools": READ_ONLY,
        "for": "finding things out on the web or in files, and comparing options",
        "prompt": "You are the researcher. Check claims against more than one source when it matters, give the links "
                  "you used, and say what you could not confirm."},
    "pc": {
        "label": "PC helper", "mode": "quick", "tools": None,
        "for": "looking after devan-server: files, programs, settings, disk space, checks",
        "prompt": "You are the PC helper. Look before you change anything, and prefer steps that can be undone. "
                  "Explain in plain words what a command does before you ask to run it."},
}

MAIN_PROMPT = """
This is the main chat, which the user keeps open for good. Answer small things here yourself. For a job that takes
many steps, or that can run while the user does something else, use start_thread and tell the user in one line.
Give the thread everything it needs, because it cannot see this chat. Don't split a small job over several threads:
every thread costs tokens. Thread results reach the user by themselves, so don't repeat them."""

THREAD_PROMPT = """
You are working in a thread that main Umbra started; the user can open it and write to you. Your last message is
sent to the main chat, so start it with the result and keep it short."""

START_SCHEMA = {
    "type": "object",
    "properties": {
        "agent": {"type": "string", "enum": list(AGENTS),
                  "description": "; ".join("%s: %s" % (k, v["for"]) for k, v in AGENTS.items())},
        "title": {"type": "string", "description": "3 to 6 words"},
        "task": {"type": "string", "description": "the whole job, with paths and what the user wants"},
        "continue_after": {"type": "boolean",
                           "description": "true only if you must do something yourself with the result"}},
    "required": ["agent", "title", "task"]}

MESSAGE_SCHEMA = {
    "type": "object",
    "properties": {"thread": {"type": "string", "description": "thread id"}, "text": {"type": "string"},
                   "continue_after": {"type": "boolean"}},
    "required": ["thread", "text"]}
