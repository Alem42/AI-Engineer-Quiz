"""Search and discovery.

Three complementary modes over one catalog:

  * keyword  - FTS5 full-text across title, description, tags, metadata
  * filter   - structured filters (media type, collection, required and excluded tags)
  * semantic - embedding cosine ranking ("natural language" / more-like-this)

Facet counts cover the full active catalog, independent of the result total.
"""
from __future__ import annotations

import json
import sqlite3
from typing import Optional, Sequence

from . import ai
from .db import get_conn

SORTS = {
    "newest": "a.created_at DESC, a.id DESC",
    "oldest": "a.created_at ASC, a.id ASC",
    "name": "a.title ASC, a.id ASC",
    "largest": "a.size DESC, a.id DESC",
}

CARD_FIELDS = ("id", "uuid", "title", "filename", "media_type", "mime_type", "ext",
               "size", "width", "height", "alt_text", "status", "created_at")
TAG_LIST = """(SELECT json_group_array(name) FROM (
                  SELECT t.name FROM asset_tags at JOIN tags t ON t.id = at.tag_id
                  WHERE at.asset_id = a.id ORDER BY t.name
              )) AS tags"""


def _fts_query(q: str) -> str:
    """Turn user text into a safe FTS5 prefix query."""
    terms = [t for t in "".join(c if c.isalnum() or c.isspace() else " " for c in q).split() if t]
    return " ".join(f'"{t}"*' for t in terms)


def _query_parts(
    *,
    q: str = "",
    media_type: Optional[str] = None,
    tag: Optional[str] = None,
    include_tags: Sequence[str] = (),
    exclude_tags: Sequence[str] = (),
    collection_id: Optional[int] = None,
    sort: str = "newest",
) -> tuple[str, list, str]:
    """Build one row per matching asset. Bind values in predicate order."""
    where = ["a.status = 'active'"]
    params: list = []
    if q.strip():
        terms = _fts_query(q)
        if terms:
            where.append("a.id IN (SELECT rowid FROM asset_fts WHERE asset_fts MATCH ?)")
            params.append(terms)
        else:
            where.append("0")  # Punctuation alone cannot form a valid MATCH expression.
    if media_type:
        where.append("a.media_type = ?")
        params.append(media_type)
    if collection_id is not None:
        where.append("a.id IN (SELECT asset_id FROM collection_assets WHERE collection_id = ?)")
        params.append(collection_id)

    required = {t.strip().lower() for t in (*include_tags, tag or "") if t.strip()}
    excluded = {t.strip().lower() for t in exclude_tags if t.strip()}
    if required & excluded:
        return "0", [], SORTS[sort]
    for names, exclude in ((required, False), (excluded, True)):
        if not names:
            continue
        slots = ", ".join("?" for _ in names)
        matches = f"""SELECT at.asset_id FROM asset_tags at
                      WHERE at.tag_id IN (SELECT id FROM tags WHERE name IN ({slots}))"""
        params.extend(sorted(names))
        if exclude:
            where.append(f"a.id NOT IN ({matches})")
        else:
            # Each (asset_id, tag_id) is unique, so count equals distinct matches.
            where.append(f"a.id IN ({matches} GROUP BY at.asset_id HAVING COUNT(*) = ?)")
            params.append(len(names))

    return " AND ".join(where), params, SORTS[sort]


def search(*, q: str = "", mode: str = "keyword", limit: int = 60, offset: int = 0,
           include_facets: bool = True, **filters) -> dict:
    conn = get_conn()
    if mode == "semantic" and q.strip():
        where, params, _ = _query_parts(**filters)
        return _semantic_search(q, where, params, limit, offset)

    where, params, order = _query_parts(q=q, **filters)
    total = conn.execute(f"SELECT COUNT(*) FROM assets a WHERE {where}", params).fetchone()[0]
    fields = ", ".join(f"a.{name}" for name in CARD_FIELDS)
    rows = conn.execute(
        f"SELECT {fields}, {TAG_LIST} FROM assets a WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
        [*params, limit, offset],
    ).fetchall()

    return {
        "total": total,
        "items": [dict(r, tags=json.loads(r["tags"])) for r in rows],
        "facets": _facets("active") if include_facets else None,
        "mode": mode,
    }


def export_rows(**filters) -> sqlite3.Cursor:
    """Use the same ordered matches without paging or loading asset blobs."""
    where, params, order = _query_parts(**filters)
    return get_conn().execute(
        f"""SELECT a.uuid, a.title, a.description, a.filename, a.media_type,
                   {TAG_LIST}, a.created_at
            FROM assets a WHERE {where} ORDER BY {order}""",
        params,
    )


def _semantic_search(q, where, params, limit, offset) -> dict:
    conn = get_conn()
    qvec = ai.embed(q)
    rows = conn.execute(
        f"SELECT a.* FROM assets a WHERE {where} AND a.embedding IS NOT NULL", params
    ).fetchall()
    scored = []
    for r in rows:
        score = ai.cosine(qvec, ai.unpack_embedding(r["embedding"]))
        scored.append((score, r))
    scored.sort(key=lambda x: x[0], reverse=True)
    page = scored[offset:offset + limit]
    items = []
    for score, r in page:
        card = _card(dict(r))
        card["score"] = round(score, 4)
        items.append(card)
    return {"total": len(scored), "items": items, "facets": _facets("active"), "mode": "semantic"}


def more_like(asset_id: int, limit: int = 12) -> list[dict]:
    conn = get_conn()
    base = conn.execute("SELECT embedding FROM assets WHERE id = ?", (asset_id,)).fetchone()
    if not base or not base["embedding"]:
        return []
    bvec = ai.unpack_embedding(base["embedding"])
    rows = conn.execute(
        "SELECT * FROM assets WHERE id != ? AND status = 'active' AND embedding IS NOT NULL",
        (asset_id,),
    ).fetchall()
    scored = [(ai.cosine(bvec, ai.unpack_embedding(r["embedding"])), r) for r in rows]
    scored.sort(key=lambda x: x[0], reverse=True)
    out = []
    for score, r in scored[:limit]:
        card = _card(dict(r))
        card["score"] = round(score, 4)
        out.append(card)
    return out


def _facets(status: str) -> dict:
    conn = get_conn()
    media = conn.execute(
        "SELECT media_type, COUNT(*) c FROM assets WHERE status = ? GROUP BY media_type ORDER BY c DESC",
        (status,),
    ).fetchall()
    tags = conn.execute(
        """SELECT t.name, COUNT(*) c FROM tags t
           JOIN asset_tags at ON at.tag_id = t.id
           JOIN assets a ON a.id = at.asset_id AND a.status = ?
           GROUP BY t.name ORDER BY c DESC LIMIT 25""",
        (status,),
    ).fetchall()
    return {
        "media_types": [{"value": r["media_type"], "count": r["c"]} for r in media],
        "tags": [{"value": r["name"], "count": r["c"]} for r in tags],
    }


def _card(a: dict) -> dict:
    """Compact asset representation for grid/list views."""
    return {key: a[key] for key in CARD_FIELDS}
