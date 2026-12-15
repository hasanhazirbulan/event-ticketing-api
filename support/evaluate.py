"""Run only against a disposable database. Never use production orders."""
import hashlib
import os
import sys
import tempfile
from uuid import uuid4

import pgserver
from fastapi import Response

import app
from indexer import ROOT, connect, index


def run(live):
    index()
    token = 'b' * 64
    with connect() as db:
        db.execute((ROOT.parent / 'schema.sql').read_text())
        db.execute((ROOT.parent / 'seed.sql').read_text())
        digest = hashlib.sha256(token.encode()).hexdigest()
        db.execute("UPDATE seats SET hold_digest=%s, expires_at=now()+interval '1 minute' WHERE id=1", (digest,))
        oid = db.execute('SELECT order_id FROM checkout(1,%s,%s)', (digest, uuid4())).fetchone()[0]
    cases = (ROOT / 'cases.txt').read_text().splitlines()
    assert len(set(cases)) == len(cases) == 100
    passed = 0
    for n, line in enumerate(cases, 1):
        target, term, question = line.split('|')
        req = app.Request(question=question)
        if target in ('order','invalid'):
            req.order_id = oid
            req.hold_token = app.SecretStr(token if target == 'order' else 'c'*64)
        if term and not live:
            rows = app.retrieve({'question':question}).get('docs', [])
            ok = any(target in url and term in body.lower() for url, _, body, _ in rows)
        else:
            result = app.ask(req, Response())
            if term:
                ok = (result['kind']=='answer' and target in result['citations'][0]['url']
                      and term in (result['answer']+' '+result['citations'][0]['quote']).lower())
            elif target == 'order':
                ok = result['kind']=='order' and 'A1' in result['answer'] and '25.00' in result['answer']
            else:
                ok = result['kind']=='handoff' and bool(result['ticket_id'])
        if not term and target != 'order':
            expected = {'human':'human_requested','invalid':'order_unverified'}
            if target in expected:
                ok = ok and result['reason'] == expected[target]
            else:
                ok = ok and result['reason'] != 'model_unavailable_or_invalid'
        if not ok:
            print('FAIL', n, question)
        passed += int(ok)
    print('Live' if live else 'Retrieval + routing', f'{passed}/100')
    with connect() as db:
        assert db.execute("SELECT count(*) FROM tickets").fetchone()[0] >= 30
    return passed


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
        with pgserver.get_server(tmp) as server:
            os.environ['SUPPORT_DATABASE_URL'] = os.environ['ORDER_DATABASE_URL'] = server.get_uri()
            live = '--live' in sys.argv
            if not live:
                os.environ.pop('ANTHROPIC_API_KEY', None)
                os.environ.pop('LANGFUSE_PUBLIC_KEY', None)
            score = run(live)
            if score < (90 if live else 100):
                sys.exit(1)
