"""Vowd's brand files and README art, drawn with Pillow from the project's own design tokens.

    python3 tools/make_readme_art.py            write every file
    python3 tools/make_readme_art.py --check    report what would change, write nothing

Writes:
    public/brand/vowd-mark.svg        the logo for light backgrounds (navy and deep amber)
    public/brand/vowd-mark-dark.svg   the logo for dark backgrounds (paper and amber)
    public/brand/vowd-icon.svg        the app icon: the logo on a navy tile
    src/app/icon.svg                  the favicon (the app icon)
    src/app/apple-icon.png            180 px, full bleed (iOS rounds it)
    assets/readme/hero-dark.png       README opening lockup, transparent outside its card
    assets/readme/hero-light.png
    assets/readme/pipeline.png        how one seat works, left to right
    assets/readme/repository.png      what lives in the repository, by part
    assets/readme/tree.png            annotated file tree

Why it is built this way (each rule fixed something that went wrong somewhere):
- The logo is two half-pills passing each other: two sides, one channel. Its geometry lives only
  here (MARK_TOP, MARK_BOTTOM), and every logo file, the favicon and the README art are drawn from
  it, so they cannot drift apart.
- Every colour is read from src/app/globals.css (the --color-brand-* and --color-accent tokens);
  none is typed twice. The figures' text accent is derived from the brand amber until it clears
  WCAG AA on every surface it lands on, and audit() refuses to write anything below 4.5:1.
- Pillow's ImageDraw overwrites alpha instead of compositing, so every wash is pre-blended to an
  opaque colour. Everything is drawn at 2x and reduced with LANCZOS; heights are kept even.
- Layout is measured, never estimated: one flow() pass feeds both measuring and drawing, gutters
  widen to the widest arrow label, the tree's name column is measured at each indent.
- The hero is centred on ink (alpha bbox and textbbox), transparent outside a radius-22 card.
- Fonts are checked first: a substituted font would invalidate every measurement (exit 2).
"""

from __future__ import annotations

import colorsys
import io
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
CSS = ROOT / "src" / "app" / "globals.css"
OUT_README = ROOT / "assets" / "readme"
OUT_BRAND = ROOT / "public" / "brand"

FONTS = {
    "sans": Path("/System/Library/Fonts/SFNS.ttf"),
    "mono": Path("/System/Library/Fonts/SFNSMono.ttf"),
}
WEIGHTS = {"regular": "Regular", "semibold": "Semibold", "bold": "Bold"}

SCALE = 2
FIGURE_WIDTH = 960


def px(value: float) -> int:
    return int(round(value * SCALE))


# ---------------------------------------------------------------- tokens

def tokens() -> dict[str, str]:
    css = CSS.read_text(encoding="utf8")
    found: dict[str, str] = {}
    # First value wins: the @theme block (light) comes before the dark theme's overrides.
    for m in re.finditer(r"--color-([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})", css):
        found.setdefault(m.group(1), m.group(2).lower())
    return found


TOKENS = tokens()
NAVY = TOKENS["brand-navy"]
AMBER = TOKENS["brand-amber"]
AMBER_DEEP = TOKENS["brand-amber-deep"]
TILE = TOKENS["brand-tile"]
PAPER = TOKENS["paper"]
ACCENT = AMBER  # the brand colour of the README art: the logo's amber


# ---------------------------------------------------------------- colour maths

def parse_hex(colour: str) -> tuple[int, int, int]:
    text = colour.strip().lstrip("#")
    if len(text) != 6:
        raise ValueError(f"expected #RRGGBB, got {colour!r}")
    return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def relative_luminance(colour: str) -> float:
    def channel(value: int) -> float:
        c = value / 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(v) for v in parse_hex(colour))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(foreground: str, background: str) -> float:
    a, b = relative_luminance(foreground), relative_luminance(background)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


def blend(top: str, bottom: str, alpha: float) -> str:
    """`top` at `alpha` over `bottom`, as an opaque colour (ImageDraw cannot composite)."""
    t, b = parse_hex(top), parse_hex(bottom)
    return "#%02X%02X%02X" % tuple(round(t[i] * alpha + b[i] * (1 - alpha)) for i in range(3))


def readable_accent(accent: str, *surfaces: str) -> str:
    """Nearest colour to `accent` (same hue and saturation) that clears AA on every surface."""
    hue, saturation, value = colorsys.rgb_to_hsv(*[c / 255 for c in parse_hex(accent)])

    def at(v: float) -> str:
        return "#%02X%02X%02X" % tuple(round(c * 255) for c in colorsys.hsv_to_rgb(hue, saturation, v))

    def passes(colour: str) -> bool:
        return all(contrast_ratio(colour, s) >= 4.5 for s in surfaces)

    if passes(accent):
        return accent
    for step in range(1, 46):
        for direction in (-1, 1):
            v = value + direction * step * 0.02
            if 0.0 <= v <= 1.0 and passes(at(v)):
                return at(v)
    return accent


@dataclass
class Palette:
    name: str
    page: str
    surface: str
    surface_alt: str
    border: str
    border_strong: str
    text: str
    text_secondary: str
    text_muted: str
    accent: str
    accent_text: str
    band: str
    rule: str
    mark_top: str
    mark_bottom: str


LIGHT_SURFACE = "#FAFAFB"
LIGHT_BAND = blend(ACCENT, LIGHT_SURFACE, 0.10)
LIGHT = Palette(
    name="light",
    page="#FFFFFF",
    surface=LIGHT_SURFACE,
    surface_alt="#F2F2F4",
    border="#DFDFE4",
    border_strong="#B9B9C2",
    text="#131316",
    text_secondary="#43434E",
    text_muted="#5F5F6B",
    accent=ACCENT,
    accent_text=readable_accent(ACCENT, LIGHT_SURFACE, LIGHT_BAND),
    band=LIGHT_BAND,
    rule="#E4E4E9",
    mark_top=NAVY,
    mark_bottom=AMBER_DEEP,
)

# Dark: the logo tile's navy as the page, lightness inverted, the same accent.
DARK_SURFACE = blend("#FFFFFF", TILE, 0.05)
DARK_BAND = blend(ACCENT, DARK_SURFACE, 0.12)
DARK = Palette(
    name="dark",
    page=TILE,
    surface=DARK_SURFACE,
    surface_alt=blend("#FFFFFF", TILE, 0.08),
    border=blend("#FFFFFF", TILE, 0.14),
    border_strong=blend("#FFFFFF", TILE, 0.22),
    text="#F5F5F7",
    text_secondary="#B4B8C4",
    text_muted="#9A9FAD",
    accent=ACCENT,
    accent_text=readable_accent(ACCENT, DARK_SURFACE, DARK_BAND),
    band=DARK_BAND,
    rule=blend("#FFFFFF", TILE, 0.12),
    mark_top=PAPER,
    mark_bottom=AMBER,
)


def audit(palette: Palette) -> list[str]:
    """Every text role on every surface it can land on: AA (4.5:1) or it is a defect. The logo's
    two colours must stand out from the page as graphics (3:1)."""
    problems = []
    for surface_name, surface in (("card", palette.surface), ("band", palette.band)):
        for role in ("text", "text_secondary", "text_muted", "accent_text"):
            colour = getattr(palette, role)
            ratio = contrast_ratio(colour, surface)
            mark = "ok  " if ratio >= 4.5 else "FAIL"
            line = f"  {mark}  {palette.name:5} {role:15} {colour} on the {surface_name} {surface}  {ratio:5.2f}:1"
            print(line)
            if ratio < 4.5:
                problems.append(line.strip())
    for role in ("mark_top", "mark_bottom"):
        ratio = contrast_ratio(getattr(palette, role), palette.page)
        mark = "ok  " if ratio >= 3 else "FAIL"
        line = f"  {mark}  {palette.name:5} {role:15} {getattr(palette, role)} on the page {palette.page}  {ratio:5.2f}:1 (graphic)"
        print(line)
        if ratio < 3:
            problems.append(line.strip())
    return problems


# ---------------------------------------------------------------- fonts and text

_font_cache: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}


def font(kind: str, size: float) -> ImageFont.FreeTypeFont:
    key = (kind, int(size * SCALE))
    if key not in _font_cache:
        if kind == "mono":
            f = ImageFont.truetype(str(FONTS["mono"]), int(size * SCALE))
            f.set_variation_by_name("Regular")
        else:
            f = ImageFont.truetype(str(FONTS["sans"]), int(size * SCALE))
            f.set_variation_by_name(WEIGHTS[kind])
        _font_cache[key] = f
    return _font_cache[key]


def line_height(f: ImageFont.FreeTypeFont) -> int:
    ascent, descent = f.getmetrics()
    return int((ascent + descent) * 1.32)


def wrap(text: str, f: ImageFont.FreeTypeFont, max_width: int, draw: ImageDraw.ImageDraw) -> list[str]:
    """Wrap on real measured widths; an estimate here is what clips a last word."""
    if not text:
        return []
    lines, words = [], text.split()
    current = words[0]
    for word in words[1:]:
        candidate = f"{current} {word}"
        if draw.textlength(candidate, font=f) <= max_width:
            current = candidate
        else:
            lines.append(current)
            current = word
    lines.append(current)
    return lines


_PROBE = ImageDraw.Draw(Image.new("RGB", (8, 8)))


# ---------------------------------------------------------------- the logo

# In a 100 x 100 tile. Each half-pill is 42 x 17.5 with one end round (radius 8.75); the bottom one
# sits 6 to the right and 5 below, so the pair reads as two sides of one channel passing each other.
MARK_TOP = (25.5, 30.0, 67.5, 47.5)     # rounded on the left
MARK_BOTTOM = (31.5, 52.5, 73.5, 70.0)  # rounded on the right
MARK_RADIUS = 8.75
TILE_RADIUS = 22.0
MARK_BOX = (23.5, 28.0, 75.5, 72.0)     # the logo alone, with a little room for antialiasing


def svg_half_pill(box: tuple[float, float, float, float], rounded: str, fill: str) -> str:
    x0, y0, x1, y1 = box
    r = MARK_RADIUS
    if rounded == "left":
        d = f"M{x0 + r:g} {y0:g}H{x1:g}V{y1:g}H{x0 + r:g}A{r:g} {r:g} 0 0 1 {x0 + r:g} {y0:g}Z"
    else:
        d = f"M{x0:g} {y0:g}H{x1 - r:g}A{r:g} {r:g} 0 0 1 {x1 - r:g} {y1:g}H{x0:g}Z"
    return f'<path d="{d}" fill="{fill}"/>'


def svg_mark(top: str, bottom: str, tile: str | None) -> str:
    if tile:
        view = "0 0 100 100"
        bg = f'<rect width="100" height="100" rx="{TILE_RADIUS:g}" fill="{tile}"/>'
    else:
        x0, y0, x1, y1 = MARK_BOX
        view = f"{x0:g} {y0:g} {x1 - x0:g} {y1 - y0:g}"
        bg = ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" role="img" aria-label="Vowd">'
        f"{bg}{svg_half_pill(MARK_TOP, 'left', top)}{svg_half_pill(MARK_BOTTOM, 'right', bottom)}</svg>\n"
    )


def draw_mark(size: int, top: str, bottom: str, tile: str | None, tile_radius: float | None = TILE_RADIUS, crop: bool = False) -> Image.Image:
    """The logo as an RGBA image `size` pixels wide, drawn at 4x and reduced (antialiased)."""
    s = 4
    big = size * s
    box = MARK_BOX if crop else (0.0, 0.0, 100.0, 100.0)
    unit = big / (box[2] - box[0])
    height = int(round((box[3] - box[1]) * unit))
    image = Image.new("RGBA", (big, height), (0, 0, 0, 0))
    d = ImageDraw.Draw(image)

    def at(x: float, y: float) -> tuple[float, float]:
        return ((x - box[0]) * unit, (y - box[1]) * unit)

    if tile:
        if tile_radius:
            d.rounded_rectangle((0, 0, big - 1, height - 1), radius=tile_radius * unit, fill=tile)
        else:
            d.rectangle((0, 0, big - 1, height - 1), fill=tile)
    r = MARK_RADIUS * unit
    for (x0, y0, x1, y1), side, colour in ((MARK_TOP, "left", top), (MARK_BOTTOM, "right", bottom)):
        (a, b), (c, e) = at(x0, y0), at(x1, y1)
        d.rounded_rectangle((a, b, c, e), radius=r, fill=colour)
        # Square off the other end.
        if side == "left":
            d.rectangle((c - r, b, c, e), fill=colour)
        else:
            d.rectangle((a, b, a + r, e), fill=colour)
    return image.resize((size, max(1, round(height / s))), Image.LANCZOS)


# ---------------------------------------------------------------- figures

@dataclass
class Item:
    label: str
    note: str = ""
    mono: bool = False
    accent: bool = False


@dataclass
class Panel:
    title: str
    subtitle: str = ""
    items: list[Item] = field(default_factory=list)
    emphasis: bool = False
    x: int = 0
    y: int = 0
    width: int = 0
    height: int = 0


class Figure:
    PAD = 30
    PANEL_PAD = 15
    ITEM_GAP = 10
    PANEL_GAP = 14
    MIN_GUTTER = 26
    BULLET = 13
    RADIUS = 12

    def __init__(self, title: str, subtitle: str, columns: list[list[Panel]], arrows: list[tuple[str, str, str]]):
        self.title, self.subtitle, self.columns, self.arrows = title, subtitle, columns, arrows
        self.f_title = font("bold", 18)
        self.f_sub = font("regular", 9)
        self.f_panel = font("semibold", 12)
        self.f_label = font("semibold", 10)
        self.f_mono = font("mono", 9)
        self.f_note = font("regular", 9)
        self.f_arrow = font("regular", 8)

    def header_left(self) -> int:
        return px(self.PAD) + px(30) + px(12)

    def header_height(self) -> int:
        width = px(FIGURE_WIDTH) - self.header_left() - px(self.PAD)
        lines = max(1, len(wrap(self.subtitle, self.f_sub, width, _PROBE)))
        return px(self.PAD) + line_height(self.f_title) + lines * line_height(self.f_sub) + px(20)

    def gutter(self) -> int:
        needed = px(self.MIN_GUTTER)
        for _, _, label in self.arrows:
            if label:
                needed = max(needed, int(_PROBE.textlength(label, font=self.f_arrow)) + px(26))
        return needed

    def flow(self, panel: Panel, width: int) -> list[tuple[int, int, ImageFont.FreeTypeFont, str, str, bool]]:
        """Every line as (dx, dy, font, text, role, bullet), relative to the panel's padding."""
        inner = width - px(self.PANEL_PAD) * 2
        out: list[tuple[int, int, ImageFont.FreeTypeFont, str, str, bool]] = []
        y = 0
        for line in wrap(panel.title, self.f_panel, inner, _PROBE):
            out.append((0, y, self.f_panel, line, "title", False))
            y += line_height(self.f_panel)
        for line in wrap(panel.subtitle, self.f_sub, inner, _PROBE):
            out.append((0, y, self.f_sub, line, "subtitle", False))
            y += line_height(self.f_sub)
        y += px(9)
        text_width = inner - px(self.BULLET)
        for index, item in enumerate(panel.items):
            if index:
                y += px(self.ITEM_GAP)
            f = self.f_mono if item.mono else self.f_label
            role = "label-accent" if item.accent else "label"
            for n, line in enumerate(wrap(item.label, f, text_width, _PROBE)):
                out.append((px(self.BULLET), y, f, line, role, n == 0))
                y += line_height(f)
            for line in wrap(item.note, self.f_note, text_width, _PROBE):
                out.append((px(self.BULLET), y, self.f_note, line, "note", False))
                y += line_height(self.f_note)
        return out

    def measure(self, panel: Panel, width: int) -> int:
        _, last_y, last_font, *_ = self.flow(panel, width)[-1]
        return px(self.PANEL_PAD) + last_y + line_height(last_font) + px(self.PANEL_PAD)

    def layout(self) -> int:
        gutter = self.gutter()
        count = len(self.columns)
        width = (px(FIGURE_WIDTH) - px(self.PAD) * 2 - gutter * (count - 1)) // count
        top = self.header_height()
        tallest = top
        for c, column in enumerate(self.columns):
            y = top
            for panel in column:
                panel.x = px(self.PAD) + c * (width + gutter)
                panel.y = y
                panel.width = width
                panel.height = self.measure(panel, width)
                y += panel.height + px(self.PANEL_GAP)
            tallest = max(tallest, y - px(self.PANEL_GAP))
        height = tallest + px(self.PAD)
        return height + (height % SCALE)

    def render(self, palette: Palette, mark: Image.Image) -> Image.Image:
        height = self.layout()
        image = Image.new("RGBA", (px(FIGURE_WIDTH), height), palette.page)
        draw = ImageDraw.Draw(image)
        left, top = px(self.PAD), px(self.PAD)
        m = mark.resize((px(30), px(30)), Image.LANCZOS)
        image.paste(m, (left, top), m)
        draw.text((self.header_left(), top - px(2)), self.title, font=self.f_title, fill=palette.text)
        y = top - px(2) + line_height(self.f_title)
        for line in wrap(self.subtitle, self.f_sub, px(FIGURE_WIDTH) - self.header_left() - px(self.PAD), _PROBE):
            draw.text((self.header_left(), y), line, font=self.f_sub, fill=palette.text_muted)
            y += line_height(self.f_sub)
        rule_y = self.header_height() - px(11)
        draw.line([(left, rule_y), (px(FIGURE_WIDTH) - px(self.PAD), rule_y)], fill=palette.rule, width=SCALE)

        colours = {"title": palette.text, "subtitle": palette.text_muted, "label": palette.text, "label-accent": palette.accent_text, "note": palette.text_secondary}
        for column in self.columns:
            for panel in column:
                draw.rounded_rectangle(
                    (panel.x, panel.y, panel.x + panel.width, panel.y + panel.height),
                    radius=px(self.RADIUS),
                    fill=palette.surface,
                    outline=palette.accent if panel.emphasis else palette.border,
                    width=SCALE * (2 if panel.emphasis else 1),
                )
                ox, oy = panel.x + px(self.PANEL_PAD), panel.y + px(self.PANEL_PAD)
                for dx, dy, f, text, role, bullet in self.flow(panel, panel.width):
                    colour = palette.accent_text if (role == "title" and panel.emphasis) else colours[role]
                    if bullet:
                        dot = oy + dy + line_height(f) // 2 - px(2)
                        draw.ellipse([ox + px(2), dot, ox + px(6), dot + px(4)], fill=palette.accent)
                    draw.text((ox + dx, oy + dy), text, font=f, fill=colour)

        lookup = {panel.title: panel for column in self.columns for panel in column}
        for source, target, label in self.arrows:
            a, b = lookup[source], lookup[target]
            y = a.y + min(a.height, b.height) // 2
            x1, x2 = a.x + a.width, b.x
            draw.line([(x1 + px(4), y), (x2 - px(7), y)], fill=palette.border_strong, width=SCALE)
            draw.polygon([(x2 - px(7), y - px(4)), (x2 - px(1), y), (x2 - px(7), y + px(4))], fill=palette.border_strong)
            if label:
                w = int(draw.textlength(label, font=self.f_arrow))
                draw.text(((x1 + x2) // 2 - w // 2, y - line_height(self.f_arrow) - px(2)), label, font=self.f_arrow, fill=palette.text_muted)
        return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS)


@dataclass
class Row:
    depth: int
    name: str
    note: str = ""
    band: bool = False

    @property
    def directory(self) -> bool:
        return self.name.endswith("/")


class Tree:
    PAD = 30
    PANEL_PAD = 18
    INDENT = 16
    STUB = 8
    NAME_GAP = 20
    ROW_GAP = 6

    def __init__(self, title: str, subtitle: str, rows: list[Row]):
        self.title, self.subtitle, self.rows = title, subtitle, rows
        self.f_name = font("mono", 9)
        self.f_note = font("regular", 9)
        self.header = Figure(title, subtitle, [[Panel("x")]], [])

    def name_column(self) -> int:
        return max(px(self.INDENT) * r.depth + int(_PROBE.textlength(r.name, font=self.f_name)) for r in self.rows) + px(self.NAME_GAP)

    def row_height(self) -> int:
        return max(line_height(self.f_name), line_height(self.f_note))

    def last_child(self, index: int) -> bool:
        depth = self.rows[index].depth
        for r in self.rows[index + 1:]:
            if r.depth < depth:
                return True
            if r.depth == depth:
                return False
        return True

    def continues(self, index: int, depth: int) -> bool:
        """Whether an ancestor at `depth` has more children after row `index`."""
        for r in self.rows[index + 1:]:
            if r.depth < depth:
                return False
            if r.depth == depth:
                return True
        return False

    def render(self, palette: Palette, mark: Image.Image) -> Image.Image:
        top = self.header.header_height()
        rh = self.row_height() + px(self.ROW_GAP)
        card_h = px(self.PANEL_PAD) * 2 + rh * len(self.rows) - px(self.ROW_GAP)
        height = top + card_h + px(self.PAD)
        height += height % SCALE
        image = Image.new("RGBA", (px(FIGURE_WIDTH), height), palette.page)
        draw = ImageDraw.Draw(image)
        # Header, as on every figure.
        hf = self.header
        left = px(self.PAD)
        m = mark.resize((px(30), px(30)), Image.LANCZOS)
        image.paste(m, (left, px(self.PAD)), m)
        draw.text((hf.header_left(), px(self.PAD) - px(2)), self.title, font=hf.f_title, fill=palette.text)
        y = px(self.PAD) - px(2) + line_height(hf.f_title)
        for line in wrap(self.subtitle, hf.f_sub, px(FIGURE_WIDTH) - hf.header_left() - px(self.PAD), _PROBE):
            draw.text((hf.header_left(), y), line, font=hf.f_sub, fill=palette.text_muted)
            y += line_height(hf.f_sub)
        draw.line([(left, top - px(11)), (px(FIGURE_WIDTH) - left, top - px(11))], fill=palette.rule, width=SCALE)

        card = (left, top, px(FIGURE_WIDTH) - left, top + card_h)
        draw.rounded_rectangle(card, radius=px(12), fill=palette.surface, outline=palette.border, width=SCALE)
        x0 = left + px(self.PANEL_PAD)
        y0 = top + px(self.PANEL_PAD)
        notes_x = x0 + self.name_column()

        # Bands first: contiguous banded rows share one rounded band.
        i = 0
        while i < len(self.rows):
            if self.rows[i].band:
                j = i
                while j + 1 < len(self.rows) and self.rows[j + 1].band:
                    j += 1
                draw.rounded_rectangle((x0 - px(8), y0 + i * rh - px(3), card[2] - px(10), y0 + j * rh + self.row_height() + px(3)), radius=px(6), fill=palette.band)
                i = j + 1
            else:
                i += 1

        for index, row in enumerate(self.rows):
            ry = y0 + index * rh
            mid = ry + self.row_height() // 2
            if row.depth > 0:
                stem_x = x0 + px(self.INDENT) * (row.depth - 1) + px(4)
                end = mid if self.last_child(index) else ry + rh
                draw.line([(stem_x, ry - px(self.ROW_GAP)), (stem_x, end)], fill=palette.border_strong, width=SCALE)
                draw.line([(stem_x, mid), (stem_x + px(self.STUB), mid)], fill=palette.border_strong, width=SCALE)
                for depth in range(1, row.depth):
                    if self.continues(index, depth):
                        ax = x0 + px(self.INDENT) * (depth - 1) + px(4)
                        draw.line([(ax, ry - px(self.ROW_GAP)), (ax, ry + rh)], fill=palette.border_strong, width=SCALE)
            name_x = x0 + px(self.INDENT) * row.depth + (px(self.STUB) - px(2) if row.depth else 0)
            draw.text((name_x, ry), row.name, font=self.f_name, fill=palette.accent_text if row.directory else palette.text)
            if row.note:
                draw.text((notes_x, ry), row.note, font=self.f_note, fill=palette.text_secondary)
        return image.resize((FIGURE_WIDTH, height // SCALE), Image.LANCZOS)


def hero(palette: Palette) -> Image.Image:
    width, height = px(FIGURE_WIDTH), px(232)
    inset = px(2)
    card = (inset, inset, width - inset - 1, height - inset - 1)
    gradient = Image.new("RGBA", (width, height))
    fill = ImageDraw.Draw(gradient)
    top, bottom = parse_hex(palette.surface), parse_hex(palette.page)
    for row in range(height):
        t = row / max(1, height - 1)
        fill.line([(0, row), (width, row)], fill=tuple(int(top[c] + (bottom[c] - top[c]) * t) for c in range(3)))
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle(card, radius=px(22), fill=255)
    image = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    image.paste(gradient, (0, 0), mask)
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(card, radius=px(22), outline=palette.border_strong, width=SCALE)

    # The artwork stands a little taller than the wordmark's capitals, so the two read as one lockup.
    mark = draw_mark(px(82), palette.mark_top, palette.mark_bottom, None, crop=True)
    art = mark.getchannel("A").getbbox()
    assert art
    art_left, art_top = art[0], art[1]
    art_w, art_h = art[2] - art[0], art[3] - art[1]
    f_word, f_tag = font("bold", 60), font("regular", 14)
    word, tag = "Vowd", "Held, not charged. Refundable RSVP bonds on the Fiber Network."
    word_box = draw.textbbox((0, 0), word, font=f_word)
    tag_box = draw.textbbox((0, 0), tag, font=f_tag)
    gap, tag_gap, rule_gap, rule_h = px(22), px(18), px(20), px(3)
    block_h = art_h + tag_gap + (tag_box[3] - tag_box[1]) + rule_gap + rule_h
    art_y = inset + (height - inset * 2 - block_h) // 2
    block_w = art_w + gap + (word_box[2] - word_box[0])
    art_x = (width - block_w) // 2
    image.paste(mark, (art_x - art_left, art_y - art_top), mark)
    draw.text((art_x + art_w + gap - word_box[0], art_y + art_h // 2 - (word_box[1] + word_box[3]) // 2), word, font=f_word, fill=palette.text)
    tag_y = art_y + art_h + tag_gap - tag_box[1]
    draw.text(((width - (tag_box[2] - tag_box[0])) // 2 - tag_box[0], tag_y), tag, font=f_tag, fill=palette.text_muted)
    rule_y = art_y + art_h + tag_gap + (tag_box[3] - tag_box[1]) + rule_gap
    draw.rounded_rectangle(((width - px(46)) // 2, rule_y, (width + px(46)) // 2, rule_y + rule_h), radius=px(2), fill=palette.accent)
    return image.resize((FIGURE_WIDTH, 232), Image.LANCZOS)


# ---------------------------------------------------------------- content

def pipeline() -> Figure:
    reserve = Panel("Reserve", "the guest's browser", [
        Item("Passkey unlocks the wallet", "WebAuthn PRF derives the Fiber node and CKB keys in the page; no seed phrase, no app"),
        Item("Gift and private channel", "first time only: Vowd's treasury sponsors the CKB, then a channel to Vowd's hub, a few minutes"),
        Item("send_payment(tlc_expiry_limit)", "pinned by the server, so the hold window is exact", mono=True),
    ])
    never = Panel("What Vowd never does", "decisions, enforced in code", [
        Item("Settle a checked-in hash", "the guarded state machine refuses it"),
        Item("Restart a node with a live hold", "fnn v0.10.1 cannot recover one"),
        Item("Leave a hold to expire", "the deadline guard resolves it first"),
    ])
    held = Panel("Held on the host's node", "a hold invoice: payment hash only", [
        Item("new_invoice(payment_hash)", "the preimage is sealed (AES-256-GCM) before the invoice exists", mono=True),
        Item("Deadline guard", "resolves every hold 30 minutes before Fiber's fail-back point"),
        Item("Watchtower", "guards the guest's channel while the page is closed; caught a staged cheat twice on testnet", accent=True),
        Item("Passkey recovery", "a cleared browser rebuilds the same wallet; its old channel's money comes back"),
    ], emphasis=True)
    released = Panel("Checked in: released", "the door scan or a check-in code", [
        Item("cancel_invoice", "nothing moves and no fee: on the guest's screen in about a second", mono=True, accent=True),
    ])
    kept = Panel("No-show: kept", "after the end plus grace", [
        Item("settle_invoice", "to the host's node, or a node the host named", mono=True),
    ])
    log = Panel("Signed attendance log", "public at /log/<event>", [
        Item("Ed25519, hash-chained", "every outcome, with its payment hash"),
    ])
    return Figure(
        "How one seat works",
        "A bond is a Fiber hold invoice: locked when the guest reserves, released at the door, kept only for a no-show.",
        [[reserve, never], [held], [released, kept, log]],
        [("Reserve", "Held on the host's node", "lock"), ("Held on the host's node", "Checked in: released", "door scan")],
    )


def repository() -> Figure:
    web = Panel("Web app", "Next.js 16, pages on Vercel", [
        Item("src/app/e/[slug]/", "event page: reserve, invite gate, network switch", mono=True),
        Item("src/components/guest/HoldPage.tsx", "each setup step with its real result, restore offer", mono=True),
        Item("src/lib/client/wallet/fiber-wallet.ts", "fiber-js node in the page, passkey keys, watchtower link", mono=True),
        Item("src/app/api/", "thin routes over src/lib/server/services", mono=True),
    ])
    core = Panel("Hold core", "src/lib/server, one SQLite database (WAL)", [
        Item("services/holds.ts", "guarded transitions: a checked-in hash is never settled", mono=True, accent=True),
        Item("shared/timing.ts", "pinned hold windows and guard times", mono=True),
        Item("jobs/guard.ts, jobs/reconcile.ts", "deadline guard; every hold rebuilt from node state on start", mono=True),
        Item("services/wallet-recovery.ts", "passkey salt backup, lost-channel close", mono=True),
        Item("db/migrations.ts", "12 migrations, table rebuilds backed up first", mono=True),
    ], emphasis=True)
    fiber = Panel("Fiber side", "fnn v0.10.1 under systemd", [
        Item("src/watchtower/main.ts", "watchtower gateway: per-wallet token, hub-channel check", mono=True),
        Item("jobs/watchtower-payouts.ts", "forwards settled shares to the guest's address", mono=True),
        Item("scripts/nodes/", "hub, receiving node, invoice-only Biscuit token", mono=True),
        Item("deploy/", "units, Caddy, server bootstrap; testnet and mainnet side by side", mono=True),
    ])
    return Figure(
        "What lives in the repository",
        "One web app, one worker and Vowd's Fiber nodes; the same code runs on testnet and mainnet.",
        [[web], [core], [fiber]],
        [("Web app", "Hold core", "HTTPS + SSE"), ("Hold core", "Fiber side", "JSON-RPC")],
    )


def tree() -> Tree:
    rows = [
        Row(0, "vowd/", "refundable RSVP bonds on the Fiber Network"),
        Row(1, "src/app/", "pages and thin API routes (Next.js 16)"),
        Row(1, "src/components/", "guest, host and door screens"),
        Row(1, "src/lib/server/", "everything that touches money"),
        Row(2, "services/holds.ts", "the guarded hold state machine", band=True),
        Row(2, "services/wallet-recovery.ts", "rebuild a wallet from its passkey", band=True),
        Row(2, "jobs/guard.ts", "returns a hold 30 minutes before Fiber would", band=True),
        Row(2, "jobs/watchtower-payouts.ts", "forwards what the watchtower settles", band=True),
        Row(2, "watchtower/gateway.ts", "one guest's watches, nobody else's", band=True),
        Row(1, "src/lib/shared/network.ts", "every testnet and mainnet difference in one file"),
        Row(1, "src/worker/main.ts", "the second process: polling, guard, settlement, payouts"),
        Row(1, "src/watchtower/main.ts", "the watchtower gateway process"),
        Row(1, "scripts/e2e/", "real runs: drills, watchtower cheat, recovery, mainnet journey"),
        Row(1, "scripts/deploy/", "server kits, mainnet operations, key export"),
        Row(1, "deploy/", "systemd units, Caddy, bootstrap scripts"),
        Row(1, "tests/", "unit, API, job and feature tests on the Fiber simulator"),
        Row(1, "tools/make_readme_art.py", "this art and every logo file"),
    ]
    for r in rows:
        path = ROOT / ("src/lib/server/" + r.name if r.depth == 2 else r.name)
        if r.depth and not path.exists():
            raise SystemExit(f"tree names {path}, which does not exist")
    return Tree("The repository at a glance", "The banded files are where a reviewer should start: everything that can move money.", rows)


# ---------------------------------------------------------------- main

def png_bytes(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def main() -> int:
    check = "--check" in sys.argv
    for kind, path in FONTS.items():
        if not path.is_file():
            print(f"ERROR: the {kind} font is missing at {path}.")
            return 2
    problems = audit(LIGHT) + audit(DARK)
    if problems:
        print("\nContrast below AA; nothing written.")
        return 1

    files: dict[Path, bytes] = {}
    icon = svg_mark(PAPER, AMBER, TILE).encode()
    files[OUT_BRAND / "vowd-mark.svg"] = svg_mark(NAVY, AMBER_DEEP, None).encode()
    files[OUT_BRAND / "vowd-mark-dark.svg"] = svg_mark(PAPER, AMBER, None).encode()
    files[OUT_BRAND / "vowd-icon.svg"] = icon
    files[ROOT / "src" / "app" / "icon.svg"] = icon
    files[ROOT / "src" / "app" / "apple-icon.png"] = png_bytes(draw_mark(180, PAPER, AMBER, TILE, tile_radius=None))

    mark = draw_mark(256, PAPER, AMBER, TILE)
    files[OUT_README / "hero-dark.png"] = png_bytes(hero(DARK))
    files[OUT_README / "hero-light.png"] = png_bytes(hero(LIGHT))
    files[OUT_README / "pipeline.png"] = png_bytes(pipeline().render(LIGHT, mark))
    files[OUT_README / "repository.png"] = png_bytes(repository().render(LIGHT, mark))
    files[OUT_README / "tree.png"] = png_bytes(tree().render(LIGHT, mark))

    changed = [p for p, data in files.items() if not p.exists() or p.read_bytes() != data]
    for p in changed:
        print(("would write " if check else "wrote ") + str(p.relative_to(ROOT)))
    if not check:
        for p in changed:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(files[p])
    if not changed:
        print("everything is up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
