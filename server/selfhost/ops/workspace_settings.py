"""Portable projection of the structured settings saved by native clients."""
import json
import re
from pathlib import Path

CREDENTIALS = {key.lower() for key in json.loads(Path(__file__).with_name('settings_policy.json').read_text())}

def portable(value):
    if isinstance(value, list):
        return [portable(item) for item in value]
    if not isinstance(value, dict):
        return value
    out = {}
    for key, item in value.items():
        label = re.sub('[^a-z]', '', key.lower())
        signed_url = (label.endswith(('url', 'endpoint', 'path')) and isinstance(item, str)
                      and re.search(r'[?#]|://[^/]+@', item))
        if label in CREDENTIALS or signed_url:
            out[key] = [] if isinstance(item, list) else {} if isinstance(item, dict) else None if item is None else ''
        else:
            out[key] = portable(item)
    return out

def store_import(db, directory, key, data):
    public = portable(data)
    if public != data:
        db.execute('INSERT OR REPLACE INTO settings VALUES (?,?)',
                   ('private/imports/' + key, json.dumps(data, ensure_ascii=False)))
    (directory / (key + '.json')).write_text(json.dumps(public, ensure_ascii=False), encoding='utf8')
