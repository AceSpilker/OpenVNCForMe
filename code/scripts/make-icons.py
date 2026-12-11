"""生成应用图标（OpenVNCForMe）。

用法：backend/.venv/bin/python scripts/make-icons.py            生成下面这些图标文件
      backend/.venv/bin/python scripts/make-icons.py --preview  只出一张预览图，不改任何文件

图标按 1024×1024 的设计稿坐标来画，所有尺寸都从同一套坐标渲染（先放大画，再整体缩小，边缘干净）。
尺寸小的时候线条有最小像素宽度，太细的细节（指针、远山）会去掉，保证 16 / 32 像素也认得出来。

设计：天蓝 → 靛蓝的圆角底（和应用里的标志同一个渐变），上面一台白色显示器，
屏幕里是青绿山水和一轮红日，右下角一个鼠标指针，合起来就是「远程桌面」。

产物：
  electron/builder/icon.png             1024×1024，系统图标母版（四周留白、圆角外形，按 macOS 图标规范）
  electron/builder/icon.icns            macOS 应用图标（16 → 1024 共 10 档，需要 macOS 自带的 iconutil）
  electron/builder/icon.ico             Windows 图标（16 / 24 / 32 / 48 / 64 / 128 / 256）
  electron/builder/tray-template*.png   macOS 菜单栏图标：纯黑模板图，系统自动适配深浅色
  electron/builder/tray-color*.png      Windows / Linux 托盘图标
  frontend/src/assets/app-icon.png      界面里的标志（标题栏、启动页、锁定页、向导），裁到圆角外沿，256×256
  frontend/public/favicon.png           浏览器标签页图标，64×64

依赖：Pillow、numpy（后端虚拟环境里都有）。
"""
from __future__ import annotations

import argparse
import io
import math
import shutil
import struct
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / "electron" / "builder"
# 整数倍缩小用 Box 滤镜（就是精确的平均），边缘不会出现振铃
RESAMPLE = Image.Resampling.BOX

Box = tuple[float, float, float, float]
Point = tuple[float, float]

DESIGN = 1024.0  # 设计稿边长
FULL: Box = (0.0, 0.0, DESIGN, DESIGN)
# 圆角底在设计稿里的位置：按 macOS 图标规范，四周留出约 10% 的空隙
TILE: Box = (100.0, 100.0, 924.0, 924.0)
SQUIRCLE_N = 5.0  # 圆角底的连续曲率（超椭圆指数），观感与系统的圆角图标一致


def rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip("#")
    return tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))


WHITE = rgb("FFFFFF")
# 圆角底：天蓝 → 靛蓝
TILE_STOPS = [(0.0, rgb("1CB8F2")), (0.5, rgb("3B87F6")), (1.0, rgb("6157EE"))]
BEZEL_STOPS = [(0.0, rgb("FFFFFF")), (1.0, rgb("EAF0F8"))]
STAND_STOPS = [(0.0, rgb("E4EBF5")), (1.0, rgb("C6D3E4"))]
# 屏幕里的青绿山水：越近越深
SKY_STOPS = [(0.0, rgb("86D4FF")), (0.5, rgb("CDEFFF")), (0.76, rgb("FFF1CF")), (1.0, rgb("FFE6B5"))]
SUN_STOPS = [(0.0, rgb("FF8E9A")), (1.0, rgb("F0355B"))]
FAR_STOPS = [(0.0, rgb("78CBEF")), (1.0, rgb("4FB2E2"))]
MID_STOPS = [(0.0, rgb("43D2A0")), (1.0, rgb("18B07F"))]
FRONT_STOPS = [(0.0, rgb("16AE7C")), (1.0, rgb("057A55"))]
TRAY_BLUE = rgb("1A8FE0")


class Canvas:
    """不透明的 RGB 画布，按设计稿坐标作画。

    各部分先用遮罩叠在画布上，外轮廓的透明度留到最后一步才乘上去——
    这样缩小的时候，透明的边缘不会渗进黑色。
    viewport 是这块画布覆盖的设计稿范围 (x0, y0, x1, y1)。
    """

    def __init__(self, k: float, viewport: Box) -> None:
        self.k = k  # 一个设计单位等于多少画布像素
        self.ox, self.oy = viewport[0], viewport[1]
        self.w = round((viewport[2] - viewport[0]) * k)
        self.h = round((viewport[3] - viewport[1]) * k)
        self.img = Image.new("RGB", (self.w, self.h), (0, 0, 0))

    @classmethod
    def for_icon(cls, size: int, ss: int, viewport: Box = FULL) -> "Canvas":
        """成品是 size×size 像素，每个像素先画成 ss×ss 的画布"""
        return cls(size * ss / (viewport[2] - viewport[0]), viewport)

    def xy(self, x: float, y: float) -> Point:
        return (x - self.ox) * self.k, (y - self.oy) * self.k

    def origin_px(self, x: float, y: float) -> tuple[int, int]:
        return round((x - self.ox) * self.k), round((y - self.oy) * self.k)

    def blank(self) -> Image.Image:
        return Image.new("L", (self.w, self.h), 0)

    def solid(self, value: int = 255) -> Image.Image:
        return Image.new("L", (self.w, self.h), value)

    def _grid(self) -> tuple[np.ndarray, np.ndarray]:
        ys, xs = np.mgrid[0 : self.h, 0 : self.w].astype(np.float32)
        return xs / self.k + self.ox, ys / self.k + self.oy

    # ---------- 遮罩
    def rounded(self, box: Box, radius: float) -> Image.Image:
        mask = self.blank()
        ImageDraw.Draw(mask).rounded_rectangle([*self.xy(box[0], box[1]), *self.xy(box[2], box[3])], radius=radius * self.k, fill=255)
        return mask

    def self_rounded(self, radius: float) -> Image.Image:
        """把整块画布的边缘按 radius 做圆角（贴到别的画布上时用）"""
        mask = self.blank()
        ImageDraw.Draw(mask).rounded_rectangle([0, 0, self.w - 1, self.h - 1], radius=radius * self.k, fill=255)
        return mask

    def ellipse(self, box: Box) -> Image.Image:
        mask = self.blank()
        ImageDraw.Draw(mask).ellipse([*self.xy(box[0], box[1]), *self.xy(box[2], box[3])], fill=255)
        return mask

    def polygon(self, points: list[Point]) -> Image.Image:
        mask = self.blank()
        ImageDraw.Draw(mask).polygon([self.xy(x, y) for x, y in points], fill=255)
        return mask

    def ridge(self, base_y: float, peaks: list[tuple[float, float, float]], x0: float, x1: float, bottom: float) -> Image.Image:
        """山：从 base_y 向上隆起几座圆头的峰，峰线以下一直填到底。
        每座峰写成 (峰顶在 x0→x1 之间的位置, 高度, 宽窄)，后两项是设计坐标上的长度"""
        count = max(2, int((x1 - x0) * self.k))
        points = []
        for i in range(count + 1):
            x = x0 + (x1 - x0) * i / count
            height = sum(h * math.exp(-((x - (x0 + (x1 - x0) * f)) / s) ** 2) for f, h, s in peaks)
            points.append((x, base_y - height))  # 设计坐标，交给 polygon 换算一次
        points += [(x1, bottom), (x0, bottom)]
        return self.polygon(points)

    def squircle(self, box: Box) -> Image.Image:
        """连续曲率的圆角方块（超椭圆）"""
        xs, ys = self._grid()
        cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        a = (box[2] - box[0]) / 2
        value = (np.abs(xs - cx) / a) ** SQUIRCLE_N + (np.abs(ys - cy) / a) ** SQUIRCLE_N
        return Image.fromarray(np.where(value <= 1.0, 255, 0).astype(np.uint8), "L")

    def blur(self, mask: Image.Image, radius: float) -> Image.Image:
        return mask.filter(ImageFilter.GaussianBlur(radius * self.k))

    # ---------- 渐变
    def linear(self, stops: list[tuple[float, tuple[int, int, int]]], start: Point, end: Point) -> Image.Image:
        """沿线段 start → end 的渐变（设计稿坐标）"""
        xs, ys = self._grid()
        dx, dy = end[0] - start[0], end[1] - start[1]
        t = ((xs - start[0]) * dx + (ys - start[1]) * dy) / (dx * dx + dy * dy)
        positions = [s[0] for s in stops]
        out = np.empty((self.h, self.w, 3), dtype=np.uint8)
        for channel in range(3):
            out[..., channel] = np.interp(t, positions, [s[1][channel] for s in stops]).astype(np.uint8)
        return Image.fromarray(out, "RGB")

    def radial(self, center: Point, radius: float) -> Image.Image:
        """中心 255、到 radius 处衰减到 0 的圆形光晕（设计稿坐标）"""
        xs, ys = self._grid()
        distance = np.sqrt((xs - center[0]) ** 2 + (ys - center[1]) ** 2) / radius
        return Image.fromarray((np.clip(1.0 - distance, 0.0, 1.0) ** 2.2 * 255).astype(np.uint8), "L")

    # ---------- 合成
    def paste(self, source: Image.Image | tuple[int, int, int], mask: Image.Image, pos: tuple[int, int] = (0, 0)) -> None:
        if isinstance(source, tuple):
            source = Image.new("RGB", (self.w, self.h), source)
        self.img.paste(source, pos, mask)


def faint(mask: Image.Image, alpha: float) -> Image.Image:
    """把遮罩的浓度降到 alpha"""
    return mask.point(lambda v: round(v * alpha))


# ---------------------------------------------------------------- 图标本体

def detail_level(size: int) -> str:
    if size >= 128:
        return "full"
    if size >= 48:
        return "mid"
    return "low"


def render(size: int, ss: int | None = None, viewport: Box = FULL, level: str | None = None) -> Image.Image:
    """渲染一个 size×size 的图标。viewport 取圆角底那一块（TILE）时，得到界面里用的标志"""
    if ss is None:
        ss = max(2, min(32, 2048 // size))
    level = level or detail_level(size)
    tile_only = viewport != FULL
    c = Canvas.for_icon(size, ss, viewport)
    units_per_px = (viewport[2] - viewport[0]) / size

    def thick(design: float, px: float) -> float:
        """小尺寸下，这个长度不到 px 个成品像素就加粗到 px"""
        return max(design, px * units_per_px)

    # ---------- 圆角底
    tile_mask = c.solid() if tile_only else c.squircle(TILE)
    c.paste(c.linear(TILE_STOPS, (TILE[0], TILE[1]), (TILE[2], TILE[3])), tile_mask)
    # 左上角一道柔光，右下角略暗，图标有起伏
    c.paste(WHITE, ImageChops.multiply(faint(c.blur(c.radial((250, 210), 560), 40), 0.30), tile_mask))
    c.paste(rgb("1E1B6B"), ImageChops.multiply(faint(c.blur(c.radial((900, 950), 700), 60), 0.22), tile_mask))

    # ---------- 显示器
    bezel: Box = (212.0, 284.0, 812.0, 682.0)
    inset = thick(22, 1.7)
    screen: Box = (bezel[0] + inset, bezel[1] + inset, bezel[2] - inset, bezel[3] - inset)
    bezel_radius = 62.0
    screen_radius = max(12.0, bezel_radius - inset * 0.55)
    if level == "low":
        # 16 / 32 像素：底座加粗
        neck: Box = (460.0, 676.0, 564.0, 722.0)
        base: Box = (360.0, 722.0, 664.0, 760.0)
    else:
        neck = (472.0, 676.0, 552.0, 722.0)
        base = (380.0, 722.0, 644.0, 754.0)

    # 投影
    shadow = ImageChops.lighter(faint(c.blur(c.rounded(bezel, bezel_radius), 16), 0.30), faint(c.blur(c.rounded(base, 16), 10), 0.30))
    shifted = c.blank()
    shifted.paste(shadow, (0, round(14 * c.k)))
    c.paste(rgb("0F1670"), shifted)
    stand_shade = c.linear(STAND_STOPS, (0, neck[1]), (0, base[3]))
    c.paste(stand_shade, c.rounded(neck, thick(12, 1.4)))
    c.paste(stand_shade, c.rounded(base, thick(16, 2.0)))
    c.paste(c.linear(BEZEL_STOPS, (0, bezel[1]), (0, bezel[3])), c.rounded(bezel, bezel_radius))

    # ---------- 屏幕：青绿山水
    sw, sh = screen[2] - screen[0], screen[3] - screen[1]
    sx, sy = screen[0], screen[1]
    s = Canvas(c.k, screen)
    s.paste(s.linear(SKY_STOPS, (0, sy), (0, sy + sh)), s.solid())

    sun_r = thick(44, 1.5)
    sun_c: Point = (sx + sw * 0.72, sy + sh * 0.235)
    sun_box: Box = (sun_c[0] - sun_r, sun_c[1] - sun_r, sun_c[0] + sun_r, sun_c[1] + sun_r)
    far = sun_r * 1.6
    glow: Box = (sun_c[0] - far, sun_c[1] - far, sun_c[0] + far, sun_c[1] + far)
    s.paste(WHITE, faint(s.blur(s.ellipse(glow), sun_r * 0.3), 0.5))
    s.paste(s.linear(SUN_STOPS, (sun_box[0], sun_box[1]), (sun_box[2], sun_box[3])), s.ellipse(sun_box))

    bottom = sy + sh
    # 屏幕上沿压着一道阴影，画面像是嵌在边框里的
    s.paste(rgb("0B4A6F"), faint(s.blur(s.rounded((sx, sy - 30, sx + sw, sy + 26), 20), 10), 0.20))
    if level == "full":
        s.paste(s.linear(FAR_STOPS, (0, sy), (0, bottom)), s.ridge(sy + sh * 0.62, [(0.08, sh * 0.17, 78), (0.42, sh * 0.24, 92), (0.82, sh * 0.15, 80)], sx, sx + sw, bottom))
        # 山腰一道雾
        mist: Box = (sx - 20, sy + sh * 0.585, sx + sw + 20, sy + sh * 0.655)
        s.paste(WHITE, faint(s.blur(s.rounded(mist, 20), 14), 0.6))
        s.paste(s.linear(MID_STOPS, (0, sy), (0, bottom)), s.ridge(sy + sh * 0.82, [(0.20, sh * 0.21, 108), (0.70, sh * 0.27, 122)], sx, sx + sw, bottom))
        s.paste(s.linear(FRONT_STOPS, (0, sy), (0, bottom)), s.ridge(sy + sh * 1.06, [(0.34, sh * 0.27, 220), (0.96, sh * 0.12, 120)], sx, sx + sw, bottom))
    elif level == "mid":
        s.paste(s.linear(FAR_STOPS, (0, sy), (0, bottom)), s.ridge(sy + sh * 0.68, [(0.16, sh * 0.17, 100), (0.74, sh * 0.22, 120)], sx, sx + sw, bottom))
        s.paste(s.linear(FRONT_STOPS, (0, sy), (0, bottom)), s.ridge(sy + sh * 1.0, [(0.42, sh * 0.26, 210), (1.0, sh * 0.12, 120)], sx, sx + sw, bottom))
    else:
        hill: Box = (sx - 40, sy + sh * 0.54, sx + sw + 40, bottom + 40)
        s.paste(s.linear(FRONT_STOPS, (0, sy), (0, bottom)), s.rounded(hill, sw * 0.24))

    # ---------- 鼠标指针：远程控制的提示
    if level == "full":
        cursor = [(0, 0), (0, 0.68), (0.165, 0.535), (0.275, 0.80), (0.395, 0.75), (0.29, 0.49), (0.49, 0.49)]
        tip: Point = (sx + sw * 0.54, sy + sh * 0.47)
        height = sh * 0.34
        shape = s.polygon([(tip[0] + x * height, tip[1] + y * height) for x, y in cursor])
        drop = s.blank()
        drop.paste(faint(s.blur(shape, 5), 0.38), (round(4 * s.k), round(7 * s.k)))
        s.paste(rgb("0B3B5C"), drop)
        s.paste(rgb("1F3A52"), faint(ImageChops.subtract(s.blur(shape, 2.5), shape), 0.34))
        s.paste(WHITE, shape)

    c.paste(s.img, s.self_rounded(screen_radius), c.origin_px(screen[0], screen[1]))

    out = c.img.resize((size, size), RESAMPLE)
    if tile_only:
        return out.convert("RGBA")
    result = out.convert("RGBA")
    result.putalpha(c.squircle(TILE).resize((size, size), RESAMPLE))
    return result


# ---------------------------------------------------------------- 托盘图标

def render_tray(size: int, template: bool = True) -> Image.Image:
    """菜单栏 / 托盘用的显示器图形：外框实心、屏幕挖空，16 像素下也认得出。
    template=True 是纯黑模板图（macOS 自己配色）；否则用品牌蓝。"""
    c = Canvas(size * 16, (0.0, 0.0, 16.0, 16.0))
    frame = ImageChops.subtract(c.rounded((1.5, 2.5, 14.5, 11.3), 2.2), c.rounded((3.2, 4.2, 12.8, 9.6), 0.9))
    alpha = ImageChops.lighter(frame, c.rounded((6.9, 11.0, 9.1, 13.1), 0.5))
    alpha = ImageChops.lighter(alpha, c.rounded((4.4, 13.1, 11.6, 14.5), 0.7))
    img = Image.new("RGBA", (size, size), ((0, 0, 0) if template else TRAY_BLUE) + (0,))
    img.putalpha(alpha.resize((size, size), RESAMPLE))
    return img


# ---------------------------------------------------------------- 容器格式

ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]
ICNS_POINTS = [16, 32, 128, 256, 512]  # 每一档再配一张 @2x
FRAME_SIZES = sorted(set(ICO_SIZES + ICNS_POINTS + [p * 2 for p in ICNS_POINTS]))


def write_ico(path: Path, frames: dict[int, Image.Image]) -> None:
    """Windows 图标：每一档单独存成 PNG，再按 ICO 的格式拼起来（Vista 起支持 PNG 条目）"""
    blobs: list[tuple[int, bytes]] = []
    for size in ICO_SIZES:
        buf = io.BytesIO()
        frames[size].save(buf, format="PNG")
        blobs.append((size, buf.getvalue()))
    header = struct.pack("<HHH", 0, 1, len(blobs))
    offset = 6 + 16 * len(blobs)
    entries = b""
    body = b""
    for size, blob in blobs:
        width = 0 if size >= 256 else size  # 256 在目录项里记作 0
        entries += struct.pack("<BBBBHHII", width, width, 0, 0, 1, 32, len(blob), offset)
        body += blob
        offset += len(blob)
    path.write_bytes(header + entries + body)


def write_icns(path: Path, frames: dict[int, Image.Image]) -> None:
    """macOS 图标：用系统自带的 iconutil 拼出完整的 iconset。
    不用 Pillow 直接存 .icns：它的小尺寸档是 JPEG2000，档位也不全。"""
    if shutil.which("iconutil") is None:
        print("没有找到 iconutil（不是 macOS）：跳过 icon.icns，到 Mac 上再生成")
        return
    with tempfile.TemporaryDirectory() as tmp:
        iconset = Path(tmp) / "icon.iconset"
        iconset.mkdir()
        for points in ICNS_POINTS:
            frames[points].save(iconset / f"icon_{points}x{points}.png")
            frames[points * 2].save(iconset / f"icon_{points}x{points}@2x.png")
        subprocess.run(["iconutil", "-c", "icns", str(iconset), "-o", str(path)], check=True)


def write_png(path: Path, img: Image.Image) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, format="PNG", optimize=True)


# ---------------------------------------------------------------- 预览

def preview(frames: dict[int, Image.Image]) -> Image.Image:
    """一张对比图：浅底、深底各放一个大图和各档尺寸，外加托盘图标"""
    half, height = 760, 560
    width = half * 2
    dark = rgb("1D222B")
    sheet = Image.new("RGB", (width, height), rgb("F4F6FA"))
    sheet.paste(Image.new("RGB", (half, height), dark), (half, 0))
    big = frames[1024].resize((360, 360), Image.Resampling.LANCZOS)
    nearest = Image.Resampling.NEAREST
    for x0, ink in ((0, (0, 0, 0)), (half, (255, 255, 255))):
        sheet.paste(big, (x0 + 28, 100), big)
        x = x0 + 420
        for size in (128, 64, 48):
            sheet.paste(frames[size], (x, 40), frames[size])
            x += size + 24
        # 小尺寸：原大与放大四倍并排
        y = 220
        for size in (32, 24, 16):
            img = frames[size]
            sheet.paste(img, (x0 + 420, y), img)
            zoomed = img.resize((size * 4, size * 4), nearest)
            sheet.paste(zoomed, (x0 + 472, y - (size * 4 - size) // 2), zoomed)
            y += 100
        # 托盘图标：彩色版，以及按这一侧底色着色的模板图
        color_tray = render_tray(32, template=False)
        sheet.paste(color_tray, (x0 + 660, 240), color_tray)
        glyph = render_tray(16).resize((64, 64), nearest)
        tinted = Image.new("RGBA", glyph.size, ink + (0,))
        tinted.putalpha(glyph.getchannel("A"))
        sheet.paste(tinted, (x0 + 660, 300), tinted)
    return sheet


# ---------------------------------------------------------------- 入口

def main() -> None:
    ap = argparse.ArgumentParser(description="生成 OpenVNCForMe 的应用图标")
    ap.add_argument("--preview", action="store_true", help="只输出一张预览图，不改任何图标文件")
    args = ap.parse_args()

    frames = {size: render(size) for size in FRAME_SIZES}
    if args.preview:
        path = Path(tempfile.gettempdir()) / "ovnc-icon-preview.png"
        preview(frames).save(path)
        print(f"预览图：{path}")
        return

    outputs: list[Path] = []

    def emit(path: Path, img: Image.Image) -> None:
        write_png(path, img)
        outputs.append(path)

    emit(BUILD / "icon.png", frames[1024])
    write_ico(BUILD / "icon.ico", frames)
    outputs.append(BUILD / "icon.ico")
    write_icns(BUILD / "icon.icns", frames)
    outputs.append(BUILD / "icon.icns")
    emit(BUILD / "tray-template.png", render_tray(16))
    emit(BUILD / "tray-template@2x.png", render_tray(32))
    emit(BUILD / "tray-color.png", frames[32])
    emit(BUILD / "tray-color@2x.png", frames[64])
    emit(ROOT / "frontend" / "src" / "assets" / "app-icon.png", render(256, viewport=TILE))
    emit(ROOT / "frontend" / "public" / "favicon.png", render(64, viewport=TILE))

    print("已生成：")
    for path in outputs:
        if path.exists():
            print(f"  {path.relative_to(ROOT)}  {path.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
