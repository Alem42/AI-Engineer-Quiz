"""Optional end-to-end checks. Run pytest tests/browser_smoke.py after installing Chromium."""
import csv
import os
import re
import socket
import subprocess
import sys
import time
import urllib.request

import pytest
from playwright.sync_api import expect, sync_playwright


@pytest.fixture(scope="module")
def site(tmp_path_factory):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    env = dict(os.environ, KEEPSTACK_DATA_DIR=str(tmp_path_factory.mktemp("catalog")),
               KEEPSTACK_HOST="127.0.0.1", KEEPSTACK_PORT=str(port),
               KEEPSTACK_AI_ENABLED="false", KEEPSTACK_OCR_ENABLED="false")
    cmd = [sys.executable, "-m", "keepstack"]
    subprocess.run([*cmd, "seed"], env=env, check=True)
    process = subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL)
    try:
        for _ in range(100):
            if process.poll() is not None:
                pytest.fail("Server exited during startup")
            try:
                with urllib.request.urlopen(base + "/healthz", timeout=0.3) as response:
                    if response.read() == b"ok":
                        break
            except OSError:
                time.sleep(0.1)
        else:
            pytest.fail("Server failed to start")
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            yield base, browser
            browser.close()
    finally:
        process.terminate()
        process.wait(timeout=10)


@pytest.fixture
def page(site):
    base, browser = site
    tab = browser.new_page(viewport={"width": 1366, "height": 900})
    tab.set_default_timeout(5000)
    errors = []
    tab.on("pageerror", lambda error: errors.append(str(error)))
    tab.goto(base)
    tab.click("#login-form button")
    tab.wait_for_selector("#grid .card")
    yield tab
    tab.close()
    assert not errors


def download(page, selector):
    with page.expect_download() as result:
        page.click(selector)
    return result.value


def export(page):
    file = download(page, "#export-csv")
    assert file.suggested_filename.endswith(".csv")
    with file.path().open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream)
        assert "uuid" in reader.fieldnames
        return list(reader)


def test_edit_draft_and_original_download(page):
    page.fill("#search", "quarterly")
    page.select_option("#media-filter", "document")
    page.click("#grid .card")
    file = download(page, "#d-download")
    assert file.suggested_filename == "quarterly_report.txt"
    assert "本季度" in file.path().read_text(encoding="utf-8")
    original = page.input_value("#e-title")
    page.fill("#e-title", "Unsaved title")
    page.fill("#e-description", "Keep this draft")
    page.fill("#tag-add", 'trial/port, "A"')
    page.press("#tag-add", "Enter")
    tag = page.locator('[data-tag^="trial/port"]')
    expect(tag).to_be_visible()
    expect(page.locator("#e-title")).to_have_value("Unsaved title")
    tag.click()
    expect(tag).to_have_count(0)
    expect(page.locator("#e-description")).to_have_value("Keep this draft")
    page.route("**/api/assets/*", lambda route: route.fulfill(status=500), times=1)
    page.click("#d-save")
    expect(page.locator("#toast")).to_contain_text("Save failed")
    expect(page.locator("#e-title")).to_have_value("Unsaved title")
    page.click("#d-save")
    expect(page.locator(".detail-title")).to_have_text("Unsaved title")
    page.fill("#e-title", original)
    page.fill("#e-description", "")
    page.click("#d-save")
    expect(page.locator(".detail-title")).to_have_text(original)
    page.click("#drawer-close")
    expect(page.locator("#drawer")).to_be_hidden()


def test_detail_error_retry_and_session_expiry(page):
    page.route("**/api/assets/*/similar", lambda r: r.fulfill(status=500), times=1)
    page.route(re.compile(r"/api/assets/[^/?]+$"), lambda r: r.fulfill(status=500), times=1)
    page.locator(".card").first.click()
    page.click("#drawer-body button")
    expect(page.locator("#e-title")).to_be_visible()
    expect(page.locator("#similar")).to_contain_text("Section unavailable")
    page.click("#similar button")
    expect(page.locator("#similar button img").first).to_be_visible()
    page.route("**/api/assets/*/file", lambda r: r.fulfill(status=401), times=1)
    page.click("#d-download")
    expect(page.locator("#login-error")).to_contain_text("expired")
    expect(page.locator("#drawer")).to_be_hidden()
    expect(page.locator("body")).not_to_have_class("modal-open")
    page.click("#login-form button")
    expect(page.locator("#result-title")).to_have_text("24 matches")


def test_mobile_navigation_and_binary_json(page):
    page.set_viewport_size({"width": 390, "height": 844})
    page.click('[data-view="collections"]')
    expect(page.locator(".collection-card")).to_have_count(3)
    page.click('[data-view="library"]')
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    # Original files can be JSON too. Preserve their exact bytes.
    payload = b'{ "title": "notes" }\n'
    page.click("#btn-upload")
    page.set_input_files("#file-input", {"name": "exact.json", "mimeType": "application/json", "buffer": payload})
    page.wait_for_selector(".upload-item.ok")
    page.click("#upload-cancel")
    page.fill("#search", "exact")
    expect(page.locator("#result-title")).to_have_text("1 match")
    page.click("#grid .card")
    assert download(page, "#d-download").path().read_bytes() == payload
    page.once("dialog", lambda d: d.accept())
    page.click("#d-delete")
    expect(page.locator("#result-title")).to_have_text("0 matches")
