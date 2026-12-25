#!/usr/bin/env python3
"""Compatibility entry; implementation lives in scripts. No new command or authority."""
from pathlib import Path as _WhimwrenPath
_whimwren_implementation = _WhimwrenPath(__file__).resolve().parent / "scripts" / "verification_context.py"
__file__ = str(_whimwren_implementation)
# Execute in this module namespace so import identity and monkeypatch globals survive.
exec(compile(_whimwren_implementation.read_bytes(), __file__, "exec"), globals(), globals())
