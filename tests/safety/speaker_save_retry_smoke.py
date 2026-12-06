#!/usr/bin/env python3
"""Synthetic loopback-only Speaker retry through the real editor and Gateway."""
import io
import hashlib
import math
import os
import struct
import wave
import subprocess
import selectors
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]

@contextmanager
def synthetic_preview():
    process = subprocess.Popen(['node', str(ROOT / 'tests/safety/s12_preview_server.mjs'), '0'],
                               cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1,
                               env={**os.environ, 'MESER_S13_PREVIEW': 'true'})
    try:
        selector = selectors.DefaultSelector()
        selector.register(process.stdout, selectors.EVENT_READ)
        if not selector.select(30):
            raise RuntimeError('Synthetic preview did not become ready')
        line = process.stdout.readline().strip()
        prefix = 'S12 synthetic in-memory preview listening at '
        if not line.startswith(prefix):
            raise RuntimeError(f'Unexpected preview output: {line}')
        base = line[len(prefix):]
        parsed = urlparse(base)
        assert parsed.scheme == 'http' and parsed.hostname == 'localhost' and parsed.port
        yield base
    finally:
        process.terminate()
        try: process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill(); process.wait(timeout=10)
        process.stdout.close(); process.stderr.close()


def audio_file():
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(b''.join(struct.pack('<h', int(3000 * math.sin(i * 330 * 2 * math.pi / 8000))) for i in range(24000)))
    return {'name': 'synthetic.wav', 'mimeType': 'audio/wav', 'buffer': stream.getvalue()}


def run_retry(base):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context()
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        events = {'begin': 0, 'parts': [], 'drop_begin': True, 'drop_part': True}
        def intercept(route):
            request = route.request
            assert urlparse(request.url).netloc == urlparse(base).netloc
            path = urlparse(request.url).path
            if request.method == 'POST' and path.endswith('/outputs/speaker/saves'):
                events['begin'] += 1
                if events['drop_begin']:
                    events['drop_begin'] = False
                    response = route.fetch()
                    assert response.ok
                    route.abort('failed')
                    return
            if request.method == 'PUT' and '/v1/speaker-saves/' in path and '/parts/' in path:
                part = int(path.rsplit('/', 1)[1]); events['parts'].append(part)
                if part == 2 and events['drop_part']:
                    events['drop_part'] = False
                    route.abort('failed'); return
            route.continue_()
        context.route('http**/*', intercept)
        page.goto(base + '/login?return=%2FAudio-Editor.html')
        page.locator('#admin-password').fill('local-test-password')
        page.locator('#admin-access-form button[type=submit]').click()
        page.wait_for_url('**/Audio-Editor.html')
        page.locator('#source-session-mode-device').click()
        page.locator('#processor-file').set_input_files(audio_file())
        page.locator('#source-session-use-local').click()
        page.locator('#open-local-speaker').click()
        page.wait_for_function("!document.getElementById('speaker-editor-render').disabled")
        page.locator('#speaker-editor-save').click()
        page.locator('#speaker-local-save-confirm').click()
        page.wait_for_function("document.getElementById('speaker-editor-status').textContent==='Все изменения сохранены'", timeout=60000)
        page.locator('#speaker-editor-render').click()
        page.wait_for_function("!document.getElementById('speaker-editor-archive-save').disabled", timeout=120000)
        def snapshot():
            return page.evaluate("""async()=>{const s=(await import('./scripts/speaker-editor.mjs')).getSpeakerSaveState();return {payload:s.payload, projectState:s.projectState, draft:s.draft, sha:s.candidate.sha256, url:document.getElementById('speaker-editor-download').href}}""")
        before = snapshot()
        page.locator('#speaker-editor-archive-save').click()
        page.locator('#speaker-editor-save-submit').click()
        page.wait_for_function("document.getElementById('speaker-editor-save-cancel').textContent==='Закрыть'", timeout=60000)
        assert snapshot() == before
        assert events['begin'] == 1
        page.locator('#speaker-editor-save-submit').click()
        page.wait_for_function("document.getElementById('speaker-editor-save-cancel').textContent==='Закрыть'", timeout=60000)
        assert snapshot() == before
        assert events['parts'][:2] == [1, 2]
        page.locator('#speaker-editor-save-cancel').click()
        page.locator('#speaker-editor-archive-save').click()
        page.locator('#speaker-editor-save-submit').click()
        page.wait_for_function("document.getElementById('speaker-editor-save-status').textContent.includes('сохранена')", timeout=120000)
        assert events['begin'] == 1, events
        assert events['parts'].count(1) == 1, events
        assert 'Версия 1' in page.locator('#speaker-editor-save-status').inner_text()
        assert not errors, errors
        print('Speaker dialog retry, reopen, preserved local state and single reservation: PASS')
        browser.close()

def run_lifecycle(base, scenario):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context()
        page = context.new_page()
        page.on('dialog', lambda dialog: dialog.accept())
        errors, events = [], {'begins': 0, 'parts': [], 'interrupt': True, 'block_job': False}
        page.on('pageerror', lambda error: errors.append(str(error)))
        def intercept(route):
            request = route.request
            parsed = urlparse(request.url)
            assert parsed.netloc == urlparse(base).netloc
            if request.method == 'POST' and parsed.path.endswith('/outputs/speaker/saves'):
                events['begins'] += 1
            if request.method == 'GET' and parsed.path.startswith('/v1/speaker-saves/') and events['block_job']:
                route.abort('failed'); return
            if request.method == 'PUT' and parsed.path.startswith('/v1/speaker-saves/') and '/parts/' in parsed.path:
                part = int(parsed.path.rsplit('/', 1)[1]); events['parts'].append(part)
                if part == 2 and events['interrupt']:
                    events['interrupt'] = False
                    route.abort('failed'); return
            route.continue_()
        context.route('http**/*', intercept)
        seed = context.request.post(base + '/__test/s13-seed?n=1&audio=3').json()
        page.goto(base + '/login?return=%2FAudio-Editor.html')
        page.locator('#admin-password').fill('local-test-password')
        page.locator('#admin-access-form button[type=submit]').click()
        page.wait_for_url('**/Audio-Editor.html')
        page.locator('#source-session-mode-archive').click()
        page.locator('#source-session-recent').click()
        page.locator(f'[data-session-id="{seed["primary"]}"]').get_by_role('button', name='Выбрать', exact=True).click()
        page.wait_for_function("!document.getElementById('open-local-speaker').disabled", timeout=60000)
        page.locator('#open-local-speaker').click()
        page.wait_for_function("!document.getElementById('speaker-editor-save').disabled", timeout=60000)
        page.locator('#speaker-editor-save').click()
        page.wait_for_function("document.getElementById('speaker-editor-status').textContent==='Все изменения сохранены'", timeout=60000)
        page.locator('#speaker-editor-render').click()
        page.wait_for_function("!document.getElementById('speaker-editor-archive-save').disabled", timeout=120000)
        page.locator('#speaker-editor-archive-save').click()
        page.locator('#speaker-editor-save-submit').click()
        page.wait_for_function("document.getElementById('speaker-editor-save-cancel').textContent==='Закрыть'", timeout=60000)
        assert events['parts'][:2] == [1, 2] and events['begins'] == 1, events
        page.locator('#speaker-editor-save-cancel').click()
        recovery = page.locator('#source-session-recovery-list')
        try: recovery.wait_for(state='visible', timeout=5000)
        except Exception:
            print('DEBUG recovery', scenario, recovery.get_attribute('hidden'), recovery.inner_text(), context.request.get(base + '/v1/archive-attention').text(), page.locator('#speaker-editor-save-status').inner_text(), flush=True)
            raise
        for width in (320, 390, 768, 1280):
            page.set_viewport_size({'width': width, 'height': 900})
            assert recovery.is_visible() and not page.evaluate('document.documentElement.scrollWidth > innerWidth'), width
        if scenario == 'discard':
            recovery.get_by_role('button', name='Удалить незавершённое сохранение', exact=True).click()
            page.wait_for_function("document.getElementById('source-session-recovery-list').hidden", timeout=30000)
        elif scenario == 'resume':
            recovery.get_by_role('button', name='Продолжить передачу', exact=True).click()
            page.wait_for_function("document.getElementById('source-session-recovery-list').hidden", timeout=120000)
        elif scenario == 'external':
            attention = context.request.get(base + '/v1/archive-attention').json()
            transaction = next(t for t in attention['transactions'] if t['sessionId'] == seed['primary'] and t['workflow'] == 'speaker')
            other = browser.new_context()
            response = other.request.post(base + '/v1/session/login', headers={'Origin': base}, data={'password': 'local-test-password'})
            assert response.ok
            csrf = other.request.get(base + '/v1/session').json()['csrfToken']
            response = other.request.post(base + '/v1/speaker-saves/' + transaction['transactionId'] + '/discard',
                headers={'Origin': base, 'X-CSRF-Token': csrf}, data={'idempotencyKey': 'synthetic-other-device-discard'})
            assert response.ok, response.text()
            other.close()
            # Simulate an independently refreshed canonical session while retaining the local editor.
            page.evaluate("""async id => {const session=await (await fetch('/v1/source-sessions/'+id)).json();
                (await import('./scripts/speaker-editor.mjs')).updateSpeakerSession(session);} """, seed['primary'])
        elif scenario == 'unknown':
            events['block_job'] = True
            page.evaluate("""async id => {const session=await (await fetch('/v1/source-sessions/'+id)).json();
                (await import('./scripts/speaker-editor.mjs')).updateSpeakerSession(session);} """, seed['primary'])
        else:
            raise AssertionError(scenario)
        # Create a new, canonical candidate without reloading the editor.
        page.locator('#speaker-editor-save').click()
        page.wait_for_function("document.getElementById('speaker-editor-status').textContent==='Все изменения сохранены'", timeout=60000)
        # A rendering change makes this candidate distinct from the interrupted one.
        page.locator('.speaker-dsp input').first.uncheck()
        page.locator('#speaker-editor-save').click()
        page.wait_for_function("document.getElementById('speaker-editor-status').textContent==='Все изменения сохранены'", timeout=60000)
        page.locator('#speaker-editor-render').click()
        page.wait_for_function("!document.getElementById('speaker-editor-archive-save').disabled", timeout=120000)
        page.locator('#speaker-editor-archive-save').click()
        if scenario == 'unknown':
            page.wait_for_function("document.getElementById('speaker-editor-archive-unavailable').textContent.includes('незавершённое сохранение')", timeout=30000)
            assert events['begins'] == 1
            assert not page.locator('#speaker-editor-save-dialog').is_visible()
        else:
            page.locator('#speaker-editor-save-dialog').wait_for(state='visible')
            page.locator('#speaker-editor-save-submit').click()
            page.wait_for_function("document.getElementById('speaker-editor-save-status').textContent.includes('сохранена')", timeout=120000)
            assert 'Версия 2' in page.locator('#speaker-editor-save-status').inner_text()
            assert events['begins'] == 2, events
        assert not errors, errors
        print(f'Speaker lifecycle {scenario}: PASS')
        browser.close()

def run_definite_rejection(base, prior_unknown=False):
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context()
        page = context.new_page()
        errors, events = [], {'begins': 0, 'status': None, 'body': None}
        page.on('pageerror', lambda error: errors.append(str(error)))
        def intercept(route):
            request = route.request
            path = urlparse(request.url).path
            assert urlparse(request.url).netloc == urlparse(base).netloc
            if request.method == 'POST' and path.endswith('/outputs/speaker/saves'):
                events['begins'] += 1
                if prior_unknown and events['begins'] == 1:
                    route.abort('failed'); return
                if events['begins'] == (2 if prior_unknown else 1):
                    events['body'] = request.post_data_json
                    session_id = path.split('/')[3]
                    other = browser.new_context()
                    assert other.request.post(base + '/v1/session/login', headers={'Origin': base},
                                              data={'password': 'local-test-password'}).ok
                    csrf = other.request.get(base + '/v1/session').json()['csrfToken']
                    current = other.request.get(base + '/v1/source-sessions/' + session_id).json()
                    changed = other.request.patch(base + '/v1/source-sessions/' + session_id,
                        headers={'Origin': base, 'X-CSRF-Token': csrf}, data={'expectedRevision': current['revision'],
                        'patch': {'title': 'Synthetic concurrent change'}, 'idempotencyKey': 'synthetic-definite-conflict'})
                    assert changed.ok, changed.text()
                    response = route.fetch()
                    events['status'] = response.status
                    assert response.status == 409 and response.json()['code'] == 'canonical_changed', response.text()
                    route.fulfill(response=response)
                    other.close()
                    return
            route.continue_()
        context.route('http**/*', intercept)
        seed = context.request.post(base + '/__test/s13-seed?n=1&audio=3').json()
        page.goto(base + '/login?return=%2FAudio-Editor.html')
        page.locator('#admin-password').fill('local-test-password')
        page.locator('#admin-access-form button[type=submit]').click()
        page.wait_for_url('**/Audio-Editor.html')
        page.locator('#source-session-mode-archive').click()
        page.locator('#source-session-recent').click()
        page.locator(f'[data-session-id="{seed["primary"]}"]').get_by_role('button', name='Выбрать', exact=True).click()
        page.locator('#open-local-speaker').click()
        page.wait_for_function("!document.getElementById('speaker-editor-save').disabled", timeout=60000)
        page.locator('#speaker-editor-save').click()
        page.wait_for_function("document.getElementById('speaker-editor-status').textContent==='Все изменения сохранены'", timeout=60000)
        page.locator('#speaker-editor-render').click()
        page.wait_for_function("!document.getElementById('speaker-editor-archive-save').disabled", timeout=120000)
        page.locator('#speaker-editor-archive-save').click()
        page.locator('#speaker-editor-save-submit').click()
        page.wait_for_function("document.getElementById('speaker-editor-save-cancel').textContent==='Закрыть'", timeout=60000)
        if prior_unknown:
            assert events['begins'] == 1 and events['status'] is None
            page.locator('#speaker-editor-save-submit').click()
            page.wait_for_function("document.getElementById('speaker-editor-save-cancel').textContent==='Закрыть'", timeout=60000)
        assert events['status'] == 409 and events['begins'] == (2 if prior_unknown else 1)
        key = events['body']['idempotencyKey']
        digest = list(hashlib.sha256(f"publication:speaker:{seed['primary']}:{key}".encode()).hexdigest()[:32])
        digest[12] = '5'; digest[16] = '89ab'[int(digest[16], 16) & 3]
        raw = ''.join(digest)
        job_id = f'{raw[:8]}-{raw[8:12]}-{raw[12:16]}-{raw[16:20]}-{raw[20:]}'
        assert context.request.get(base + '/v1/speaker-saves/' + job_id).status == 404
        assert not [t for t in context.request.get(base + '/v1/archive-attention').json()['transactions']
                    if t['sessionId'] == seed['primary'] and t['workflow'] == 'speaker']
        page.locator('#speaker-editor-save-cancel').click()
        page.evaluate("""async id => {const session=await (await fetch('/v1/source-sessions/'+id)).json();
            (await import('./scripts/speaker-editor.mjs')).updateSpeakerSession(session);} """, seed['primary'])
        page.locator('.speaker-dsp input').first.uncheck()
        page.locator('#speaker-editor-save').click()
        page.wait_for_function("document.getElementById('speaker-editor-status').textContent==='Все изменения сохранены'", timeout=60000)
        page.locator('#speaker-editor-render').click()
        page.wait_for_function("!document.getElementById('speaker-editor-archive-save').disabled", timeout=120000)
        page.locator('#speaker-editor-archive-save').click()
        if prior_unknown:
            page.wait_for_function("document.getElementById('speaker-editor-archive-unavailable').textContent.includes('незавершённое сохранение')", timeout=30000)
            assert not page.locator('#speaker-editor-save-dialog').is_visible()
            assert events['begins'] == 2
            current = context.request.get(base + '/v1/source-sessions/' + seed['primary']).json()
            assert current['workflows']['speaker']['nextVersion'] == 1
            assert len(current['workflows']['speaker']['outputs']) == 0
            print('Speaker prior uncertain response followed by conflict remains blocked: PASS')
        else:
            page.locator('#speaker-editor-save-dialog').wait_for(state='visible', timeout=30000)
            page.locator('#speaker-editor-save-submit').click()
            page.wait_for_function("document.getElementById('speaker-editor-save-status').textContent.includes('сохранена')", timeout=120000)
            assert 'Версия 1' in page.locator('#speaker-editor-save-status').inner_text()
            assert events['begins'] == 2
            current = context.request.get(base + '/v1/source-sessions/' + seed['primary']).json()
            assert current['workflows']['speaker']['nextVersion'] == 2
            assert len(current['workflows']['speaker']['outputs']) == 1
            print('Speaker definitive pre-reservation conflict, canonical absence and new candidate: PASS')
        assert context.request.get(base + '/v1/speaker-saves/' + job_id).status == 404
        assert not errors, errors
        browser.close()

if __name__ == '__main__':
    for scenario in ('retry', 'discard', 'resume', 'external', 'unknown', 'definite', 'unknown_then_conflict'):
        with synthetic_preview() as base:
            if scenario == 'retry': run_retry(base)
            elif scenario == 'definite': run_definite_rejection(base)
            elif scenario == 'unknown_then_conflict': run_definite_rejection(base, prior_unknown=True)
            else: run_lifecycle(base, scenario)
