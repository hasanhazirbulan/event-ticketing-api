import hashlib
import math
import os
import re
from collections import Counter
from pathlib import Path
from urllib.request import urlopen

import psycopg

ROOT = Path(__file__).resolve().parent
COMMANDS = ('set', 'ttl', 'pttl', 'expire', 'del', 'get')
GUIDE = 'https://github.com/hasanhazirbulan/event-ticketing-api/blob/main/README.md'


def connect():
    return psycopg.connect(os.environ['SUPPORT_DATABASE_URL'], connect_timeout=5)


def documents():
    guide = (ROOT.parent / 'README.md').read_text()
    guide = re.sub(r'```.*?```', '', guide, flags=re.S)
    for section in re.split(r'(?m)^#{2,3} ', guide):
        title, _, body = section.partition('\n')
        title = title.removeprefix('# ')
        anchor = re.sub(r'[^a-z0-9 -]', '', title.lower()).replace(' ', '-')
        if body.strip():
            url = GUIDE + '#' + anchor
            yield url, title, body.strip()
            for row in body.splitlines():
                if row.startswith(('| POST ', '| GET ')):
                    method, success, failure = row.strip('|').split('|')
                    yield url, method.strip() + ' HTTP status codes', row
    cache = ROOT / 'cache'
    cache.mkdir(exist_ok=True)
    for name in COMMANDS:
        path = cache / (name + '.md')
        if not path.exists():
            url = f'https://raw.githubusercontent.com/redis/docs/latest/content/commands/{name}.md'
            with urlopen(url, timeout=20) as response:
                data = response.read().decode()
            if '\n---\n' not in data:
                raise ValueError(url)
            path.write_text(data)
        body = path.read_text().split('\n---\n', 1)[1].strip()
        for start in range(0, len(body), 1200):
            yield f'https://redis.io/docs/latest/commands/{name}/', 'Redis ' + name.upper(), body[start:start+1450]


def words(text):
    terms = re.findall(r'[a-z0-9]+', text.lower())
    return Counter(t for t in terms if t not in
                     'a an the how do i my to is for of what does in on and can it with when are into s who where please suggest describe'.split())


def vector(text):
    counts = words(text)
    if 'redis' in counts:
        for command in COMMANDS:
            if command in counts:
                counts[command] *= 10
    v = [0.] * 2048
    for term, count in counts.items():
        pos = int(hashlib.sha256(term.encode()).hexdigest()[:8], 16) % len(v)
        v[pos] += 1 + math.log(count)
    return str(v)


def index():
    rows = [(url, title, body, vector((title + ' ') * 5 + body))
            for url, title, body in documents()]
    with connect() as db:
        db.execute('CREATE EXTENSION IF NOT EXISTS vector')
        db.execute('''CREATE TABLE IF NOT EXISTS articles(
            url text, title text, body text, embedding vector(2048))''')
        db.execute('''CREATE TABLE IF NOT EXISTS tickets(
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(), question text, reason text,
            created_at timestamptz DEFAULT now(), resolved boolean DEFAULT false)''')
        db.execute('LOCK TABLE articles IN EXCLUSIVE MODE')
        db.execute('DELETE FROM articles')
        db.cursor().executemany('INSERT INTO articles VALUES (%s,%s,%s,%s::vector)', rows)
    print(f'Indexed {len(rows)} passages')


if __name__ == '__main__':
    index()
