"""Build famous-route samples for TrackMade: route along real OSM trails (BRouter), terrain from AWS terrarium tiles.
Usage: python3 build_treks.py [key ...]   -> writes out/<key>.json (sample record) and out/<key>.png (quick check)
"""
import json, math, os, sys, time, io, base64, urllib.request, urllib.parse
import numpy as np
from PIL import Image

OUT = os.path.join(os.path.dirname(__file__), 'out'); os.makedirs(OUT, exist_ok=True)
CACHE = os.path.join(os.path.dirname(__file__), 'cache'); os.makedirs(CACHE, exist_ok=True)
UA = 'TrackMade/1.0 (hello@trackmade.com.au)'

def get(url, binary=False):
    fn = os.path.join(CACHE, str(abs(hash(url))) + ('.bin' if binary else '.txt'))
    # stable cache key
    import hashlib; fn = os.path.join(CACHE, hashlib.md5(url.encode()).hexdigest())
    if os.path.exists(fn):
        return open(fn, 'rb').read()
    for i in range(4):
        try:
            r = urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': UA}), timeout=90).read()
            open(fn, 'wb').write(r); return r
        except Exception as e:
            print('  retry', i, url[:90], e); time.sleep(3 + 3 * i)
    raise RuntimeError('failed ' + url)

def geocode(name, near, radius=0.25):
    """Nominatim, restricted to a box around our rough coordinate. Falls back to the rough coordinate."""
    lat, lon = near
    vb = f'{lon-radius},{lat+radius},{lon+radius},{lat-radius}'
    q = urllib.parse.urlencode({'q': name, 'format': 'json', 'limit': 5, 'viewbox': vb, 'bounded': 1})
    try:
        js = json.loads(get('https://nominatim.openstreetmap.org/search?' + q)); time.sleep(1.1)
    except Exception:
        js = []
    if not js:
        print(f'  ~ {name}: using rough position'); return near
    best = min(js, key=lambda r: (float(r['lat']) - lat) ** 2 + (float(r['lon']) - lon) ** 2)
    p = (float(best['lat']), float(best['lon']))
    d = hav(p, near)
    print(f'  {name}: {p[0]:.4f},{p[1]:.4f} ({d:.1f} km from rough)')
    return p

def hav(a, b):
    R = 6371.0; p1, p2 = math.radians(a[0]), math.radians(b[0]); dl = math.radians(b[1] - a[1]); dp = p2 - p1
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))

def route_leg(a, b, profile='hiking-mountain'):
    url = f'https://brouter.de/brouter?lonlats={a[1]:.6f},{a[0]:.6f}|{b[1]:.6f},{b[0]:.6f}&profile={profile}&alternativeidx=0&format=geojson'
    try:
        js = json.loads(get(url))
        c = js['features'][0]['geometry']['coordinates']
        pts = [(p[1], p[0], p[2] if len(p) > 2 else None) for p in c]
        km = int(js['features'][0]['properties']['track-length']) / 1000
        straight = hav(a, b)
        return pts, km, straight
    except Exception as e:
        print('  leg failed', e); return [(a[0], a[1], None), (b[0], b[1], None)], hav(a, b), hav(a, b)

def simplify(pts, n=900):
    if len(pts) <= n: return pts
    # keep evenly by distance
    d = [0.0]
    for i in range(1, len(pts)): d.append(d[-1] + hav(pts[i - 1], pts[i]))
    out, j = [], 0
    for k in range(n):
        t = d[-1] * k / (n - 1)
        while j < len(d) - 2 and d[j + 1] < t: j += 1
        out.append(pts[j])
    return out

def tile(z, x, y):
    b = get(f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png', True)
    a = np.asarray(Image.open(io.BytesIO(b)).convert('RGB')).astype(np.float64)
    return a[:, :, 0] * 256 + a[:, :, 1] + a[:, :, 2] / 256 - 32768

def terrain(lat0, lat1, lon0, lon1, w=260):
    px = lambda lon, z: (lon + 180) / 360 * 256 * 2 ** z
    def py(lat, z):
        r = math.radians(lat); return (1 - math.log(math.tan(r) + 1 / math.cos(r)) / math.pi) / 2 * 256 * 2 ** z
    z = 13
    while z > 5 and (px(lon1, z) - px(lon0, z)) > 1400: z -= 1
    tx0, tx1 = int(px(lon0, z) // 256), int(px(lon1, z) // 256)
    ty0, ty1 = int(py(lat1, z) // 256), int(py(lat0, z) // 256)
    E = np.zeros(((ty1 - ty0 + 1) * 256, (tx1 - tx0 + 1) * 256))
    for ty in range(ty0, ty1 + 1):
        for tx in range(tx0, tx1 + 1):
            E[(ty - ty0) * 256:(ty - ty0 + 1) * 256, (tx - tx0) * 256:(tx - tx0 + 1) * 256] = tile(z, tx, ty)
    kx = 111.32 * math.cos(math.radians((lat0 + lat1) / 2))
    h = round(w * (lat1 - lat0) * 110.57 / ((lon1 - lon0) * kx))
    Z = np.zeros((h, w))
    for r in range(h):
        Y = py(lat1 - (r / (h - 1)) * (lat1 - lat0), z) - ty0 * 256
        for c in range(w):
            X = px(lon0 + (c / (w - 1)) * (lon1 - lon0), z) - tx0 * 256
            X = min(max(X, 0), E.shape[1] - 1.001); Yc = min(max(Y, 0), E.shape[0] - 1.001)
            i, j = int(X), int(Yc); f, g = X - i, Yc - j
            Z[r, c] = max(0, (E[j, i] * (1 - f) + E[j, i + 1] * f) * (1 - g) + (E[j + 1, i] * (1 - f) + E[j + 1, i + 1] * f) * g)
    # light 3x3 smoothing, like the order form
    from numpy.lib.stride_tricks import sliding_window_view
    P = np.pad(Z, 1, mode='edge'); Z = sliding_window_view(P, (3, 3)).mean(axis=(2, 3))
    return Z, z

def wmt_route(rid, start=None):
    """Official alignment of an OSM hiking route relation via Waymarked Trails, chained into one line
    from the segment nearest `start`, attaching the nearest loose end each time (drops far-off variants)."""
    js = json.loads(get(f'https://hiking.waymarkedtrails.org/api/v1/details/relation/{rid}'))
    R = 6378137.0
    ll = lambda x, y: (math.degrees(2 * math.atan(math.exp(y / R)) - math.pi / 2), math.degrees(x / R))
    segs = []
    def join(ws):
        out = []
        for w in ws:
            if out and hav(out[-1], w[-1]) < hav(out[-1], w[0]): w = w[::-1]
            out += w if not out else w[1:]
        return out
    def walk(node):
        if isinstance(node, dict):
            if 'ways' in node:
                ws = [[ll(*c) for c in w['geometry']['coordinates']] for w in node['ways']
                      if w.get('geometry') and w.get('role', '') in ('', 'main', 'forward', 'backward')]
                if ws: segs.append(join(ws))
                return
            for k in ('main',):
                if k in node: walk(node[k])
        elif isinstance(node, list):
            for n in node: walk(n)
    walk(js['route'])
    if not segs: raise RuntimeError('no geometry')
    if start is None: start = segs[0][0]
    k = min(range(len(segs)), key=lambda i: min(hav(start, segs[i][0]), hav(start, segs[i][-1])))
    cur = segs.pop(k)
    if hav(start, cur[-1]) < hav(start, cur[0]): cur = cur[::-1]
    while segs:
        e = cur[-1]
        k = min(range(len(segs)), key=lambda i: min(hav(e, segs[i][0]), hav(e, segs[i][-1])))
        d0, d1 = hav(e, segs[k][0]), hav(e, segs[k][-1])
        if min(d0, d1) > 3: break
        sg = segs.pop(k)
        cur += sg if d0 <= d1 else sg[::-1]
    km = sum(hav(cur[i - 1], cur[i]) for i in range(1, len(cur)))
    return [(a, b, None) for a, b in cur], km, js.get('name')

def build(key, t):
    print('==', key)
    rough = t['way']
    pts_named = []
    for name, lat, lon, *rest in rough:
        pos = (lat, lon) if (rest and rest[0] in ('exact', 'pass')) else geocode(name, (lat, lon), t.get('radius', 0.08))
        pts_named.append((name, pos))
    # 'pass' points aren't routed through (often off the mapped path); their stop goes on the route's high point
    flags = [r[3] if len(r) > 3 else '' for r in rough]
    if t.get('wmt'):
        route, km, nm = wmt_route(t['wmt'], pts_named[0][1])
        print(f'  official route "{nm}": {km:.1f} km, {len(route)} pts')
        snap = lambda p: min(route, key=lambda q: (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2)
        pts_named = [(n, snap(p)[:2]) for n, p in pts_named]
        flags = ['' if f == 'pass' else f for f in flags]
    else:
        route = None
    rpts = [(n, p) for (n, p), f in zip(pts_named, flags) if f != 'pass']
    legs = [] if route else list(zip(rpts, rpts[1:]))
    if not route: route, km = [], 0.0
    at = {}
    for (na, a), (nb, b) in legs:
        leg, lkm, straight = route_leg(a, b, t.get('profile', 'hiking-mountain'))
        ratio = lkm / max(straight, 0.01)
        if ratio > 2.2:   # hiking profile sometimes detours round a high pass; take the direct trail if it's much shorter
            leg2, lkm2, _ = route_leg(a, b, 'shortest')
            if lkm2 < lkm * 0.7:
                print(f'  leg {na} -> {nb}: hiking route {lkm:.1f} km detours, using direct trail {lkm2:.1f} km')
                leg, lkm = leg2, lkm2; ratio = lkm / max(straight, 0.01)
        flag = '  <-- check' if ratio > 3.2 or ratio < 0.9 else ''
        print(f'  leg {na} -> {nb}: {lkm:.1f} km (straight {straight:.1f}, x{ratio:.1f}){flag}')
        at.setdefault(na, 0)
        route += leg if not route else leg[1:]
        at[nb] = len(route) - 1
        km += lkm
    for i, f in enumerate(flags):
        if f == 'pass':
            lo = at.get(pts_named[i - 1][0], 0); hi_i = at.get(pts_named[i + 1][0], len(route) - 1)
            seg = route[lo:hi_i + 1]
            k = max(range(len(seg)), key=lambda j: seg[j][2] or -1)
            pts_named[i] = (pts_named[i][0], (seg[k][0], seg[k][1]))
            print(f'  {pts_named[i][0]}: placed on route high point {seg[k][2]} m')
    lats = [p[0] for p in route]; lons = [p[1] for p in route]
    pad = t.get('pad', 0.12)
    la0, la1, lo0, lo1 = min(lats), max(lats), min(lons), max(lons)
    dla, dlo = la1 - la0, lo1 - lo0
    la0 -= dla * pad + 0.01; la1 += dla * pad + 0.01; lo0 -= dlo * pad + 0.01; lo1 += dlo * pad + 0.01
    # keep the model roughly square (no long thin strips), and the grid under ~300 cells a side
    kx = 111.32 * math.cos(math.radians((la0 + la1) / 2)); wkm = (lo1 - lo0) * kx; hkm = (la1 - la0) * 110.57
    if hkm > wkm * 1.35:
        e = (hkm / 1.35 / kx - (lo1 - lo0)) / 2; lo0 -= e; lo1 += e
    elif wkm > hkm * 1.35:
        e = (wkm / 1.35 / 110.57 - (la1 - la0)) / 2; la0 -= e; la1 += e
    wkm = (lo1 - lo0) * kx; hkm = (la1 - la0) * 110.57
    gw = 260 if wkm >= hkm else round(300 * wkm / hkm)
    Z, zoom = terrain(la0, la1, lo0, lo1, gw)
    if all(p[2] is None for p in route):
        H, W = Z.shape
        route = [(la, lo, float(Z[min(H - 1, max(0, round((la1 - la) / (la1 - la0) * (H - 1)))), min(W - 1, max(0, round((lo - lo0) / (lo1 - lo0) * (W - 1))))])) for la, lo, _ in route]
    zmin = float(Z.min()) - 30
    q = np.clip(np.round(Z - zmin), 0, 65535).astype('<u2')
    hi = t.get('hi') or int(max(p[2] or 0 for p in route))
    stops = [{'n': n, 'lat': round(p[0], 5), 'lon': round(p[1], 5)} for (n, p), r in zip(pts_named, rough) if not (len(r) > 3 and r[-1] == 'via')]
    rec = {
        'name': t['name'],
        'grid': {'w': int(Z.shape[1]), 'h': int(Z.shape[0]), 'zmin': zmin, 'lat0': la0, 'lat1': la1, 'lon0': lo0, 'lon1': lo1,
                 'b64': base64.b64encode(q.tobytes()).decode()},
        'route': [[round(p[0], 5), round(p[1], 5)] for p in simplify(route)],
        'stops': stops,
        'title': t['title'],
        'sub': t['sub'].format(km=f'{km:,.0f}', hi=f'{hi:,}'.replace(',', ' ') if False else f'{hi}'),
        'km': round(km, 1), 'days': t['days'], 'hi': hi, 'region': t['region'], 'exag': t.get('exag', 1.5),
    }
    json.dump(rec, open(os.path.join(OUT, key + '.json'), 'w'), separators=(',', ':'))
    # full-resolution GPX + stop distances for TrackMade Studio's route library
    cum = [0.0]
    for i in range(1, len(route)): cum.append(cum[-1] + hav(route[i - 1], route[i]))
    def km_at(p):
        j = min(range(len(route)), key=lambda i: (route[i][0] - p[0]) ** 2 + (route[i][1] - p[1]) ** 2)
        return round(cum[j], 1)
    lib_stops, last = [], -1.0
    for (n, p), r in zip(pts_named, rough):
        if len(r) > 3 and r[-1] == 'via': continue
        k = km_at(p) if lib_stops else 0.0
        if k < last: k = last
        lib_stops.append([n, k]); last = k
    lib_stops[-1][1] = round(cum[-1], 1) if rough[-1][-1] != 'via' and km_at(pts_named[-1][1]) > cum[-1] - 1 else lib_stops[-1][1]
    with open(os.path.join(OUT, key + '.gpx'), 'w') as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="TrackMade route library (OSM trails via BRouter)" xmlns="http://www.topografix.com/GPX/1/1">\n')
        f.write(f'<trk><name>{t["name"]}</name>\n<trkseg>\n')
        for la, lo, el in route:
            f.write(f'<trkpt lat="{la:.6f}" lon="{lo:.6f}">' + (f'<ele>{el:.0f}</ele>' if el is not None else '') + '</trkpt>\n')
        f.write('</trkseg>\n</trk>\n</gpx>\n')
    json.dump({'name': t['name'] + ' (Nepal)', 'title': t['title'], 'subtitle': t['sub'].format(km=f'{cum[-1]:.0f}', hi=hi).replace('  ·  ', '   '),
               'stops': lib_stops, 'pad': 6}, open(os.path.join(OUT, key + '.lib.json'), 'w'), indent=1)
    # quick look: hillshade + route
    gy, gx = np.gradient(Z); shade = np.clip(0.6 + (gx - gy) / (np.abs(gx).max() + 1e-9) * 2.5, 0, 1)
    img = Image.fromarray((np.dstack([shade] * 3) * 220).astype('uint8')).resize((Z.shape[1] * 3, Z.shape[0] * 3))
    from PIL import ImageDraw
    d = ImageDraw.Draw(img); W, H = img.size
    xy = lambda la, lo: ((lo - lo0) / (lo1 - lo0) * W, (la1 - la) / (la1 - la0) * H)
    d.line([xy(p[0], p[1]) for p in route], fill=(230, 40, 40), width=3)
    for i, s in enumerate(stops):
        x, y = xy(s['lat'], s['lon']); d.ellipse([x - 6, y - 6, x + 6, y + 6], fill=(30, 30, 30)); d.text((x + 8, y - 6), f"{i+1} {s['n']}", fill=(0, 0, 0))
    img.save(os.path.join(OUT, key + '.png'))
    print(f'  => {km:.1f} km, high {hi} m, grid {Z.shape[1]}x{Z.shape[0]} (tiles z{zoom}), {len(rec["route"])} pts, {len(stops)} stops')

if __name__ == '__main__':
    T = json.load(open(os.path.join(os.path.dirname(__file__), 'treks.json')))
    for k in (sys.argv[1:] or list(T)):
        build(k, T[k])
