"""Regenerate the repository-owned geometric icon (requires Pillow)."""
from pathlib import Path
from io import BytesIO
import struct
from PIL import Image, ImageDraw

target = Path(__file__).resolve().parent.parent / 'assets'
target.mkdir(exist_ok=True)
scale = 4
im = Image.new('RGBA', (256 * scale, 256 * scale))
d = ImageDraw.Draw(im)
def box(v): return tuple(x * scale for x in v)
def line(points, fill, width):
    d.line([(x * scale, y * scale) for x, y in points], fill=fill, width=width * scale, joint='curve')
    r = width * scale / 2
    for x, y in [points[0], points[-1]]:
        d.ellipse((x*scale-r,y*scale-r,x*scale+r,y*scale+r), fill=fill)
d.rounded_rectangle(box((0,0,256,256)), radius=56*scale, fill='#111a2b')
blue = '#78a9ff'
line([(48,169),(48,91)], blue, 11)
line([(208,169),(208,91)], blue, 11)
curve = []
for i in range(101):
    t=i/100
    curve.append(((1-t)**2*48+2*(1-t)*t*128+t*t*208, (1-t)**2*110+2*(1-t)*t*166+t*t*110))
line(curve, blue, 11)
for x, y in [(78,128),(108,140),(148,140),(178,128)]: line([(x,y),(x,169)], blue, 9)
line([(40,170),(216,170)], blue, 11)
line([(101,65),(118,80),(101,95)], '#b5e8d0', 8)
line([(132,95),(157,95)], '#b5e8d0', 8)
im = im.resize((256,256), Image.Resampling.LANCZOS)
im.save(target/'icon.png')
im.save(target/'icon.ico', sizes=[(16,16),(32,32),(48,48),(64,64),(128,128),(256,256)])

# Write PNG-based ICNS directly so regeneration also works without macOS iconutil.
# Retina entries are included alongside the small legacy sizes.
icon_types = {
    'icp4': 16, 'icp5': 32, 'icp6': 64,
    'ic07': 128, 'ic08': 256, 'ic09': 512,
    'ic10': 1024, 'ic11': 32, 'ic12': 64, 'ic13': 256, 'ic14': 512,
}
chunks = []
for icon_type, size in icon_types.items():
    encoded = BytesIO()
    im.resize((size, size), Image.Resampling.LANCZOS).save(encoded, format='PNG')
    payload = encoded.getvalue()
    chunks.append(icon_type.encode('ascii') + struct.pack('>I', len(payload) + 8) + payload)
(target/'icon.icns').write_bytes(b'icns' + struct.pack('>I', 8 + sum(map(len, chunks))) + b''.join(chunks))
