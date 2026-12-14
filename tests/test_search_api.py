"""Exercise search through the HTTP API with a fresh, isolated catalog."""
import csv
import io
import json
import threading
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from keepstack import db, ingest
from keepstack.app import app
from keepstack.config import Config, config


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("KEEPSTACK_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("KEEPSTACK_AI_ENABLED", "false")
    monkeypatch.setenv("KEEPSTACK_OCR_ENABLED", "false")
    monkeypatch.setattr(config, "__dict__", vars(Config()))
    monkeypatch.setattr(db, "_local", threading.local())
    with TestClient(app) as http:
        credentials = {"username": config.admin_user, "password": config.admin_password}
        token = http.post("/api/auth/login", json=credentials).json()["token"]
        http.headers["Authorization"] = f"Bearer {token}"
        yield http
    db.get_conn().close()


FILTERS = {
    "q": '  "Harbor"*  ',
    "collection_id": 1,
    "media_type": "image",
    "include_tag": [" Approved ", "campaign", "APPROVED"],
    "exclude_tag": ["Internal", "draft"],
}


@pytest.fixture
def catalog(client):
    conn = db.get_conn()
    conn.execute("INSERT INTO collections (uuid, name, created_at) VALUES ('c', 'Port', '2026-01-01')")

    def add(key, day=2, *, title="Harbor", tags="approved campaign",
            media="image", status="active", member=True):
        created = f"2026-01-{day:02d}T00:00:00+00:00"
        aid = conn.execute(
            """INSERT INTO assets (uuid, sha256, filename, title, media_type, status,
                                   storage_key, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (key, key, f"{key}.jpg", title, media, status, key, created, created),
        ).lastrowid
        if member:
            conn.execute("INSERT INTO collection_assets (collection_id, asset_id) VALUES (1, ?)", (aid,))
        ingest._set_tags(conn, aid, [(name, 1.0) for name in tags.split()], "manual")
        ingest.reindex_fts(aid)

    # Three tied rows span page boundaries. Insertion, date and FTS rank differ.
    add("a")
    add("b", 3)
    add("c", title="Harbor harbor harbor")
    add("d", 1)
    add("e")
    add("private", tags="approved campaign internal")
    add("unfinished", tags="approved campaign draft")
    add("partial", tags="approved campaigner")
    add("missing", tags="campaign")
    add("other", title="Forest")
    add("outside", member=False)
    add("movie", media="video")
    add("gone", status="deleted")
    add("archived", status="archived")
    return client


def page(client, **params):
    response = client.get("/api/assets", params=params)
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize(("sort", "expected"), [("oldest", "daceb"), ("newest", "becad")])
def test_intersection_and_stable_pages(catalog, sort, expected):
    found = []
    for offset in (0, 2, 4, 6):
        data = page(catalog, **FILTERS, sort=sort, limit=2, offset=offset)
        assert data["total"] == 5
        assert len(data["items"]) == len(expected[offset:offset + 2])
        found.extend(row["uuid"] for row in data["items"])
    assert found == list(expected)


def test_keyword_and_tag_edges(catalog):
    assert page(catalog, q=" \t ")["total"] == 12
    assert page(catalog, q='+"() - * !!!')["total"] == 0
    assert page(catalog, q="harb", tag="APPROVED", media_type="video")["total"] == 1
    assert page(catalog, include_tag="unknown")["total"] == 0
    assert page(catalog, include_tag="approved", exclude_tag="APPROVED")["total"] == 0
    assert page(catalog, exclude_tag=["draft", "internal", "DRAFT"])["total"] == 10


def test_invalid_parameters(client):
    for params in ({"limit": 0}, {"limit": -1}, {"limit": 201}, {"offset": -1},
                   {"offset": 2**63}, {"offset": "x"}, {"sort": "bad"}, {"status": "deleted"}):
        assert client.get("/api/assets", params=params).status_code == 422


def export(client, **params):
    response = client.get("/api/assets/export.csv", params=params)
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers["content-disposition"]
    reader = csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"), newline=""))
    assert reader.fieldnames == ["uuid", "title", "description", "filename",
                                 "media_type", "tags", "created_at"]
    return list(reader)


@pytest.mark.parametrize("sort", ["oldest", "newest"])
def test_export_matches_concatenated_pages(catalog, sort):
    expected = [row["uuid"] for offset in (0, 2, 4)
                for row in page(catalog, **FILTERS, sort=sort, limit=2, offset=offset)["items"]]
    rows = export(catalog, **FILTERS, sort=sort, limit=2, offset=2)
    assert [row["uuid"] for row in rows] == expected
    assert all(json.loads(row["tags"]) == ["approved", "campaign"] for row in rows)


def test_export_auth_and_empty_header(catalog):
    assert export(catalog, include_tag="approved", exclude_tag="approved") == []
    catalog.headers.pop("Authorization")
    for path in ("/api/assets", "/api/assets/export.csv"):
        assert catalog.get(path).status_code == 401


def test_export_exceeds_page_and_buffer_limits(client):
    with db.transaction() as conn:
        conn.executemany(
            """INSERT INTO assets (uuid, sha256, filename, title, storage_key, created_at, updated_at)
               VALUES (?, 'hash', 'file.txt', ?, 'key', '2026-01-01', '2026-01-01')""",
            [(str(i), "海" * 400) for i in range(205)],
        )
    rows = export(client)
    assert [row["uuid"] for row in rows] == [str(i) for i in reversed(range(205))]
    assert all(json.loads(row["tags"]) == [] for row in rows)


def test_edit_reindexes_title_description_and_tags(client):
    upload = client.post("/api/assets", files={"files": ("port.txt", b"logbook", "text/plain")})
    uuid = upload.json()["created"][0]["uuid"]
    path = f"/api/assets/{uuid}"
    old = dict(title="Lighthouse", description="Breakwater")
    new = dict(title='Harbor, "港口"', description='港区, "东岸"\r\nJetty\n日出')
    assert client.patch(path, json=old).status_code == 200
    assert page(client, q="lighthouse breakwater")["total"] == 1
    assert client.patch(path, json=new).status_code == 200
    for term in old.values():
        assert page(client, q=term)["total"] == 0
        assert export(client, q=term) == []

    name = '宣传, "岸线"/Pier + #1'
    assert client.post(f"{path}/tags", json={"name": name}).status_code == 200
    params = dict(q="harbor jetty pier", include_tag=name)
    assert page(client, **params)["items"][0]["title"] == new["title"]
    row, = export(client, **params)
    assert row["title"] == new["title"] and row["description"] == new["description"]
    assert json.loads(row["tags"]) == [name.lower()]
    assert client.delete(f"{path}/tags/{quote(name, safe='')}").status_code == 200
    assert page(client, q="pier")["total"] == 0
    assert export(client, q="pier") == []
    assert page(client, include_tag=name)["total"] == 0
    assert json.loads(export(client, q="jetty")[0]["tags"]) == []

    # Browsers normalize ".." in paths. The UI deletes by query parameter instead.
    assert client.post(f"{path}/tags", json={"name": ".."}).status_code == 200
    assert page(client, include_tag="..")["total"] == 1
    assert client.delete(f"{path}/tags", params={"name": ".."}).status_code == 200
    assert page(client, include_tag="..")["total"] == 0
    assert page(client)["total"] == 1
