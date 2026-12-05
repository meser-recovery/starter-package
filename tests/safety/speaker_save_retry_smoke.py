#!/usr/bin/env python3
"""Synthetic loopback-only Speaker retry through the real editor and Gateway."""
import io
import math
import struct
import wave
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

BASE = 'http://localhost:4193'


def audio_file():
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000)
        audio.writeframes(b''.join(struct.pack('<h', int(3000 * math.sin(i * 330 * 2 * math.pi / 8000))) for i in range(24000)))
    return {'name': 'synthetic.wav', 'mimeType': 'audio/wav', 'buffer': stream.getvalue()}


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context()
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        events = {'begin': 0, 'parts': [], 'drop_begin': True, 'drop_part': True}
        def intercept(route):
            request = route.request
            assert urlparse(request.url).hostname in ('localhost', '127.0.0.1')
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
        page.goto(BASE + '/login?return=%2FAudio-Editor.html')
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

if __name__ == '__main__': main()
