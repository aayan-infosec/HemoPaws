#!/usr/bin/env python3
"""Print non-blank source line shares for the HemoPaws tree."""
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CATS = {'.blood': 'Blood', '.c': 'C/FFI', '.h': 'C headers', '.js': 'JS',
        '.json': 'JSON', '.sh': 'Shell', '.html': 'HTML', '.md': 'Docs'}
SKIP = {'.git', 'dist', 'native', '__pycache__', 'node_modules', 'bin', '.toolchain', 'out', 'preview'}

def count(path):
    lines = open(path, encoding='utf-8', errors='ignore').read().splitlines()
    return sum(1 for l in lines if l.strip() and not l.strip().startswith(('//', '#', '/*', '*')))

def group(rel):
    if rel.startswith('windows/'):
        return 'windows'
    if rel.startswith('android/'):
        return 'android'
    if rel.startswith('planner/') or rel in ('idle.c', 'build.sh', 'build-idle.sh', 'hemopaws', 'smoke.sh', 'install-desktop.sh'):
        return 'linux'
    if rel.startswith('browser-extension/'):
        return 'extension'
    return 'support'

def share(label, totals):
    code = {k: v for k, v in totals.items() if k not in ('Docs', 'HTML', 'JSON')}
    blood = code.get('Blood', 0)
    denom = sum(code.values())
    if denom:
        print(f'{label:10} Blood {blood:5} / {denom:5} = {100 * blood / denom:5.1f}%  (all: {totals})')

def main():
    groups = {}
    for cur, dirs, names in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in SKIP]
        for name in names:
            ext = os.path.splitext(name)[1]
            if ext not in CATS:
                continue
            path = os.path.join(cur, name)
            if name == 'comparison.html' and os.path.getsize(path) < 16:
                continue
            rel = os.path.relpath(path, ROOT)
            cat = CATS[ext]
            bucket = groups.setdefault(group(rel), {})
            bucket[cat] = bucket.get(cat, 0) + count(path)
    for name in ('linux', 'extension', 'windows', 'android', 'support'):
        share(name, groups.get(name, {}))
    all_totals = {}
    for bucket in groups.values():
        for k, v in bucket.items():
            all_totals[k] = all_totals.get(k, 0) + v
    share('all', all_totals)

if __name__ == '__main__':
    main()
