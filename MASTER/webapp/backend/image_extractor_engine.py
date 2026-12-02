"""
Image Extractor Pro — Core Extraction, Quality Analysis, Naming & Reporting Engine
================================================================================
Extracts original, uncompressed, unresized embedded images directly from:
  - Excel workbooks: .xlsx, .xlsm, .xltx, .xltm, and legacy .xls
  - PowerPoint decks: .pptx, .pptm, and legacy .ppt

Never uses rendered screenshots as default extraction; preserves exact raw
media bytes, pixel dimensions, format, ICC color profiles, and transparency.
"""

from __future__ import annotations

import csv
import hashlib
import io
import math
import os
import posixpath
import re
import shutil
import struct
import tempfile
import threading
import uuid
import xml.etree.ElementTree as ET
import zipfile
import zlib
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from PIL import Image, ImageOps

try:
    import pillow_heif
    pillow_heif.register_heif_opener()
except Exception:
    pass

try:
    import olefile  # type: ignore
except ImportError:
    olefile = None


SUPPORTED_EXCEL_EXTS = {".xlsx", ".xlsm", ".xltx", ".xltm", ".xls"}
SUPPORTED_PPT_EXTS = {".pptx", ".pptm", ".ppt"}
SUPPORTED_INPUT_EXTS = SUPPORTED_EXCEL_EXTS | SUPPORTED_PPT_EXTS

IMAGE_MEDIA_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp",
    ".tif", ".tiff", ".emf", ".wmf", ".svg", ".ico",
    ".heic", ".heif", ".avif",
}

DEFAULT_FILENAME_TEMPLATE = "{source}_{sheet_or_slide}_{seq}"


def sanitize_filename_part(value: str, fallback: str = "item") -> str:
    """Sanitize a string so it is safe on Windows, macOS, Linux and SMB shares."""
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", str(value or "")).strip(" .")
    cleaned = re.sub(r"\s+", "_", cleaned)
    cleaned = re.sub(r"_+", "_", cleaned).strip("_")
    return cleaned[:120] or fallback


def format_bytes_human(num_bytes: int) -> str:
    if num_bytes <= 0:
        return "0 B"
    units = ["B", "KB", "MB", "GB"]
    idx = min(len(units) - 1, int(math.floor(math.log(num_bytes, 1024))))
    val = num_bytes / (1024 ** idx)
    return f"{val:.1f} {units[idx]}" if idx > 0 else f"{int(val)} B"


def compute_aspect_ratio(width: int, height: int) -> str:
    if width <= 0 or height <= 0:
        return "N/A"
    g = math.gcd(width, height)
    rw = width // g
    rh = height // g
    if rw > 50 or rh > 50:
        return f"{width / height:.2f}:1"
    return f"{rw}:{rh}"


def classify_quality(width: int, height: int) -> str:
    """
    Classify image quality purely from real pixel dimensions.
    Returns 'High', 'Medium', or 'Low'.
    """
    if width <= 0 or height <= 0:
        return "Low"
    max_side = max(width, height)
    min_side = min(width, height)
    pixels = width * height
    if (max_side >= 1000 and min_side >= 500) or pixels >= 800_000:
        return "High"
    if (max_side >= 400 and min_side >= 200) or pixels >= 120_000:
        return "Medium"
    return "Low"


def quality_label(tier: str) -> str:
    return {
        "High": "High Resolution",
        "Medium": "Medium Resolution",
        "Low": "Low Resolution",
    }.get(tier, "Low Resolution")


def sniff_image_format(raw: bytes, ext_hint: str = "") -> tuple[str, str]:
    """Identify image format and canonical file extension from magic bytes or extension hint."""
    if raw[:3] == b"\xff\xd8\xff":
        return "JPG", ".jpg"
    if raw[:8] == b"\x89PNG\r\n\x1a\n":
        return "PNG", ".png"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "GIF", ".gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "WEBP", ".webp"
    if raw[:2] == b"BM":
        return "BMP", ".bmp"
    if raw[:4] in (b"II*\x00", b"MM\x00*"):
        return "TIFF", ".tiff"
    if raw[:4] == b"\x01\x00\x00\x00" and len(raw) >= 44 and raw[40:44] == b" EMF":
        return "EMF", ".emf"
    if raw[:4] == b"\xd7\xcd\xc6\x9a" or raw[:4] == b"\x01\x00\x09\x00":
        return "WMF", ".wmf"
    if b"<svg" in raw[:512].lower():
        return "SVG", ".svg"

    ext = ext_hint.lower().strip()
    if not ext.startswith(".") and ext:
        ext = "." + ext
    fmt_map = {
        ".jpg": ("JPG", ".jpg"),
        ".jpeg": ("JPG", ".jpeg"),
        ".png": ("PNG", ".png"),
        ".webp": ("WEBP", ".webp"),
        ".gif": ("GIF", ".gif"),
        ".bmp": ("BMP", ".bmp"),
        ".tif": ("TIFF", ".tif"),
        ".tiff": ("TIFF", ".tiff"),
        ".emf": ("EMF", ".emf"),
        ".wmf": ("WMF", ".wmf"),
        ".svg": ("SVG", ".svg"),
        ".ico": ("ICO", ".ico"),
        ".heic": ("HEIC", ".heic"),
        ".heif": ("HEIF", ".heif"),
        ".avif": ("AVIF", ".avif"),
    }
    return fmt_map.get(ext, ("BIN", ext or ".bin"))


def analyze_image_bytes(raw: bytes, ext_hint: str = "") -> dict[str, Any]:
    """Inspect original image bytes without modifying them."""
    fmt, canonical_ext = sniff_image_format(raw, ext_hint)
    width = 0
    height = 0
    color_mode = "Unknown"
    has_transparency = False
    dpi: tuple[int, int] | None = None
    has_icc_profile = False
    pil_format = None

    try:
        with Image.open(io.BytesIO(raw)) as img:
            width, height = img.size
            pil_format = (img.format or "").upper()
            color_mode = img.mode or "Unknown"
            has_transparency = (
                img.mode in ("RGBA", "LA", "PA")
                or (img.mode == "P" and "transparency" in img.info)
            )
            has_icc_profile = bool(img.info.get("icc_profile"))
            raw_dpi = img.info.get("dpi")
            if isinstance(raw_dpi, (tuple, list)) and len(raw_dpi) >= 2:
                try:
                    dpi = (int(round(float(raw_dpi[0]))), int(round(float(raw_dpi[1]))))
                except Exception:
                    dpi = None
            if pil_format:
                fmt = "JPG" if pil_format == "JPEG" else pil_format
                if not ext_hint:
                    canonical_ext = ".jpg" if fmt == "JPG" else f".{fmt.lower()}"
    except Exception:
        pass

    # Fallback EMF dimension extraction (bounds rect in twips/0.01mm if Pillow cannot decode)
    if (width == 0 or height == 0) and fmt == "EMF" and len(raw) >= 40:
        try:
            left, top, right, bottom = struct.unpack_from("<iiii", raw, 8)
            w_cand = abs(right - left)
            h_cand = abs(bottom - top)
            if 0 < w_cand < 50000 and 0 < h_cand < 50000:
                width, height = w_cand, h_cand
        except Exception:
            pass

    tier = classify_quality(width, height)
    return {
        "format": fmt,
        "ext": canonical_ext if ext_hint == "" else (ext_hint if ext_hint.startswith(".") else "." + ext_hint),
        "width": int(width),
        "height": int(height),
        "megapixels": round((width * height) / 1_000_000, 2) if width > 0 and height > 0 else 0.0,
        "resolution_label": f"{width} × {height}" if width > 0 and height > 0 else "Vector / Unknown",
        "dpi": f"{dpi[0]}×{dpi[1]}" if dpi else None,
        "file_size": len(raw),
        "file_size_human": format_bytes_human(len(raw)),
        "aspect_ratio": compute_aspect_ratio(width, height),
        "color_mode": color_mode,
        "has_transparency": has_transparency,
        "has_icc_profile": has_icc_profile,
        "quality": tier,
        "quality_label": quality_label(tier),
    }


def generate_thumbnail_file(raw: bytes, thumb_path: Path, max_size: tuple[int, int] = (340, 340)) -> bool:
    """Create a cached lightweight thumbnail on disk without modifying the original binary."""
    try:
        with Image.open(io.BytesIO(raw)) as src:
            img = ImageOps.exif_transpose(src)
            has_alpha = (
                img.mode in ("RGBA", "LA", "PA")
                or (img.mode == "P" and "transparency" in img.info)
            )
            if has_alpha:
                img = img.convert("RGBA")
                img.thumbnail(max_size, Image.Resampling.LANCZOS)
                thumb_path.parent.mkdir(parents=True, exist_ok=True)
                img.save(thumb_path, format="WEBP", quality=82, lossless=False)
            else:
                if img.mode != "RGB":
                    img = img.convert("RGB")
                img.thumbnail(max_size, Image.Resampling.LANCZOS)
                thumb_path.parent.mkdir(parents=True, exist_ok=True)
                img.save(thumb_path, format="WEBP", quality=82)
        return True
    except Exception:
        return False


def _xml_local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def _resolve_ooxml_target(base_part: str, target: str) -> str:
    """Resolve an OOXML relationship Target relative to base_part."""
    clean = (target or "").replace("\\", "/")
    if clean.startswith("/"):
        return clean.lstrip("/")
    base_dir = posixpath.dirname(base_part)
    joined = posixpath.normpath(posixpath.join(base_dir, clean))
    return joined.lstrip("./")


def _parse_rels(zip_file: zipfile.ZipFile, part_path: str) -> list[dict[str, str]]:
    """Parse OOXML .rels file corresponding to part_path."""
    part_dir = posixpath.dirname(part_path)
    part_name = posixpath.basename(part_path)
    rels_path = posixpath.join(part_dir, "_rels", f"{part_name}.rels") if part_dir else f"_rels/{part_name}.rels"
    if rels_path not in zip_file.namelist():
        return []
    try:
        root = ET.fromstring(zip_file.read(rels_path))
    except Exception:
        return []
    rels = []
    for elem in root:
        if _xml_local_name(elem.tag) != "Relationship":
            continue
        rid = elem.attrib.get("Id", "")
        rtype = elem.attrib.get("Type", "")
        target = elem.attrib.get("Target", "")
        target_mode = elem.attrib.get("TargetMode", "")
        if target_mode.lower() == "external":
            continue
        rels.append({
            "id": rid,
            "type": rtype,
            "target": target,
            "resolved": _resolve_ooxml_target(part_path, target),
        })
    return rels


def _extract_product_code_hint(texts: list[str]) -> str:
    """Heuristically extract a SKU / product code from nearby cells or slide text."""
    for t in texts:
        s = (t or "").strip()
        if not s:
            continue
        m = re.search(r"\b(?:SKU|ITEM\s*CODE|PRODUCT\s*CODE|CODE|MODEL)\s*(?:[:#-]|\s)\s*([A-Za-z0-9._-]{3,20})\b", s, re.I)
        if m:
            return sanitize_filename_part(m.group(1), "")
    for t in texts:
        s = (t or "").strip()
        if re.fullmatch(r"[A-Za-z]{2,5}[-_]?\d{3,10}[A-Za-z]?", s):
            return sanitize_filename_part(s, "")
        if re.fullmatch(r"[A-Za-z0-9]{2,4}[-_]?[0-9]{3,8}[A-Za-z]?", s):
            return sanitize_filename_part(s, "")
        if re.fullmatch(r"\d{4,10}[A-Za-z]?", s):
            return sanitize_filename_part(s, "")
    return ""


def _col_letters_to_idx(col_ref: str) -> int:
    idx = 0
    for ch in col_ref:
        if "A" <= ch.upper() <= "Z":
            idx = idx * 26 + (ord(ch.upper()) - 64)
    return idx


def _parse_cell_ref(ref: str) -> tuple[int, int]:
    m = re.match(r"^([A-Za-z]+)(\d+)$", ref or "")
    if not m:
        return 0, 0
    return int(m.group(2)), _col_letters_to_idx(m.group(1))


def _read_excel_shared_strings(zf: zipfile.ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in zf.namelist():
        return []
    strings: list[str] = []
    try:
        with zf.open("xl/sharedStrings.xml") as f:
            for event, elem in ET.iterparse(f, events=("end",)):
                if _xml_local_name(elem.tag) == "si":
                    parts = [node.text or "" for node in elem.iter() if _xml_local_name(node.tag) == "t"]
                    strings.append("".join(parts))
                    elem.clear()
    except Exception:
        pass
    return strings


def _read_excel_sheet_row_texts(zf: zipfile.ZipFile, sheet_path: str, shared_strings: list[str], max_cells: int = 50000) -> dict[int, list[tuple[int, str]]]:
    """Read lightweight row text index for product-code matching without rendering workbook."""
    rows: dict[int, list[tuple[int, str]]] = {}
    if sheet_path not in zf.namelist():
        return rows
    count = 0
    try:
        with zf.open(sheet_path) as f:
            for event, elem in ET.iterparse(f, events=("end",)):
                if _xml_local_name(elem.tag) == "c":
                    ref = elem.attrib.get("r", "")
                    ctype = elem.attrib.get("t", "")
                    row_idx, col_idx = _parse_cell_ref(ref)
                    val_text = ""
                    if ctype == "inlineStr":
                        val_text = "".join(n.text or "" for n in elem.iter() if _xml_local_name(n.tag) == "t").strip()
                    else:
                        v_node = next((n for n in elem if _xml_local_name(n.tag) == "v"), None)
                        if v_node is not None and v_node.text is not None:
                            raw_v = v_node.text.strip()
                            if ctype == "s":
                                try:
                                    val_text = shared_strings[int(raw_v)].strip()
                                except Exception:
                                    val_text = raw_v
                            else:
                                val_text = raw_v
                    if val_text and row_idx > 0 and len(val_text) <= 80:
                        rows.setdefault(row_idx, []).append((col_idx, val_text))
                        count += 1
                    elem.clear()
                    if count >= max_cells:
                        break
    except Exception:
        pass
    return rows


# ---------------------------------------------------------------------------
# Pure-Python OLE2 Compound File Binary (CFB) & OfficeArt BLIP Reader (.xls/.ppt)
# ---------------------------------------------------------------------------

def _read_ole2_streams(file_path: Path) -> dict[str, bytes]:
    """
    Read top-level streams from an OLE2 Compound Binary File (.xls / .ppt).
    Uses olefile if installed, otherwise uses built-in pure-Python CFB reader.
    """
    if olefile is not None:
        streams: dict[str, bytes] = {}
        try:
            with olefile.OleFileIO(str(file_path)) as ole:
                for entry in ole.listdir(streams=True, storages=False):
                    name = "/".join(entry)
                    try:
                        streams[name] = ole.openstream(entry).read()
                    except Exception:
                        pass
            if streams:
                return streams
        except Exception:
            pass

    data = file_path.read_bytes()
    if len(data) < 512 or data[:8] != b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        return {}

    FREESECT = 0xFFFFFFFF
    ENDOFCHAIN = 0xFFFFFFFE
    FATSECT = 0xFFFFFFFD
    DIFSECT = 0xFFFFFFFC

    sector_shift = struct.unpack_from("<H", data, 0x1E)[0]
    mini_sector_shift = struct.unpack_from("<H", data, 0x20)[0]
    sector_size = 1 << sector_shift
    mini_sector_size = 1 << mini_sector_shift
    first_dir_sect = struct.unpack_from("<I", data, 0x30)[0]
    mini_cutoff = struct.unpack_from("<I", data, 0x38)[0]
    first_minifat_sect = struct.unpack_from("<I", data, 0x3C)[0]
    num_minifat_sects = struct.unpack_from("<I", data, 0x40)[0]
    first_difat_sect = struct.unpack_from("<I", data, 0x44)[0]
    num_difat_sects = struct.unpack_from("<I", data, 0x48)[0]

    def read_sector(sec_id: int) -> bytes:
        offset = (sec_id + 1) * sector_size
        return data[offset:offset + sector_size]

    # Build DIFAT -> FAT sector IDs
    fat_sects = list(struct.unpack_from("<109I", data, 0x4C))
    difat_sec = first_difat_sect
    for _ in range(num_difat_sects):
        if difat_sec in (FREESECT, ENDOFCHAIN) or difat_sec >= (len(data) // sector_size):
            break
        sec_bytes = read_sector(difat_sec)
        count = (sector_size // 4) - 1
        fat_sects.extend(struct.unpack_from(f"<{count}I", sec_bytes, 0))
        difat_sec = struct.unpack_from("<I", sec_bytes, count * 4)[0]

    fat: list[int] = []
    for fsec in fat_sects:
        if fsec in (FREESECT, ENDOFCHAIN, FATSECT, DIFSECT):
            continue
        sec_bytes = read_sector(fsec)
        if len(sec_bytes) < sector_size:
            continue
        fat.extend(struct.unpack(f"<{sector_size // 4}I", sec_bytes))

    def read_chain(start_sec: int, max_len: int | None = None) -> bytes:
        out = bytearray()
        sec = start_sec
        visited = set()
        while sec not in (FREESECT, ENDOFCHAIN, FATSECT, DIFSECT) and sec < len(fat):
            if sec in visited:
                break
            visited.add(sec)
            out.extend(read_sector(sec))
            if max_len is not None and len(out) >= max_len:
                return bytes(out[:max_len])
            sec = fat[sec]
        return bytes(out[:max_len] if max_len is not None else out)

    dir_bytes = read_chain(first_dir_sect)
    entries = []
    for off in range(0, len(dir_bytes), 128):
        entry = dir_bytes[off:off + 128]
        if len(entry) < 128:
            break
        name_len = struct.unpack_from("<H", entry, 64)[0]
        obj_type = entry[66]
        if obj_type == 0 or name_len < 2 or name_len > 64:
            continue
        name = entry[:name_len - 2].decode("utf-16-le", errors="ignore")
        start_sec = struct.unpack_from("<I", entry, 116)[0]
        stream_size = struct.unpack_from("<I", entry, 120)[0]
        entries.append((name, obj_type, start_sec, stream_size))

    if not entries:
        return {}

    # Root entry holds mini-stream
    root_entry = next((e for e in entries if e[1] == 5), entries[0])
    mini_stream = read_chain(root_entry[2], root_entry[3]) if root_entry[3] > 0 else b""

    minifat: list[int] = []
    if first_minifat_sect not in (FREESECT, ENDOFCHAIN) and num_minifat_sects > 0:
        minifat_bytes = read_chain(first_minifat_sect)
        minifat = list(struct.unpack(f"<{len(minifat_bytes) // 4}I", minifat_bytes))

    def read_mini_chain(start_sec: int, stream_size: int) -> bytes:
        out = bytearray()
        sec = start_sec
        visited = set()
        while sec not in (FREESECT, ENDOFCHAIN) and sec < len(minifat):
            if sec in visited:
                break
            visited.add(sec)
            pos = sec * mini_sector_size
            out.extend(mini_stream[pos:pos + mini_sector_size])
            if len(out) >= stream_size:
                return bytes(out[:stream_size])
            sec = minifat[sec]
        return bytes(out[:stream_size])

    streams_out: dict[str, bytes] = {}
    for name, obj_type, start_sec, stream_size in entries:
        if obj_type != 2 or stream_size == 0:
            continue
        if stream_size < mini_cutoff and mini_stream and minifat:
            streams_out[name] = read_mini_chain(start_sec, stream_size)
        else:
            streams_out[name] = read_chain(start_sec, stream_size)
    return streams_out


def _extract_officeart_blips(stream_bytes: bytes) -> list[tuple[bytes, str]]:
    """
    Scan MS-ODRAW OfficeArt BLIP records (from .ppt Pictures stream or .xls MSODRAWINGGROUP)
    and return exact raw image binaries with suggested extensions.
    """
    results: list[tuple[bytes, str]] = []
    n = len(stream_bytes)

    # First pass: walk sequential OfficeArt record headers (exact match for .ppt Pictures stream)
    def parse_blip_payload(rec_type: int, rec_inst: int, payload: bytes) -> tuple[bytes, str] | None:
        if rec_type in (0xF01D, 0xF02A):  # JPEG
            uid_len = 32 if rec_inst in (0x46B, 0x6E3) else 16
            header_len = uid_len + 1
            if len(payload) > header_len:
                raw = payload[header_len:]
                if raw[:2] == b"\xff\xd8":
                    return raw, ".jpg"
            idx = payload.find(b"\xff\xd8\xff")
            if idx != -1:
                return payload[idx:], ".jpg"
        elif rec_type == 0xF01E:  # PNG
            uid_len = 32 if rec_inst == 0x6E1 else 16
            header_len = uid_len + 1
            if len(payload) > header_len:
                raw = payload[header_len:]
                if raw[:8] == b"\x89PNG\r\n\x1a\n":
                    return raw, ".png"
            idx = payload.find(b"\x89PNG\r\n\x1a\n")
            if idx != -1:
                return payload[idx:], ".png"
        elif rec_type == 0xF01F:  # DIB -> wrap in 14-byte BMP header
            uid_len = 32 if rec_inst == 0x7A9 else 16
            header_len = uid_len + 1
            dib = payload[header_len:] if len(payload) > header_len else b""
            if len(dib) >= 40:
                hdr_size = struct.unpack_from("<I", dib, 0)[0]
                bpp = struct.unpack_from("<H", dib, 14)[0]
                clr_used = struct.unpack_from("<I", dib, 32)[0] if hdr_size >= 36 else 0
                palette_bytes = clr_used * 4 if clr_used else ((1 << bpp) * 4 if bpp <= 8 else 0)
                pixel_offset = 14 + hdr_size + palette_bytes
                bmp_header = struct.pack("<2sIHHI", b"BM", 14 + len(dib), 0, 0, pixel_offset)
                return bmp_header + dib, ".bmp"
        elif rec_type == 0xF029:  # TIFF
            uid_len = 32 if rec_inst == 0x6E5 else 16
            header_len = uid_len + 1
            if len(payload) > header_len:
                return payload[header_len:], ".tiff"
        elif rec_type in (0xF01A, 0xF01B):  # EMF / WMF
            uid_len = 32 if rec_inst in (0x3D5, 0x217) else 16
            meta_off = uid_len + 34  # 16/32 uid + 4 cb + 16 rcBounds + 8 ptSize + 4 cbSave + 1 comp + 1 filter
            if len(payload) > meta_off:
                comp = payload[uid_len + 32]
                raw = payload[meta_off:]
                if comp == 0:
                    try:
                        raw = zlib.decompress(raw)
                    except Exception:
                        pass
                ext = ".emf" if rec_type == 0xF01A else ".wmf"
                if len(raw) > 16:
                    return raw, ext
        return None

    # Sequential record walk from offset 0 (works for Pictures stream)
    pos = 0
    seq_found = False
    while pos + 8 <= n:
        ver_inst, rec_type, rec_len = struct.unpack_from("<HHI", stream_bytes, pos)
        rec_ver = ver_inst & 0x000F
        rec_inst = (ver_inst >> 4) & 0x0FFF
        if rec_len == 0 or pos + 8 + rec_len > n or rec_type < 0xF000:
            break
        if rec_ver == 0x0F:  # container
            pos += 8
            continue
        payload = stream_bytes[pos + 8:pos + 8 + rec_len]
        if 0xF01A <= rec_type <= 0xF02A:
            item = parse_blip_payload(rec_type, rec_inst, payload)
            if item:
                results.append(item)
                seq_found = True
        pos += 8 + rec_len

    if seq_found:
        return results

    # Fallback scan inside Workbook BIFF8 stream (reassembling MSODRAWINGGROUP + CONTINUE payloads)
    biff_pos = 0
    drawing_chunks = bytearray()
    in_drawing_group = False
    while biff_pos + 4 <= n:
        rec_id, rec_len = struct.unpack_from("<HH", stream_bytes, biff_pos)
        if biff_pos + 4 + rec_len > n:
            break
        rec_data = stream_bytes[biff_pos + 4:biff_pos + 4 + rec_len]
        if rec_id == 0x00EB:  # MSODRAWINGGROUP
            drawing_chunks.extend(rec_data)
            in_drawing_group = True
        elif rec_id == 0x003C and in_drawing_group:  # CONTINUE
            drawing_chunks.extend(rec_data)
        else:
            in_drawing_group = False
        biff_pos += 4 + rec_len

    if drawing_chunks:
        buf = bytes(drawing_chunks)
        p = 0
        while p + 8 <= len(buf):
            ver_inst, rec_type, rec_len = struct.unpack_from("<HHI", buf, p)
            rec_ver = ver_inst & 0x000F
            rec_inst = (ver_inst >> 4) & 0x0FFF
            if p + 8 + rec_len > len(buf):
                break
            if rec_ver == 0x0F:
                p += 8
                continue
            if 0xF01A <= rec_type <= 0xF02A:
                item = parse_blip_payload(rec_type, rec_inst, buf[p + 8:p + 8 + rec_len])
                if item:
                    results.append(item)
            p += 8 + rec_len

    return results


@dataclass
class DetectedImage:
    id: str
    source_file: str
    source_path: str
    source_type: str  # "Excel" | "PowerPoint"
    original_filename: str
    internal_path: str
    sheet_or_slide_name: str
    sheet_or_slide_number: int
    sheet_or_slide_token: str  # e.g. "Sheet1", "Slide05", "Layout01"
    location_kind: str  # "worksheet" | "vml" | "cell_image" | "slide" | "layout" | "master" | "package_media" | "legacy_ole2"
    anchor_info: str
    product_code: str
    format: str
    ext: str
    width: int
    height: int
    megapixels: float
    resolution_label: str
    dpi: str | None
    file_size: int
    file_size_human: str
    aspect_ratio: str
    color_mode: str
    has_transparency: bool
    has_icc_profile: bool
    quality: str  # "High" | "Medium" | "Low"
    quality_label: str
    sha256: str
    is_duplicate: bool = False
    duplicate_of: str | None = None
    duplicate_status: str = "Unique"
    cropped_or_masked: bool = False
    grouped: bool = False
    has_thumbnail: bool = False
    media_disk_path: str = ""
    thumb_disk_path: str = ""

    def to_public_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("media_disk_path", None)
        d.pop("thumb_disk_path", None)
        return d


@dataclass
class ExtractionJobState:
    job_id: str
    session_id: str
    kind: str  # "inspect" | "extract"
    status: str = "queued"  # "queued" | "running" | "completed" | "cancelled" | "error"
    total_files: int = 0
    files_processed: int = 0
    total_detected: int = 0
    total_extracted: int = 0
    duplicates_skipped: int = 0
    skipped_count: int = 0
    errors_count: int = 0
    current_file: str = ""
    percent: int = 0
    message: str = ""
    errors: list[dict[str, str]] = field(default_factory=list)
    report_rows: list[dict[str, Any]] = field(default_factory=list)
    output_folder: str = ""
    zip_path: str = ""
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    finished_at: str | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event, repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "session_id": self.session_id,
            "kind": self.kind,
            "status": self.status,
            "total_files": self.total_files,
            "files_processed": self.files_processed,
            "total_detected": self.total_detected,
            "total_extracted": self.total_extracted,
            "duplicates_skipped": self.duplicates_skipped,
            "skipped_count": self.skipped_count,
            "errors_count": self.errors_count,
            "current_file": self.current_file,
            "percent": self.percent,
            "message": self.message,
            "errors": self.errors,
            "report_rows": self.report_rows,
            "output_folder": self.output_folder,
            "has_zip": bool(self.zip_path and os.path.isfile(self.zip_path)),
            "created_at": self.created_at,
            "finished_at": self.finished_at,
        }


class ExtractionSession:
    """Isolated temporary workspace for one inspection/extraction session."""

    def __init__(self, session_id: str | None = None):
        self.session_id = session_id or uuid.uuid4().hex
        self.root_dir = Path(tempfile.mkdtemp(prefix=f"loveneet_imgext_{self.session_id[:8]}_"))
        self.inputs_dir = self.root_dir / "inputs"
        self.media_dir = self.root_dir / "media"
        self.thumbs_dir = self.root_dir / "thumbs"
        self.exports_dir = self.root_dir / "exports"
        for d in (self.inputs_dir, self.media_dir, self.thumbs_dir, self.exports_dir):
            d.mkdir(parents=True, exist_ok=True)
        self.images: list[DetectedImage] = []
        self.images_by_id: dict[str, DetectedImage] = {}
        self.seen_hashes: dict[str, str] = {}  # sha256 -> first image id
        self.last_report_rows: list[dict[str, Any]] = []
        self.last_zip_path: str = ""
        self.created_at = datetime.now(timezone.utc).isoformat()
        self.lock = threading.Lock()

    def register_media(
        self,
        raw: bytes,
        *,
        source_file: str,
        source_path: str,
        source_type: str,
        original_filename: str,
        internal_path: str,
        sheet_or_slide_name: str,
        sheet_or_slide_number: int,
        sheet_or_slide_token: str,
        location_kind: str,
        anchor_info: str = "",
        product_code: str = "",
        cropped_or_masked: bool = False,
        grouped: bool = False,
    ) -> DetectedImage:
        img_id = uuid.uuid4().hex[:12]
        ext_hint = Path(original_filename).suffix.lower() or Path(internal_path).suffix.lower()
        meta = analyze_image_bytes(raw, ext_hint=ext_hint)
        ext = meta["ext"] or ".bin"
        sha = hashlib.sha256(raw).hexdigest()

        media_disk = self.media_dir / f"{img_id}{ext}"
        media_disk.write_bytes(raw)

        thumb_disk = self.thumbs_dir / f"{img_id}.webp"
        has_thumb = generate_thumbnail_file(raw, thumb_disk)

        with self.lock:
            first_id = self.seen_hashes.get(sha)
            if first_id is None:
                self.seen_hashes[sha] = img_id
                is_dup = False
                dup_of = None
                dup_status = "Unique"
            else:
                is_dup = True
                dup_of = first_id
                dup_status = "Duplicate"

            item = DetectedImage(
                id=img_id,
                source_file=source_file,
                source_path=source_path,
                source_type=source_type,
                original_filename=original_filename,
                internal_path=internal_path,
                sheet_or_slide_name=sheet_or_slide_name,
                sheet_or_slide_number=sheet_or_slide_number,
                sheet_or_slide_token=sheet_or_slide_token,
                location_kind=location_kind,
                anchor_info=anchor_info,
                product_code=product_code,
                format=meta["format"],
                ext=ext,
                width=meta["width"],
                height=meta["height"],
                megapixels=meta["megapixels"],
                resolution_label=meta["resolution_label"],
                dpi=meta["dpi"],
                file_size=meta["file_size"],
                file_size_human=meta["file_size_human"],
                aspect_ratio=meta["aspect_ratio"],
                color_mode=meta["color_mode"],
                has_transparency=meta["has_transparency"],
                has_icc_profile=meta["has_icc_profile"],
                quality=meta["quality"],
                quality_label=meta["quality_label"],
                sha256=sha,
                is_duplicate=is_dup,
                duplicate_of=dup_of,
                duplicate_status=dup_status,
                cropped_or_masked=cropped_or_masked,
                grouped=grouped,
                has_thumbnail=has_thumb,
                media_disk_path=str(media_disk),
                thumb_disk_path=str(thumb_disk) if has_thumb else "",
            )
            self.images.append(item)
            self.images_by_id[img_id] = item
            return item

    def cleanup(self):
        shutil.rmtree(self.root_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Extraction Engine: Excel & PowerPoint Inspectors
# ---------------------------------------------------------------------------

def _extract_excel_ooxml(
    file_path: Path,
    source_name: str,
    session: ExtractionSession,
    cancel_event: threading.Event,
) -> list[dict[str, str]]:
    errors: list[dict[str, str]] = []
    with zipfile.ZipFile(file_path, "r") as zf:
        names_set = set(zf.namelist())
        shared_strings = _read_excel_shared_strings(zf)

        # Map sheets in workbook order
        sheets: list[tuple[int, str, str]] = []
        if "xl/workbook.xml" in names_set:
            wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
            wb_rels = {r["id"]: r["resolved"] for r in _parse_rels(zf, "xl/workbook.xml")}
            for idx, elem in enumerate(wb_root.iter(), start=0):
                if _xml_local_name(elem.tag) == "sheet":
                    sname = elem.attrib.get("name") or f"Sheet{len(sheets) + 1}"
                    rid = next(
                        (v for k, v in elem.attrib.items() if k.endswith("}id") or k == "id"),
                        "",
                    )
                    spath = wb_rels.get(rid, "")
                    if spath and spath in names_set:
                        sheets.append((len(sheets) + 1, sname, spath))

        if not sheets:
            # Fallback scan xl/worksheets/sheet*.xml
            ws_paths = sorted(n for n in names_set if re.match(r"^xl/worksheets/sheet\d+\.xml$", n))
            for idx, spath in enumerate(ws_paths, start=1):
                sheets.append((idx, f"Sheet{idx}", spath))

        consumed_media: set[str] = set()

        for sheet_idx, sheet_name, sheet_path in sheets:
            if cancel_event.is_set():
                return errors

            row_texts = _read_excel_sheet_row_texts(zf, sheet_path, shared_strings)
            sheet_rels = _parse_rels(zf, sheet_path)
            sheet_token = f"Sheet{sheet_idx}"

            # 1. Drawing XML anchors
            for rel in sheet_rels:
                if cancel_event.is_set():
                    return errors
                rtype = rel["type"].lower()
                target_path = rel["resolved"]

                if rtype.endswith("/drawing") and target_path in names_set:
                    draw_rels = {r["id"]: r["resolved"] for r in _parse_rels(zf, target_path)}
                    try:
                        draw_root = ET.fromstring(zf.read(target_path))
                    except Exception as exc:
                        errors.append({"file": source_name, "error": f"{sheet_name} drawing parse failed: {exc}"})
                        continue

                    anchor_tags = {"twoCellAnchor", "oneCellAnchor", "absoluteAnchor"}

                    def walk_anchor_pics(node: ET.Element, in_group: bool, anchor_desc: str, row_num: int):
                        lname = _xml_local_name(node.tag)
                        now_grouped = in_group or (lname == "grpSp")
                        if lname == "blip":
                            embed_rid = next(
                                (v for k, v in node.attrib.items() if k.endswith("}embed") or k == "embed"),
                                "",
                            )
                            media_path = draw_rels.get(embed_rid, "")
                            if media_path and media_path in names_set:
                                consumed_media.add(media_path)
                                raw = zf.read(media_path)
                                candidate_texts = [t for _, t in sorted(row_texts.get(row_num, []))]
                                if not candidate_texts and row_num > 1:
                                    candidate_texts = [t for _, t in sorted(row_texts.get(row_num - 1, []))]
                                prod_code = _extract_product_code_hint(candidate_texts)
                                session.register_media(
                                    raw,
                                    source_file=source_name,
                                    source_path=str(file_path),
                                    source_type="Excel",
                                    original_filename=posixpath.basename(media_path),
                                    internal_path=media_path,
                                    sheet_or_slide_name=sheet_name,
                                    sheet_or_slide_number=sheet_idx,
                                    sheet_or_slide_token=sheet_token,
                                    location_kind="worksheet",
                                    anchor_info=anchor_desc,
                                    product_code=prod_code,
                                    grouped=now_grouped,
                                )
                        for child in node:
                            walk_anchor_pics(child, now_grouped, anchor_desc, row_num)

                    for child in draw_root:
                        if _xml_local_name(child.tag) in anchor_tags:
                            from_row = 0
                            from_col = 0
                            to_row = 0
                            to_col = 0
                            for sub in child:
                                sl = _xml_local_name(sub.tag)
                                if sl == "from":
                                    r_el = next((x for x in sub if _xml_local_name(x.tag) == "row"), None)
                                    c_el = next((x for x in sub if _xml_local_name(x.tag) == "col"), None)
                                    from_row = int(r_el.text) + 1 if r_el is not None and r_el.text else 0
                                    from_col = int(c_el.text) + 1 if c_el is not None and c_el.text else 0
                                elif sl == "to":
                                    r_el = next((x for x in sub if _xml_local_name(x.tag) == "row"), None)
                                    c_el = next((x for x in sub if _xml_local_name(x.tag) == "col"), None)
                                    to_row = int(r_el.text) + 1 if r_el is not None and r_el.text else 0
                                    to_col = int(c_el.text) + 1 if c_el is not None and c_el.text else 0
                            if _xml_local_name(child.tag) == "twoCellAnchor" and from_row and to_row:
                                anchor_desc = f"R{from_row}C{from_col}→R{to_row}C{to_col}"
                            elif from_row:
                                anchor_desc = f"R{from_row}C{from_col}"
                            else:
                                anchor_desc = _xml_local_name(child.tag)
                            walk_anchor_pics(child, False, anchor_desc, from_row)

                # 2. VML drawing structures
                elif (rtype.endswith("/vmldrawing") or target_path.lower().endswith(".vml")) and target_path in names_set:
                    vml_rels = {r["id"]: r["resolved"] for r in _parse_rels(zf, target_path)}
                    try:
                        vml_bytes = zf.read(target_path)
                        vml_text = vml_bytes.decode("utf-8", errors="ignore")
                        rids = set(re.findall(r'(?:r:id|o:relid|r:embed)\s*=\s*["\']([^"\']+)["\']', vml_text))
                        for rid in rids:
                            media_path = vml_rels.get(rid, "")
                            if media_path and media_path in names_set:
                                consumed_media.add(media_path)
                                session.register_media(
                                    zf.read(media_path),
                                    source_file=source_name,
                                    source_path=str(file_path),
                                    source_type="Excel",
                                    original_filename=posixpath.basename(media_path),
                                    internal_path=media_path,
                                    sheet_or_slide_name=sheet_name,
                                    sheet_or_slide_number=sheet_idx,
                                    sheet_or_slide_token=sheet_token,
                                    location_kind="vml",
                                    anchor_info="VML Shape",
                                )
                    except Exception as exc:
                        errors.append({"file": source_name, "error": f"{sheet_name} VML parse failed: {exc}"})

        # 3. Modern Excel in-cell images (xl/cellimages.xml or xl/richData/richValueRel.xml)
        for special_xml, kind_label in (
            ("xl/cellimages.xml", "cell_image"),
            ("xl/richData/richValueRel.xml", "cell_image"),
        ):
            if special_xml in names_set and not cancel_event.is_set():
                s_rels = _parse_rels(zf, special_xml)
                for rel in s_rels:
                    mpath = rel["resolved"]
                    if mpath in names_set and mpath not in consumed_media:
                        ext = Path(mpath).suffix.lower()
                        if ext in IMAGE_MEDIA_EXTS:
                            consumed_media.add(mpath)
                            session.register_media(
                                zf.read(mpath),
                                source_file=source_name,
                                source_path=str(file_path),
                                source_type="Excel",
                                original_filename=posixpath.basename(mpath),
                                internal_path=mpath,
                                sheet_or_slide_name="In-Cell Images",
                                sheet_or_slide_number=1,
                                sheet_or_slide_token="CellImages",
                                location_kind=kind_label,
                                anchor_info="In-Cell Rich Image",
                            )

        # 4. Any unreferenced media files inside xl/media/*
        for mpath in sorted(n for n in names_set if n.startswith("xl/media/")):
            if cancel_event.is_set():
                return errors
            if mpath in consumed_media or mpath.endswith("/"):
                continue
            ext = Path(mpath).suffix.lower()
            if ext in IMAGE_MEDIA_EXTS or not ext:
                session.register_media(
                    zf.read(mpath),
                    source_file=source_name,
                    source_path=str(file_path),
                    source_type="Excel",
                    original_filename=posixpath.basename(mpath),
                    internal_path=mpath,
                    sheet_or_slide_name="Workbook Media",
                    sheet_or_slide_number=0,
                    sheet_or_slide_token="Media",
                    location_kind="package_media",
                    anchor_info="Package Media",
                )
    return errors


def _extract_ppt_ooxml(
    file_path: Path,
    source_name: str,
    session: ExtractionSession,
    cancel_event: threading.Event,
) -> list[dict[str, str]]:
    errors: list[dict[str, str]] = []
    with zipfile.ZipFile(file_path, "r") as zf:
        names_set = set(zf.namelist())

        # Determine exact slide order from ppt/presentation.xml
        slides: list[tuple[int, str]] = []
        if "ppt/presentation.xml" in names_set:
            pres_root = ET.fromstring(zf.read("ppt/presentation.xml"))
            pres_rels = {r["id"]: r["resolved"] for r in _parse_rels(zf, "ppt/presentation.xml")}
            for elem in pres_root.iter():
                if _xml_local_name(elem.tag) == "sldId":
                    rid = next(
                        (v for k, v in elem.attrib.items() if k.endswith("}id") or k == "id"),
                        "",
                    )
                    spath = pres_rels.get(rid, "")
                    if spath and spath in names_set:
                        slides.append((len(slides) + 1, spath))

        if not slides:
            slide_paths = sorted(
                (n for n in names_set if re.match(r"^ppt/slides/slide\d+\.xml$", n)),
                key=lambda x: int(re.search(r"(\d+)", x).group(1)),  # type: ignore
            )
            slides = [(idx, sp) for idx, sp in enumerate(slide_paths, start=1)]

        consumed_media: set[str] = set()
        layout_paths_seen: dict[str, int] = {}
        master_paths_seen: dict[str, int] = {}

        def parse_ppt_xml_blips(
            xml_path: str,
            loc_kind: str,
            loc_name: str,
            loc_num: int,
            loc_token: str,
            slide_texts: list[str],
        ):
            rels_list = _parse_rels(zf, xml_path)
            rels_map = {r["id"]: r["resolved"] for r in rels_list}
            for r in rels_list:
                rt = r["type"].lower()
                if rt.endswith("/slidelayout") and r["resolved"] in names_set:
                    layout_paths_seen.setdefault(r["resolved"], loc_num)
                elif rt.endswith("/slidemaster") and r["resolved"] in names_set:
                    master_paths_seen.setdefault(r["resolved"], loc_num)

            try:
                root = ET.fromstring(zf.read(xml_path))
            except Exception as exc:
                errors.append({"file": source_name, "error": f"{loc_name} XML parse error: {exc}"})
                return

            prod_code = _extract_product_code_hint(slide_texts)

            def walk(node: ET.Element, in_group: bool, has_crop: bool):
                lname = _xml_local_name(node.tag)
                now_grouped = in_group or (lname == "grpSp")
                now_cropped = has_crop

                if lname in ("pic", "blipFill"):
                    for sub in node.iter():
                        if _xml_local_name(sub.tag) == "srcRect" and sub.attrib:
                            now_cropped = True
                            break

                if lname == "blip":
                    embed_rid = next(
                        (v for k, v in node.attrib.items() if k.endswith("}embed") or k == "embed"),
                        "",
                    )
                    media_path = rels_map.get(embed_rid, "")
                    if media_path and media_path in names_set:
                        consumed_media.add(media_path)
                        raw = zf.read(media_path)
                        anchor_parts = [loc_name]
                        if now_grouped:
                            anchor_parts.append("Grouped Shape")
                        if now_cropped:
                            anchor_parts.append("Cropped/Masked (Original Preserved)")
                        session.register_media(
                            raw,
                            source_file=source_name,
                            source_path=str(file_path),
                            source_type="PowerPoint",
                            original_filename=posixpath.basename(media_path),
                            internal_path=media_path,
                            sheet_or_slide_name=loc_name,
                            sheet_or_slide_number=loc_num,
                            sheet_or_slide_token=loc_token,
                            location_kind=loc_kind,
                            anchor_info=" · ".join(anchor_parts),
                            product_code=prod_code,
                            cropped_or_masked=now_cropped,
                            grouped=now_grouped,
                        )
                    return

                for child in node:
                    walk(child, now_grouped, now_cropped)

            walk(root, False, False)

        # 1. Process slides
        for slide_num, slide_path in slides:
            if cancel_event.is_set():
                return errors
            slide_texts: list[str] = []
            try:
                s_root = ET.fromstring(zf.read(slide_path))
                for t_el in s_root.iter():
                    if _xml_local_name(t_el.tag) == "t" and t_el.text:
                        txt = t_el.text.strip()
                        if txt:
                            slide_texts.append(txt)
            except Exception:
                pass
            parse_ppt_xml_blips(
                slide_path,
                loc_kind="slide",
                loc_name=f"Slide {slide_num}",
                loc_num=slide_num,
                loc_token=f"Slide{slide_num:02d}",
                slide_texts=slide_texts,
            )

        # 2. Process referenced slide layouts (distinguished from slides)
        if not layout_paths_seen:
            for p in sorted(n for n in names_set if re.match(r"^ppt/slideLayouts/slideLayout\d+\.xml$", n)):
                layout_paths_seen[p] = 0
        for idx, (lpath, _) in enumerate(sorted(layout_paths_seen.items()), start=1):
            if cancel_event.is_set():
                return errors
            for r in _parse_rels(zf, lpath):
                if r["type"].lower().endswith("/slidemaster") and r["resolved"] in names_set:
                    master_paths_seen.setdefault(r["resolved"], 0)
            parse_ppt_xml_blips(
                lpath,
                loc_kind="layout",
                loc_name=f"Layout {idx}",
                loc_num=idx,
                loc_token=f"Layout{idx:02d}",
                slide_texts=[],
            )

        # 3. Process slide masters (distinguished from slides)
        if not master_paths_seen:
            for p in sorted(n for n in names_set if re.match(r"^ppt/slideMasters/slideMaster\d+\.xml$", n)):
                master_paths_seen[p] = 0
        for idx, (mpath, _) in enumerate(sorted(master_paths_seen.items()), start=1):
            if cancel_event.is_set():
                return errors
            parse_ppt_xml_blips(
                mpath,
                loc_kind="master",
                loc_name=f"Master {idx}",
                loc_num=idx,
                loc_token=f"Master{idx:02d}",
                slide_texts=[],
            )

        # 4. Any remaining unreferenced ppt/media/*
        for mpath in sorted(n for n in names_set if n.startswith("ppt/media/")):
            if cancel_event.is_set():
                return errors
            if mpath in consumed_media or mpath.endswith("/"):
                continue
            ext = Path(mpath).suffix.lower()
            if ext in IMAGE_MEDIA_EXTS or not ext:
                session.register_media(
                    zf.read(mpath),
                    source_file=source_name,
                    source_path=str(file_path),
                    source_type="PowerPoint",
                    original_filename=posixpath.basename(mpath),
                    internal_path=mpath,
                    sheet_or_slide_name="Presentation Media",
                    sheet_or_slide_number=0,
                    sheet_or_slide_token="Media",
                    location_kind="package_media",
                    anchor_info="Package Media",
                )
    return errors


def _extract_legacy_ole2_office(
    file_path: Path,
    source_name: str,
    source_type: str,
    session: ExtractionSession,
    cancel_event: threading.Event,
) -> list[dict[str, str]]:
    """
    Extract embedded original images from legacy binary .ppt and .xls files
    directly via OLE2 stream + MS-ODRAW BLIP parsing (no screenshots).
    """
    errors: list[dict[str, str]] = []
    streams = _read_ole2_streams(file_path)
    if not streams:
        errors.append({"file": source_name, "error": "Invalid or unreadable legacy Office OLE2 binary file."})
        return errors

    extracted_any = False
    target_stream_names = ["Pictures", "Workbook", "Book", "PowerPoint Document"]
    for sname, sbytes in streams.items():
        if cancel_event.is_set():
            return errors
        if not any(k.lower() == sname.lower() for k in target_stream_names):
            continue
        blips = _extract_officeart_blips(sbytes)
        for idx, (raw, ext) in enumerate(blips, start=1):
            if cancel_event.is_set():
                return errors
            extracted_any = True
            token = "Slide01" if source_type == "PowerPoint" else "Sheet1"
            loc_name = "Legacy Pictures Stream" if source_type == "PowerPoint" else "Legacy Workbook Stream"
            session.register_media(
                raw,
                source_file=source_name,
                source_path=str(file_path),
                source_type=source_type,
                original_filename=f"ole2_image_{idx:03d}{ext}",
                internal_path=f"{sname}/blip_{idx:03d}{ext}",
                sheet_or_slide_name=loc_name,
                sheet_or_slide_number=1,
                sheet_or_slide_token=token,
                location_kind="legacy_ole2",
                anchor_info=f"OLE2 {sname} stream",
            )

    if not extracted_any:
        errors.append({
            "file": source_name,
            "error": "No embedded OfficeArt image streams found in legacy binary file.",
        })
    return errors


def inspect_office_file(
    file_path: Path,
    source_name: str,
    session: ExtractionSession,
    cancel_event: threading.Event | None = None,
) -> list[dict[str, str]]:
    """Inspect a single Excel or PowerPoint document and extract media into session cache."""
    ev = cancel_event or threading.Event()
    ext = file_path.suffix.lower()

    if ext in {".xlsx", ".xlsm", ".xltx", ".xltm"}:
        try:
            return _extract_excel_ooxml(file_path, source_name, session, ev)
        except zipfile.BadZipFile:
            # Maybe an .xls renamed to .xlsx, try OLE2 fallback
            if file_path.read_bytes()[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
                return _extract_legacy_ole2_office(file_path, source_name, "Excel", session, ev)
            return [{"file": source_name, "error": "Corrupted or invalid Excel ZIP/OOXML file."}]
        except Exception as exc:
            return [{"file": source_name, "error": f"Failed to inspect Excel workbook: {exc}"}]

    if ext in {".pptx", ".pptm"}:
        try:
            return _extract_ppt_ooxml(file_path, source_name, session, ev)
        except zipfile.BadZipFile:
            if file_path.read_bytes()[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
                return _extract_legacy_ole2_office(file_path, source_name, "PowerPoint", session, ev)
            return [{"file": source_name, "error": "Corrupted or invalid PowerPoint ZIP/OOXML file."}]
        except Exception as exc:
            return [{"file": source_name, "error": f"Failed to inspect PowerPoint presentation: {exc}"}]

    if ext in {".xls", ".ppt"}:
        src_type = "Excel" if ext == ".xls" else "PowerPoint"
        # First check if it's actually an OOXML ZIP saved with legacy extension
        try:
            if zipfile.is_zipfile(file_path):
                if ext == ".xls":
                    return _extract_excel_ooxml(file_path, source_name, session, ev)
                return _extract_ppt_ooxml(file_path, source_name, session, ev)
        except Exception:
            pass
        return _extract_legacy_ole2_office(file_path, source_name, src_type, session, ev)

    return [{"file": source_name, "error": f"Unsupported file format: {ext}"}]


# ---------------------------------------------------------------------------
# Smart Naming & Output Folder Structuring
# ---------------------------------------------------------------------------

def render_smart_filename(
    img: DetectedImage,
    template: str,
    local_seq: int,
    global_seq: int,
) -> str:
    """Build target filename (with original extension) from template tokens."""
    tpl = (template or DEFAULT_FILENAME_TEMPLATE).strip()
    source_stem = sanitize_filename_part(Path(img.source_file).stem, "Document")
    orig_stem = sanitize_filename_part(Path(img.original_filename).stem, "image")
    sheet_or_slide = sanitize_filename_part(img.sheet_or_slide_token or img.sheet_or_slide_name, "Item")
    sheet_name = sanitize_filename_part(img.sheet_or_slide_name, "Sheet")
    slide_tok = sanitize_filename_part(
        f"Slide{img.sheet_or_slide_number:02d}" if img.source_type == "PowerPoint" else img.sheet_or_slide_token,
        "Slide01",
    )
    prod_code = sanitize_filename_part(img.product_code, "") if img.product_code else "NO_SKU"
    seq_tok = f"IMG{local_seq:03d}"
    global_tok = f"IMG{global_seq:04d}"
    dims_tok = f"{img.width}x{img.height}" if img.width > 0 and img.height > 0 else "vector"

    replacements = {
        "{source}": source_stem,
        "{original_file}": source_stem,
        "{original}": orig_stem,
        "{original_name}": orig_stem,
        "{product_code}": prod_code,
        "{sku}": prod_code,
        "{sheet}": sheet_name,
        "{sheet_name}": sheet_name,
        "{slide}": slide_tok,
        "{slide_number}": f"{img.sheet_or_slide_number:02d}",
        "{sheet_or_slide}": sheet_or_slide,
        "{seq}": seq_tok,
        "{num}": f"{local_seq:03d}",
        "{global_seq}": global_tok,
        "{dimensions}": dims_tok,
        "{width}": str(img.width),
        "{height}": str(img.height),
        "{format}": img.format.lower(),
    }
    stem = tpl
    for k, v in replacements.items():
        stem = stem.replace(k, v)
    stem = sanitize_filename_part(stem, f"{source_stem}_{sheet_or_slide}_{seq_tok}")
    ext = img.ext if img.ext.startswith(".") else f".{img.ext}"
    return f"{stem}{ext}"


def build_relative_subfolder(
    img: DetectedImage,
    *,
    create_extracted_root: bool = True,
    organize_by_source_type: bool = True,
    organize_by_source_file: bool = True,
    organize_by_location: bool = True,
) -> Path:
    parts: list[str] = []
    if create_extracted_root:
        parts.append("Extracted Images")
    if organize_by_source_type:
        parts.append("Excel" if img.source_type == "Excel" else "PowerPoint")
    if organize_by_source_file:
        parts.append(sanitize_filename_part(Path(img.source_file).stem, "Document"))
    if organize_by_location:
        if img.source_type == "Excel":
            loc = img.sheet_or_slide_name or f"Sheet {img.sheet_or_slide_number}"
        else:
            if img.location_kind == "slide":
                loc = f"Slide {img.sheet_or_slide_number}"
            else:
                loc = img.sheet_or_slide_name or img.sheet_or_slide_token
        parts.append(sanitize_filename_part(loc, "Items"))
    return Path(*parts) if parts else Path(".")


def resolve_collision_path(dest_dir: Path, filename: str, overwrite: bool, used_in_batch: set[str]) -> tuple[Path, bool]:
    """
    Resolve filename collisions safely.
    Returns (target_path, was_renamed). Never overwrites existing disk files unless overwrite=True.
    """
    stem = Path(filename).stem
    ext = Path(filename).suffix
    candidate = dest_dir / filename
    key = str(candidate).casefold()

    if overwrite and key not in used_in_batch:
        used_in_batch.add(key)
        return candidate, False

    if key not in used_in_batch and not candidate.exists():
        used_in_batch.add(key)
        return candidate, False

    counter = 1
    while True:
        alt_name = f"{stem}_{counter}{ext}"
        alt_path = dest_dir / alt_name
        alt_key = str(alt_path).casefold()
        if alt_key not in used_in_batch and (overwrite or not alt_path.exists()):
            used_in_batch.add(alt_key)
            return alt_path, True
        counter += 1


# ---------------------------------------------------------------------------
# Extraction Execution & Report Generation
# ---------------------------------------------------------------------------

def execute_session_extraction(
    session: ExtractionSession,
    *,
    dest_folder: Path | None,
    settings: dict[str, Any],
    job: ExtractionJobState | None = None,
) -> dict[str, Any]:
    """
    Execute image extraction based on selection, resolution, duplicate, naming and folder settings.
    Writes byte-for-byte original media binaries to dest_folder (if provided) and/or builds a ZIP archive.
    """
    selection_mode = settings.get("selection_mode", "all")  # "all" | "selected" | "high_res"
    selected_ids = set(settings.get("selected_ids") or [])
    min_width = int(settings.get("min_width") or 0)
    min_height = int(settings.get("min_height") or 0)
    skip_duplicates = bool(settings.get("skip_duplicates", True))
    include_layout_master = bool(settings.get("include_layout_master", True))
    filename_template = str(settings.get("filename_template") or DEFAULT_FILENAME_TEMPLATE)
    create_extracted_root = bool(settings.get("create_extracted_root", True))
    organize_by_source_type = bool(settings.get("organize_by_source_type", True))
    organize_by_source_file = bool(settings.get("organize_by_source_file", True))
    organize_by_location = bool(settings.get("organize_by_location", True))
    overwrite_existing = bool(settings.get("overwrite_existing", False))
    build_zip = bool(settings.get("build_zip", dest_folder is None))

    write_root = dest_folder if dest_folder is not None else (session.exports_dir / f"batch_{uuid.uuid4().hex[:8]}")
    write_root.mkdir(parents=True, exist_ok=True)

    seq_counters: dict[tuple[str, str], int] = {}
    global_seq = 0
    used_paths: set[str] = set()
    report_rows: list[dict[str, Any]] = []
    exported_files: list[tuple[Path, str]] = []

    extracted_count = 0
    duplicates_skipped = 0
    skipped_count = 0
    error_count = 0
    total_items = len(session.images)

    for idx, img in enumerate(session.images, start=1):
        if job and job.cancel_event.is_set():
            break

        if job:
            job.current_file = f"{img.source_file} ({img.sheet_or_slide_name})"
            job.percent = min(99, int((idx / max(1, total_items)) * 100))

        skip_reason = ""
        if selection_mode == "selected" and img.id not in selected_ids:
            skip_reason = "Not selected by user"
        elif selection_mode == "high_res" and img.quality != "High":
            skip_reason = f"Filtered: quality is {img.quality_label} (High Resolution only)"
        elif not include_layout_master and img.location_kind in ("layout", "master"):
            skip_reason = f"Excluded {img.location_kind} background/logo image"
        elif skip_duplicates and img.is_duplicate:
            skip_reason = f"Exact duplicate skipped (matches {img.duplicate_of})"
            duplicates_skipped += 1
        elif min_width > 0 and img.width < min_width:
            skip_reason = f"Width {img.width}px below minimum {min_width}px"
        elif min_height > 0 and img.height < min_height:
            skip_reason = f"Height {img.height}px below minimum {min_height}px"

        if skip_reason:
            skipped_count += 1
            report_rows.append({
                "image_id": img.id,
                "image_name": img.original_filename,
                "source_file": img.source_file,
                "source_type": img.source_type,
                "sheet_or_slide": img.sheet_or_slide_name,
                "width": img.width,
                "height": img.height,
                "format": img.format,
                "file_size": img.file_size,
                "file_size_human": img.file_size_human,
                "quality": img.quality,
                "export_path": "",
                "relative_path": "",
                "status": "Skipped",
                "reason": skip_reason,
                "duplicate_status": img.duplicate_status,
                "color_mode": img.color_mode,
                "aspect_ratio": img.aspect_ratio,
                "sha256": img.sha256,
            })
            continue

        seq_key = (img.source_file, img.sheet_or_slide_token or img.sheet_or_slide_name)
        seq_counters[seq_key] = seq_counters.get(seq_key, 0) + 1
        local_seq = seq_counters[seq_key]
        global_seq += 1

        target_name = render_smart_filename(img, filename_template, local_seq, global_seq)
        rel_sub = build_relative_subfolder(
            img,
            create_extracted_root=create_extracted_root,
            organize_by_source_type=organize_by_source_type,
            organize_by_source_file=organize_by_source_file,
            organize_by_location=organize_by_location,
        )
        target_dir = write_root if str(rel_sub) == "." else (write_root / rel_sub)

        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            target_path, was_renamed = resolve_collision_path(target_dir, target_name, overwrite_existing, used_paths)
            src_media = Path(img.media_disk_path)
            if not src_media.is_file():
                raise FileNotFoundError(f"Cached media missing for {img.original_filename}")

            # Atomic copy preserving exact original bytes and metadata
            tmp_target = target_dir / f".tmp_{uuid.uuid4().hex[:8]}_{target_path.name}"
            shutil.copy2(src_media, tmp_target)
            os.replace(tmp_target, target_path)

            rel_out = target_path.relative_to(write_root).as_posix()
            exported_files.append((target_path, rel_out))
            extracted_count += 1

            note = "Filename collision auto-renamed" if was_renamed else "Original binary preserved"
            report_rows.append({
                "image_id": img.id,
                "image_name": target_path.name,
                "source_file": img.source_file,
                "source_type": img.source_type,
                "sheet_or_slide": img.sheet_or_slide_name,
                "width": img.width,
                "height": img.height,
                "format": img.format,
                "file_size": img.file_size,
                "file_size_human": img.file_size_human,
                "quality": img.quality,
                "export_path": str(target_path) if dest_folder is not None else rel_out,
                "relative_path": rel_out,
                "status": "Extracted",
                "reason": note,
                "duplicate_status": img.duplicate_status,
                "color_mode": img.color_mode,
                "aspect_ratio": img.aspect_ratio,
                "sha256": img.sha256,
            })
        except Exception as exc:
            error_count += 1
            report_rows.append({
                "image_id": img.id,
                "image_name": target_name,
                "source_file": img.source_file,
                "source_type": img.source_type,
                "sheet_or_slide": img.sheet_or_slide_name,
                "width": img.width,
                "height": img.height,
                "format": img.format,
                "file_size": img.file_size,
                "file_size_human": img.file_size_human,
                "quality": img.quality,
                "export_path": "",
                "relative_path": "",
                "status": "Error",
                "reason": str(exc),
                "duplicate_status": img.duplicate_status,
                "color_mode": img.color_mode,
                "aspect_ratio": img.aspect_ratio,
                "sha256": img.sha256,
            })

    # Write extraction report into destination folder too when saving directly to disk
    if dest_folder is not None and not (job and job.cancel_event.is_set()):
        try:
            xlsx_bytes = build_report_xlsx(report_rows)
            (write_root / "Image_Extraction_Report.xlsx").write_bytes(xlsx_bytes)
            csv_bytes = build_report_csv(report_rows)
            (write_root / "Image_Extraction_Report.csv").write_bytes(csv_bytes)
        except Exception:
            pass

    zip_path_str = ""
    if build_zip and not (job and job.cancel_event.is_set()):
        zip_path = session.exports_dir / f"extracted_images_{uuid.uuid4().hex[:8]}.zip"
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zout:
            for abs_p, rel_p in exported_files:
                if abs_p.is_file():
                    zout.write(abs_p, rel_p)
            zout.writestr("Image_Extraction_Report.xlsx", build_report_xlsx(report_rows))
            zout.writestr("Image_Extraction_Report.csv", build_report_csv(report_rows))
        zip_path_str = str(zip_path)
        session.last_zip_path = zip_path_str

    session.last_report_rows = report_rows

    if job:
        job.total_extracted = extracted_count
        job.duplicates_skipped = duplicates_skipped
        job.skipped_count = skipped_count
        job.errors_count = error_count
        job.report_rows = report_rows
        job.output_folder = str(dest_folder) if dest_folder else ""
        job.zip_path = zip_path_str
        job.percent = 100

    return {
        "extracted": extracted_count,
        "duplicates_skipped": duplicates_skipped,
        "skipped": skipped_count,
        "errors": error_count,
        "output_folder": str(dest_folder) if dest_folder else "",
        "zip_path": zip_path_str,
        "report_rows": report_rows,
        "exported_files": [{"relative_path": rel_p, "image_name": Path(rel_p).name} for _, rel_p in exported_files],
    }


def build_report_xlsx(report_rows: list[dict[str, Any]]) -> bytes:
    """Build formatted XLSX extraction report matching Section 10 specification."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    ws = wb.active
    ws.title = "Extraction Report"

    headers = [
        "Image Name",
        "Source File",
        "Source Type",
        "Sheet/Slide",
        "Width",
        "Height",
        "Format",
        "File Size",
        "Quality",
        "Export Path",
        "Status",
        "Notes / Reason",
    ]
    ws.append(headers)
    ws.freeze_panes = "A2"

    header_fill = PatternFill("solid", fgColor="1E293B")
    header_font = Font(bold=True, color="FFFFFF", size=10)
    for cell in ws[1]:
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(vertical="center", horizontal="center")
    ws.row_dimensions[1].height = 26

    for r in report_rows:
        ws.append([
            r.get("image_name", ""),
            r.get("source_file", ""),
            r.get("source_type", ""),
            r.get("sheet_or_slide", ""),
            int(r.get("width") or 0),
            int(r.get("height") or 0),
            r.get("format", ""),
            int(r.get("file_size") or 0),
            r.get("quality", ""),
            r.get("export_path", ""),
            r.get("status", ""),
            r.get("reason", ""),
        ])

    if report_rows:
        ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{len(report_rows) + 1}"

    widths = [34, 28, 13, 20, 10, 10, 10, 14, 12, 48, 12, 36]
    for ci, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(ci)].width = w

    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def build_report_csv(report_rows: list[dict[str, Any]]) -> bytes:
    """Build CSV extraction report matching Section 10 specification."""
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "Image Name",
        "Source File",
        "Source Type",
        "Sheet/Slide",
        "Width",
        "Height",
        "Format",
        "File Size",
        "Quality",
        "Export Path",
        "Status",
        "Notes / Reason",
    ])
    for r in report_rows:
        writer.writerow([
            r.get("image_name", ""),
            r.get("source_file", ""),
            r.get("source_type", ""),
            r.get("sheet_or_slide", ""),
            int(r.get("width") or 0),
            int(r.get("height") or 0),
            r.get("format", ""),
            int(r.get("file_size") or 0),
            r.get("quality", ""),
            r.get("export_path", ""),
            r.get("status", ""),
            r.get("reason", ""),
        ])
    return buf.getvalue().encode("utf-8-sig")
