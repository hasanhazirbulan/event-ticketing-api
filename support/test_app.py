import pytest
import app


@pytest.mark.parametrize('confidence,source,quote,accepted', [
    (.95, 0, 'An exact supporting quote', True),
    (.79, 0, 'An exact supporting quote', False),
    (.9, -1, 'An exact supporting quote', False),
    (.9, 1, 'An exact supporting quote', False),
    (.9, 0, 'An invented supporting quote', False),
])
def test_evidence(monkeypatch, confidence, source, quote, accepted):
    decision = app.Decision(answer='Example',confidence=confidence,source=source,quote=quote)
    monkeypatch.setattr(app, 'generate', lambda *args: decision)
    result = app.answer({'question':'Question','docs':[
        ('https://example.org','Title','An exact supporting quote.',.8)]})
    assert ('result' in result) == accepted


def test_staff_access(monkeypatch):
    monkeypatch.delenv('STAFF_KEY', raising=False)
    with pytest.raises(app.HTTPException):
        app.authorize('')
    monkeypatch.setenv('STAFF_KEY','private')
    with pytest.raises(app.HTTPException):
        app.authorize('wrong')
    app.authorize('private')


def test_claude_request_and_usage(monkeypatch):
    from contextlib import nullcontext
    from unittest.mock import Mock
    import httpx2 as httpx
    import json

    def respond(request):
        payload = json.loads(request.content)
        assert payload['tool_choice']['name'] == 'respond'
        assert 'hold_token' not in request.content.decode()
        return httpx.Response(200, json={
            'id':'msg_test', 'model':'test', 'type':'message', 'role':'assistant',
            'stop_reason':'tool_use', 'usage':{'input_tokens':123,'output_tokens':45},
            'content':[{'type':'tool_use','id':'tool_test','name':'respond','input':{
                'answer':'Confirmed','confidence':.95,'source':0,'quote':'Example passage'}}]})

    span = Mock()
    monkeypatch.setattr(app, 'observe', lambda *args, **kwargs: nullcontext(span))
    monkeypatch.setenv('CLAUDE_MODEL','test')
    monkeypatch.setenv('ANTHROPIC_API_KEY','test')
    with httpx.Client(transport=httpx.MockTransport(respond)) as http:
        client = app.anthropic.Anthropic(api_key='test', http_client=http)
        monkeypatch.setattr(app.anthropic,'Anthropic',lambda **kwargs:client)
        result = app.generate('Question', [('URL','Title','Example passage',.9)])
    assert result.quote == 'Example passage'
    span.update.assert_called_once_with(usage_details={'input':123,'output':45})
