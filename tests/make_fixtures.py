"""Makes the test images and writes the expected numbers before any browser sees them.

The expected counts come from the source arrays here, not from the tool under test.
Run: python3 tests/make_fixtures.py
"""
import io
import json
import struct
import zlib
from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).parent / "fixtures"
OUT.mkdir(exist_ok=True)
SIG = b"\x89PNG\r\n\x1a\n"
manifest = []


def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def png(width, height, depth, color, rows, extra=b"", level=6):
    raw = b"".join(b"\0" + r for r in rows)
    head = struct.pack(">IIBBBBB", width, height, depth, color, 0, 0, 0)
    return SIG + chunk(b"IHDR", head) + extra + chunk(b"IDAT", zlib.compress(raw, level)) + chunk(b"IEND", b"")


def expected(alpha):
    h, w = alpha.shape
    ys, xs = np.nonzero(alpha)
    return {
        "width": w, "height": h,
        "clear": int((alpha == 0).sum()), "semi": int(((alpha > 0) & (alpha < 255)).sum()), "opaque": int((alpha == 255).sum()),
        "minAlpha": int(alpha.min()),
        "bounds": None if not len(xs) else {"left": int(xs.min()), "top": int(ys.min()), "width": int(np.ptp(xs) + 1), "height": int(np.ptp(ys) + 1)},
    }


def add(name, data, group, expect=None, **more):
    (OUT / name).write_bytes(data)
    manifest.append({"file": name, "group": group, **({"expect": expect} if expect else {}), **more})


def encode(arr, fmt="PNG", **kw):
    buf = io.BytesIO()
    Image.fromarray(arr).save(buf, fmt, **kw)
    return buf.getvalue()


rng = np.random.default_rng(7)


def scene(w=90, h=60):
    """An off-center shape with clear, partly clear and opaque pixels."""
    a = np.zeros((h, w), np.uint8)
    a[7:41, 12:70] = 255
    a[7:12, 12:70] = 120
    a[41, 20] = 1
    a[30:33, 30:40] = 254
    rgb = rng.integers(0, 256, (h, w, 3), np.uint8)
    return np.dstack([rgb, a])


# ---- Counts ----
s = scene()
add("true-alpha.png", encode(s), "count", expected(s[..., 3]))
solid = s.copy(); solid[..., 3] = 255
add("opaque-with-alpha.png", encode(solid), "count", expected(solid[..., 3]))
add("opaque-rgb.png", encode(solid[..., :3]), "count", expected(solid[..., 3]))
hidden = s.copy(); hidden[hidden[..., 3] == 0, :3] = (255, 0, 0)
add("hidden-color.png", encode(hidden), "count", expected(hidden[..., 3]))
empty = s.copy(); empty[..., 3] = 0
add("all-clear.png", encode(empty), "count", expected(empty[..., 3]))
add("one-pixel.png", encode(np.array([[[10, 20, 30, 77]]], np.uint8)), "count", expected(np.array([[77]], np.uint8)))
idx = rng.integers(0, 5, (33, 47)).astype(np.uint8)
table = np.array([0, 90, 254, 255, 255], np.uint8)
pal = chunk(b"PLTE", bytes(range(15))) + chunk(b"tRNS", bytes([0, 90, 254]))
add("indexed.png", png(47, 33, 8, 3, [r.tobytes() for r in idx], pal), "count", expected(table[idx]))
gray = rng.integers(0, 4, (21, 35)).astype(np.uint8) * 60
add("gray-key.png", png(35, 21, 8, 0, [r.tobytes() for r in gray], chunk(b"tRNS", struct.pack(">H", 120))), "count",
    expected(np.where(gray == 120, 0, 255).astype(np.uint8)))
rgbk = np.where(rng.random((25, 31, 1)) < 0.3, np.array([1, 2, 3]), np.array([1, 2, 4])).astype(np.uint8)
add("rgb-key.png", png(31, 25, 8, 2, [r.tobytes() for r in rgbk], chunk(b"tRNS", struct.pack(">HHH", 1, 2, 3))), "count",
    expected(np.where(rgbk[..., 2] == 3, 0, 255).astype(np.uint8)))
add("lossless.webp", encode(s, "WEBP", lossless=True, exact=True), "count", expected(s[..., 3]))
add("lossy-alpha.webp", encode(s, "WEBP", quality=60, alpha_quality=100), "count", expected(s[..., 3]))
add("lossy-opaque.webp", encode(solid[..., :3], "WEBP", quality=70), "count", expected(solid[..., 3]))
raw_rows = [r.tobytes() for r in s]
passes = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
adam = b"".join(b"\0" + row.tobytes() for x, y, dx, dy in passes for row in s[y::dy, x::dx])
add("interlaced.png", SIG + chunk(b"IHDR", struct.pack(">IIBBBBB", 90, 60, 8, 6, 0, 0, 1)) + chunk(b"IDAT", zlib.compress(adam)) + chunk(b"IEND", b""), "count", expected(s[..., 3]))
for w, h in ((1, 1), (1, 7), (3, 2), (5, 1), (2, 9)):  # narrow images leave some interlace passes empty
    n = rng.integers(0, 256, (h, w, 4), np.uint8)
    adam = b"".join(b"\0" + row.tobytes() for x, y, dx, dy in passes for row in n[y::dy, x::dx] if row.size)
    add(f"interlaced-{w}x{h}.png", SIG + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 1)) + chunk(b"IDAT", zlib.compress(adam)) + chunk(b"IEND", b""), "count", expected(n[..., 3]))
add("filter-none.png", png(90, 60, 8, 6, raw_rows), "count", expected(s[..., 3]))


# ---- 16 bit: two possible ways to reach 8 bits, both written down first ----
def sixteen(values, w, h):
    a16 = np.resize(np.array(values, np.uint32), (h, w))
    px = np.zeros((h, w, 4), ">u2")
    px[..., 0] = 30000; px[..., 1] = 12000; px[..., 2] = 50000; px[..., 3] = a16
    data = png(w, h, 16, 6, [r.tobytes() for r in px])
    rounded = ((a16 + 128) // 257).astype(np.uint8)
    high = (a16 >> 8).astype(np.uint8)
    return data, {"round": expected(rounded), "high": expected(high)}


d, e = sixteen([0, 1, 128, 129, 32768, 65280, 65407, 65535], 24, 9)
add("sixteen-bit.png", d, "sixteen", expectEither=e)
d, e = sixteen([65280, 65535], 24, 9)
add("sixteen-bit-flip.png", d, "sixteen", expectEither=e)


# ---- Orientation: apply(stored) must equal the upright image ----
def tiff(value):
    return b"MM\x00\x2a\x00\x00\x00\x08\x00\x01" + struct.pack(">HHIHH", 0x0112, 3, 1, value, 0) + b"\0\0\0\0"


def store(up, o):
    t = lambda x: x.swapaxes(0, 1)
    return {1: lambda u: u, 2: lambda u: u[:, ::-1], 3: lambda u: u[::-1, ::-1], 4: lambda u: u[::-1],
            5: t, 6: lambda u: t(u)[::-1], 7: lambda u: t(u)[::-1, ::-1], 8: lambda u: t(u)[:, ::-1]}[o](up)


W, H = 200, 120
up = np.zeros((H, W, 4), np.uint8)
up[10:100, 16:170] = (60, 60, 60, 255)
corners = {"topLeft": (230, 20, 20), "topRight": (20, 200, 20), "bottomLeft": (20, 20, 230), "bottomRight": (230, 200, 20)}
up[0:20, 0:20] = (*corners["topLeft"], 255)
up[0:20, W - 20:] = (*corners["topRight"], 255)
up[H - 20:, 0:20] = (*corners["bottomLeft"], 255)
up[H - 20:, W - 20:] = (*corners["bottomRight"], 255)
shifted = np.zeros((H + 14, W + 30, 4), np.uint8)
shifted[3:3 + H, 9:9 + W] = up  # not symmetric: margins are 9 left, 21 right, 3 top, 11 bottom
marks = {"topLeft": [9 + 10, 3 + 10], "topRight": [9 + W - 10, 3 + 10], "bottomLeft": [9 + 10, 3 + H - 10], "bottomRight": [9 + W - 10, 3 + H - 10]}
for o in range(1, 9):
    st = np.ascontiguousarray(store(shifted, o))
    info = {"orientation": o, "marks": {k: {"at": marks[k], "color": corners[k]} for k in marks}}
    ex = expected(shifted[..., 3])
    add(f"turn-{o}.png", png(st.shape[1], st.shape[0], 8, 6, [r.tobytes() for r in st], chunk(b"eXIf", tiff(o))), "turn", ex, **info)
    add(f"turn-{o}.webp", encode(st, "WEBP", lossless=True, exact=True, exif=b"Exif\0\0" + tiff(o)), "turn", ex, **info)

# ---- Color profiles: same pixels, three tags ----
yy, xx = np.mgrid[0:300, 0:300]
dist = np.hypot(yy - 150, xx - 150)
halo = np.zeros((300, 300, 4), np.uint8)
halo[dist < 110] = (240, 240, 238, 255)
halo[dist < 105] = (40, 80, 130, 255)
prof = Path("/System/Library/ColorSync/Profiles")
add("profile-none.png", encode(halo), "profile", expected(halo[..., 3]))
add("profile-srgb.png", encode(halo, icc_profile=(prof / "sRGB Profile.icc").read_bytes()), "profile", expected(halo[..., 3]))
add("profile-p3.png", encode(halo, icc_profile=(prof / "Display P3.icc").read_bytes()), "profile", expected(halo[..., 3]))

ramp = np.zeros((64, 256, 4), np.uint8)
ramp[..., :3] = (200, 90, 30)
ramp[..., 3] = np.arange(256)
for name, kw in (("none", {}), ("srgb", {"icc_profile": (prof / "sRGB Profile.icc").read_bytes()}), ("p3", {"icc_profile": (prof / "Display P3.icc").read_bytes()})):
    add(f"alpha-ramp-{name}.png", encode(ramp, **kw), "count", expected(ramp[..., 3]),
        levels=np.bincount(ramp[..., 3].ravel(), minlength=256).tolist())  # pixels for each alpha value

# ---- Errors ----
good = encode(s)
frames = [Image.fromarray(s), Image.fromarray(solid)]
for name, fmt in (("animated.png", "PNG"), ("animated.webp", "WEBP")):
    buf = io.BytesIO(); frames[0].save(buf, fmt, save_all=True, append_images=frames[1:], duration=100)
    add(name, buf.getvalue(), "error", status="unsupported")
add("cut-short.png", good[:len(good) // 2], "error", status="corrupt")
webp = encode(s, "WEBP", lossless=True)
add("cut-short.webp", webp[:len(webp) // 2], "error", status="corrupt")
bad = bytearray(good); at = good.index(b"IDAT") - 4; bad[at:at + 4] = struct.pack(">I", 0x7FFFFFF0)
add("bad-chunk.png", bytes(bad), "error", status="corrupt")
buf = io.BytesIO(); Image.fromarray(solid[..., :3]).save(buf, "JPEG")
add("really-a-jpg.png", buf.getvalue(), "error", status="unsupported")
broken = SIG + chunk(b"IHDR", struct.pack(">IIBBBBB", 90, 60, 8, 6, 0, 0, 0)) + chunk(b"IDAT", bytes(rng.integers(0, 256, 900, np.uint8))) + chunk(b"IEND", b"")
add("broken-data.png", broken, "error", status="undecodable")
add("empty.png", b"", "error", status="unsupported")
def with_data(data, color=6):
    return SIG + chunk(b"IHDR", struct.pack(">IIBBBBB", 90, 60, 8, color, 0, 0, 0)) + data + chunk(b"IEND", b"")


rows = [b"\0" + r.tobytes() for r in s]
rows[30] = b"\x09" + rows[30][1:]
add("bad-filter.png", with_data(chunk(b"IDAT", zlib.compress(b"".join(rows)))), "error", status="undecodable")
wrong = bytearray(chunk(b"IDAT", zlib.compress(b"".join(b"\0" + r.tobytes() for r in s)))); wrong[-1] ^= 1
add("bad-data-checksum.png", with_data(bytes(wrong)), "error", status="corrupt")
# Extra information with a wrong checksum: a rotation tag, a color profile and a text. The image data is fine.
for name, kind, body in (("rotation", b"eXIf", tiff(6)), ("profile", b"iCCP", b"x\0\0" + zlib.compress((prof / "sRGB Profile.icc").read_bytes())), ("text", b"tEXt", b"Title\0test")):
    wrong = bytearray(chunk(kind, body)); wrong[-1] ^= 1
    add(f"bad-{name}-checksum.png", good[:33] + bytes(wrong) + good[33:], "error", status="corrupt")
add("no-palette.png", with_data(chunk(b"IDAT", zlib.compress((b"\0" * 91) * 60)), 3), "error", status="corrupt")
half = zlib.compress(b"".join(b"\0" + r.tobytes() for r in s[:30]))
add("half-data.png", SIG + chunk(b"IHDR", struct.pack(">IIBBBBB", 90, 60, 8, 6, 0, 0, 0)) + chunk(b"IDAT", half) + chunk(b"IEND", b""), "error", status="undecodable")
for name, src in (("half-lossless.webp", encode(s, "WEBP", lossless=True)), ("half-lossy.webp", encode(solid[..., :3], "WEBP", quality=70))):
    size = struct.unpack("<I", src[16:20])[0] // 4 * 2
    add(name, b"RIFF" + struct.pack("<I", size + 12) + src[8:16] + struct.pack("<I", size) + src[20:20 + size], "error", status="undecodable")


# ---- Size limits ----
def flat(w, h, level=1):
    row = b"\xff" * ((w + 7) // 8)
    return png(w, h, 1, 0, [row] * h, level=level)


add("side-8192.png", flat(8192, 10), "limit", status="done")
add("side-8193.png", flat(8193, 10), "limit", status="tooLarge")
add("pixels-40m.png", flat(8000, 5000), "limit", status="done")
add("pixels-over-40m.png", flat(8001, 5000), "limit", status="tooLarge")
for name, size, status in (("bytes-at-limit.png", 26214400, "done"), ("bytes-over-limit.png", 26214401, "tooLarge")):
    pad = chunk(b"teSt", b"\0" * (size - len(good) - 12))
    data = good[:33] + pad + good[33:]
    assert len(data) == size
    add(name, data, "limit", status=status)
add("small-ok.png", good, "limit", status="done")
add("m10.png", flat(5000, 2000), "batch")
for n in (1, 2):
    add(f"m10-plus-{n}.png", flat(5000, 2000 + n), "batch")

# ---- Speed: noisy photo-like content ----
def photo(w, h, seed):
    r = np.random.default_rng(seed)
    base = np.asarray(Image.fromarray(r.integers(0, 256, (h // 40 + 1, w // 40 + 1, 3), np.uint8)).resize((w, h), Image.BICUBIC)).astype(np.int16)
    base = np.clip(base + r.integers(-6, 7, (h, w, 1)), 0, 255).astype(np.uint8)
    y, x = np.ogrid[0:h, 0:w]
    d = np.hypot((y - h / 2) / (h / 2.2), (x - w / 2) / (w / 2.2))
    a = np.clip((1.02 - d) * 255 / 0.03, 0, 255).astype(np.uint8)
    return np.dstack([base, a])


big = photo(4000, 3000, 1); big[..., :3] &= 0xF0
add("speed-12m.png", encode(big, compress_level=1), "speed", expected(big[..., 3]))
small = photo(1000, 1000, 2)
add("speed-1m.png", encode(small, compress_level=1), "speed", expected(small[..., 3]))
huge = photo(8000, 5000, 3); huge[..., :3] &= 0xF0
add("speed-40m.png", encode(huge, compress_level=6), "speed", expected(huge[..., 3]))
for m in manifest:
    m["bytes"] = (OUT / m["file"]).stat().st_size
(OUT / "manifest.json").write_text(json.dumps(manifest, indent=1))
print(len(manifest), "files;", {m["file"]: m["bytes"] for m in manifest if m["group"] == "speed"})
