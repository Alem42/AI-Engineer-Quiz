"""Generate a synthetic demo catalog so a fresh install has content.

All sample media is generated on the fly (gradients, shapes, labelled
cards) so there is no bundled binary and nothing proprietary. Run with::

    python -m keepstack seed
"""
from __future__ import annotations

import io
import math
import random
import uuid
import wave

from PIL import Image, ImageDraw, ImageFont

from . import ingest
from .auth import hash_password
from .audit import now_iso
from .config import config
from .db import get_conn, init_db, transaction

_PALETTES = [
    ((94, 132, 247), (24, 28, 38)), ((70, 192, 138), (18, 30, 26)),
    ((242, 96, 122), (34, 18, 24)), ((220, 160, 60), (32, 26, 14)),
    ((150, 110, 220), (24, 18, 34)), ((60, 180, 200), (14, 28, 30)),
]
_SUBJECTS = [
    ("City skyline at dusk", ["architecture", "city", "skyline"]),
    ("Mountain trail map", ["map", "outdoors", "terrain"]),
    ("Quarterly report cover", ["document", "report", "finance"]),
    ("Public transit poster", ["poster", "transit", "civic"]),
    ("Harbor survey photo", ["coast", "survey", "environment", "approved", "campaign"]),
    ("Heritage building facade", ["heritage", "architecture", "history"]),
    ("Park event banner", ["event", "park", "community"]),
    ("Census infographic", ["infographic", "data", "census"]),
    ("Harbor watershed diagram", ["diagram", "water", "environment", "approved", "campaign"]),
    ("Municipal logo mark", ["logo", "brand", "civic"]),
    ("Road maintenance notice", ["notice", "roads", "public-works"]),
    ("Library reading room", ["library", "interior", "culture"]),
]


def _make_image(idx: int, label: str, rng: random.Random) -> bytes:
    fg, bg = _PALETTES[idx % len(_PALETTES)]
    w, h = rng.choice([(1200, 800), (800, 1200), (1000, 1000)])
    img = Image.new("RGB", (w, h), bg)
    draw = ImageDraw.Draw(img)
    # soft geometric composition
    for _ in range(6):
        x0, y0 = rng.randint(-100, w), rng.randint(-100, h)
        r = rng.randint(120, 480)
        shade = tuple(min(255, c + rng.randint(-30, 40)) for c in fg)
        draw.ellipse([x0, y0, x0 + r, y0 + r], fill=shade)
    draw.rectangle([0, h - 150, w, h], fill=(0, 0, 0))
    try:
        font = ImageFont.truetype("arial.ttf", 44)
    except Exception:
        font = ImageFont.load_default()
    # Centered so the caption survives the square centre-crop used by thumbnails.
    draw.text((w / 2, h - 75), label, font=font, fill=(255, 255, 255), anchor="mm")
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=88)
    return buf.getvalue()


def _chime() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        for hz in (440, 660):
            audio.writeframes(bytes(128 + int(40 * math.sin(math.tau * hz * i / 8000))
                                    for i in range(4000)))
    return buf.getvalue()


def run_seed() -> None:
    init_db()
    conn = get_conn()
    # ensure admin exists (startup hook normally does this, but seed runs standalone)
    if not conn.execute("SELECT COUNT(*) c FROM users").fetchone()["c"]:
        conn.execute(
            "INSERT INTO users (username, email, full_name, password_hash, role, is_active, created_at) "
            "VALUES (?,?,'Administrator',?, 'admin', 1, ?)",
            (config.admin_user, config.admin_email, hash_password(config.admin_password), now_iso()))
        conn.commit()
    admin = dict(conn.execute("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").fetchone())

    # demo collaborators
    for uname, role in [("curator", "editor"), ("contributor", "contributor"), ("viewer", "viewer")]:
        if not conn.execute("SELECT 1 FROM users WHERE username=?", (uname,)).fetchone():
            conn.execute(
                "INSERT INTO users (username, password_hash, role, is_active, created_at) VALUES (?,?,?,1,?)",
                (uname, hash_password("demo1234"), role, now_iso()))
    conn.commit()

    created = []
    rng = random.Random(7)
    print("Generating synthetic assets...")
    for i, (label, tags) in enumerate(_SUBJECTS):
        for variant in range(2):  # two variants each -> 24 assets
            # Keep the image sequence identical to earlier releases for blob deduplication.
            data = _make_image(i + variant, label, rng)
            filename = f"{label.lower().replace(' ', '_')}_{variant+1}.jpg"
            title = label if variant == 0 else f"{label} (alt)"
            if variant and "report" in tags:
                filename, title = "quarterly_report.txt", "Quarterly report notes"
                data = "Quarterly report, Q1\n本季度项目摘要\n".encode()
            elif variant and "park" in tags:
                filename, title, data = "park_chime.wav", "Park event chime", _chime()
            asset = ingest.ingest_stream(io.BytesIO(data), filename, user=admin, title=title)
            # One of the four campaign images is for internal use only.
            extra = ["internal"] if variant and "diagram" in tags else []
            if not asset.get("duplicate"):
                with transaction() as conn:
                    ingest._set_tags(conn, asset["id"], [(t, 1.0) for t in tags + extra], "manual")
                    ingest.update_fts(conn, asset["id"])
                ingest.refresh_embedding(asset["id"])
            created.append(asset["id"])

    # collections
    cols = {}
    for name, desc in [("Civic Communications", "Posters, banners, notices for public outreach"),
                       ("Environment & Survey", "Coastal, watershed, and terrain imagery"),
                       ("Heritage & Culture", "Buildings, libraries, and cultural assets")]:
        uid = str(uuid.uuid5(uuid.NAMESPACE_URL, "keepstack:demo:" + name))
        existing = conn.execute(
            "SELECT id FROM collections WHERE uuid=? OR (name=? AND description=?) ORDER BY id LIMIT 1",
            (uid, name, desc)).fetchone()
        if existing:
            cols[name] = existing["id"]
        else:
            cols[name] = conn.execute(
                "INSERT INTO collections (uuid, name, description, created_by, created_at) VALUES (?,?,?,?,?)",
                (uid, name, desc, admin["id"], now_iso())).lastrowid
    conn.commit()
    # distribute assets across collections by tag affinity
    for aid in created:
        row = conn.execute(
            "SELECT GROUP_CONCAT(t.name) g FROM asset_tags at JOIN tags t ON t.id=at.tag_id WHERE at.asset_id=?",
            (aid,)).fetchone()
        g = (row["g"] or "")
        target = None
        if any(k in g for k in ("civic", "poster", "notice", "event", "logo", "transit", "roads")):
            target = cols["Civic Communications"]
        elif any(k in g for k in ("environment", "coast", "water", "survey", "terrain", "outdoors")):
            target = cols["Environment & Survey"]
        elif any(k in g for k in ("heritage", "history", "library", "culture")):
            target = cols["Heritage & Culture"]
        if target:
            conn.execute("INSERT OR IGNORE INTO collection_assets (collection_id, asset_id, added_at) VALUES (?,?,?)",
                         (target, aid, now_iso()))
    conn.commit()

    print(f"Seeded {len(created)} assets, {len(cols)} collections, and demo users.")
    print(f"Sign in as {admin['username']} (also: curator, contributor, viewer / demo1234).")


if __name__ == "__main__":
    run_seed()
