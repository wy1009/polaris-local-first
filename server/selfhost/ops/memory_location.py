"""The live database path is a deployment setting, never supplied by a backup."""
import os
from pathlib import Path


def canonical_database():
    value = os.environ.get('POLARIS_SEREIN_DATABASE')
    if not value:
        return None
    path = Path(value)
    if not path.is_absolute() or not path.is_file() or path.is_symlink():
        raise ValueError('canonical_memory_unavailable')
    return path


def memory_database(root):
    return canonical_database() or root / 'memory' / 'serein.db'
