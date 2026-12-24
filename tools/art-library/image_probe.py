"""Local-only pixel statistics. Read encoded image bytes from stdin, never paths."""
from io import BytesIO
import base64
import json
import sys
from PIL import Image, ImageChops

MAX_BYTES = 32 * 1024**2
MAX_PIXELS = 16 * 1024**2
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


def total(hist):
    return sum(level * count for level, count in enumerate(hist))


def percentile(hist, index):
    for value, count in enumerate(hist):
        if index < count:
            return value
        index -= count
    raise ValueError("empty image")


def probe(image):
    # Histograms preserve thin highlights and alternating pixels without a
    # Python float per pixel. All thresholds refer to the original 8-bit luma.
    w, h = image.size
    n = w * h
    if not 0 < n <= MAX_PIXELS:
        raise ValueError("oversized")
    luma = image.convert("L")
    hist = luma.histogram()
    mean = total(hist) / (255 * n)
    median = (percentile(hist, (n - 1) // 2) + percentile(hist, n // 2)) / 510
    grid = []
    for y in range(6):
        for x in range(6):
            left, top = x * w // 6, y * h // 6
            cell = luma.crop((left, top, max(left+1, (x+1)*w//6), max(top+1, (y+1)*h//6)))
            grid.append(total(cell.histogram()) / (255 * cell.width * cell.height))
    gradient = 0
    for dx, dy in ((1, 0), (0, 1)):
        if w > dx and h > dy:
            diff = ImageChops.difference(luma.crop((dx, dy, w, h)), luma.crop((0, 0, w-dx, h-dy)))
            gradient += total(diff.histogram())
            del diff
    gradient /= 255 * max(1, 2 * n - w - h)
    saturation = image.convert("HSV").getchannel("S")

    def sat(lit):
        mask = luma.point([255 if (y >= 128) == lit else 0 for y in range(256)])
        values = saturation.histogram(mask)
        return total(values) / (255 * max(1, sum(values)))

    dark = sum(hist[:39]) / n
    bright = sum(hist[192:]) / n
    nw = sum(hist[243:]) / n
    labels = []
    if dark > .6:
        labels.append("画面偏暗")
    if nw > .02:
        labels.append("近白区域较多，注意高光烧白")
    return dict(grid=grid, gradient=gradient, mean=mean, median=median, dark=dark, bright=bright,
                nw=nw, sat=total(saturation.histogram()) / (255 * n), lit=sat(True), shadow=sat(False), labels=labels)


if __name__ == "__main__":
    data = sys.stdin.buffer.read(MAX_BYTES + 1)
    if not data or len(data) > MAX_BYTES:
        raise ValueError("oversized")
    formats = ["PNG", "JPEG", "WEBP"]
    with Image.open(BytesIO(data), formats=formats) as header:
        if header.width * header.height > MAX_PIXELS or max(header.size) > 16384 or getattr(header, "is_animated", False):
            raise ValueError("unsupported dimensions")
        header.verify()
    with Image.open(BytesIO(data), formats=formats) as source:
        rgb = source.convert("RGB")
        result = dict(probe=probe(rgb))
        if "--preview" in sys.argv:
            rgb.thumbnail((640, 640))
            rgb.info.clear()
            data = BytesIO()
            rgb.save(data, "JPEG", quality=78)
            result["preview"] = base64.b64encode(data.getvalue()).decode("ascii")
        print(json.dumps(result))
