"""Resolve both paired databases from the one active generation."""
from dataclasses import replace
from pathlib import Path
from serein.config import load_settings
from memory_location import canonical_database

def active_root(base):
    base = Path(base).resolve()
    pointer = base / 'active-generation'
    if not pointer.exists():
        return base
    import uuid
    generation = str(uuid.UUID(pointer.read_text().strip()))
    return base / 'generations' / generation

def memory_settings(root, config):
    settings = load_settings(config)
    canonical = canonical_database()
    if canonical:
        if not settings.writable or settings.database.resolve() != canonical:
            raise ValueError('canonical_memory_configuration_mismatch')
        return settings
    memory = root / 'memory'
    if not (memory / 'serein.db').is_file() or not settings.writable:
        raise ValueError('memory_database_unavailable')
    return replace(settings, database=memory/'serein.db', index=(memory/'index.sqlite') if settings.index else None)
