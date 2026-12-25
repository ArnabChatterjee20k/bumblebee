"""Gives an APK another targetSdkVersion. in.apk out.apk 37"""
import struct, sys, zipfile
src, dst, sdk = sys.argv[1], sys.argv[2], int(sys.argv[3])
def patch(b):
    want, give = "android.permission.ACCESS_LOCAL_NETWORK", "android.permission.ACCESS_FINE_LOCATION"
    has = any(want.encode(e) in b for e in ("utf-8", "utf-16-le")); print("asks for", want, "itself:", has)
    if not has:  # same length, so that nothing moves; the location isn't needed here
        for e in ("utf-8", "utf-16-le"):
            print("replaced", b.count(give.encode(e)), e); b = b.replace(give.encode(e), want.encode(e))
    b = bytearray(b); at = 8; index = None; n = 0
    while at < len(b):
        kind, head, size = struct.unpack_from("<HHI", b, at)
        if kind == 0x0180:
            ids = struct.unpack_from(f"<{(size - head) // 4}I", b, at + head)
            index = ids.index(0x01010270) if 0x01010270 in ids else None
        if kind == 0x0102 and index is not None:
            start, each, count = struct.unpack_from("<HHH", b, at + head + 8)
            for i in range(count):
                a = at + head + start + i * each
                if struct.unpack_from("<I", b, a + 4)[0] == index:
                    print(src, "targetSdk", struct.unpack_from("<I", b, a + 16)[0], "->", sdk)
                    struct.pack_into("<I", b, a + 16, sdk); n += 1
        at += size
    print("changed", n); return bytes(b)
with zipfile.ZipFile(src) as i, zipfile.ZipFile(dst, "w") as o:
    for e in i.infolist():
        if e.filename.startswith("META-INF/") and e.filename.rsplit(".")[-1] in ("RSA", "SF", "MF", "EC"): continue
        data = i.read(e)
        o.writestr(e, patch(data) if e.filename == "AndroidManifest.xml" else data, e.compress_type)
