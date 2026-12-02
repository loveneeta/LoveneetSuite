import http.cookiejar
import io
import json
import os
import socket
import struct
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from PIL import Image, ImageDraw
import uvicorn

# Configure isolated test auth DB & secret before importing auth/main
_TEST_TMP = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
if not os.environ.get("LOVENEET_AUTH_DB"):
    os.environ["LOVENEET_AUTH_DB"] = str(Path(_TEST_TMP.name) / "auth-imgext-test.db")
if not os.environ.get("LOVENEET_AUTH_SECRET"):
    os.environ["LOVENEET_AUTH_SECRET"] = "image-extractor-test-secret-key-at-least-32-chars"

import auth
import main
from image_extractor_engine import (
    ExtractionJobState,
    ExtractionSession,
    build_report_csv,
    build_report_xlsx,
    execute_session_extraction,
    inspect_office_file,
    render_smart_filename,
)


def _make_png_bytes(width: int, height: int, rgba=(220, 40, 80, 180)) -> bytes:
    im = Image.new("RGBA", (width, height), rgba)
    draw = ImageDraw.Draw(im)
    draw.rectangle([2, 2, max(3, width - 3), max(3, height - 3)], outline=(255, 255, 255, 255), width=2)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _make_jpeg_bytes(width: int, height: int, rgb=(30, 120, 210)) -> bytes:
    im = Image.new("RGB", (width, height), rgb)
    draw = ImageDraw.Draw(im)
    draw.ellipse([4, 4, max(6, width - 5), max(6, height - 5)], fill=(240, 180, 30))
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=95)
    return buf.getvalue()


def _build_sample_xlsx(
    path: Path,
    img1_jpg: bytes,
    img2_png_alpha: bytes,
    img3_small: bytes,
    dup_jpg: bytes,
):
    """Build a multi-sheet OOXML Excel workbook with twoCellAnchor, multiple images in same row, VML & product code."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(
            "[Content_Types].xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="vml" ContentType="application/vnd.openxmlformats-officedocument.vmlDrawing"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>""",
        )
        z.writestr(
            "_rels/.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>""",
        )
        z.writestr(
            "xl/workbook.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Catalogue_Main" sheetId="1" r:id="rId1"/>
    <sheet name="Extra_Items" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>""",
        )
        z.writestr(
            "xl/_rels/workbook.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>""",
        )
        z.writestr(
            "xl/worksheets/sheet1.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>SKU61286</t></is></c>
      <c r="B2" t="inlineStr"><is><t>AROSA COFFEE TABLE</t></is></c>
    </row>
  </sheetData>
  <drawing r:id="rId1"/>
  <legacyDrawing r:id="rId2"/>
</worksheet>""",
        )
        z.writestr(
            "xl/worksheets/_rels/sheet1.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/vmlDrawing" Target="../drawings/vmlDrawing1.vml"/>
</Relationships>""",
        )
        # Sheet 1 drawing: 2 images on row 2 (multi-cell anchor + oneCellAnchor)
        z.writestr(
            "xl/drawings/drawing1.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:from>
    <xdr:to><xdr:col>4</xdr:col><xdr:row>3</xdr:row></xdr:to>
    <xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic>
  </xdr:twoCellAnchor>
  <xdr:oneCellAnchor>
    <xdr:from><xdr:col>5</xdr:col><xdr:row>1</xdr:row></xdr:from>
    <xdr:pic><xdr:blipFill><a:blip r:embed="rId2"/></xdr:blipFill></xdr:pic>
  </xdr:oneCellAnchor>
</xdr:wsDr>""",
        )
        z.writestr(
            "xl/drawings/_rels/drawing1.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.jpg"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image2.png"/>
</Relationships>""",
        )
        # Sheet 1 VML drawing with image3
        z.writestr(
            "xl/drawings/vmlDrawing1.vml",
            """<xml xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <v:shape id="s1"><v:imagedata o:relid="rId1"/></v:shape>
</xml>""",
        )
        z.writestr(
            "xl/drawings/_rels/vmlDrawing1.vml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image3.png"/>
</Relationships>""",
        )
        # Sheet 2 with duplicate jpg
        z.writestr(
            "xl/worksheets/sheet2.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>68636A</t></is></c></row></sheetData>
  <drawing r:id="rId1"/>
</worksheet>""",
        )
        z.writestr(
            "xl/worksheets/_rels/sheet2.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing2.xml"/>
</Relationships>""",
        )
        z.writestr(
            "xl/drawings/drawing2.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <xdr:twoCellAnchor>
    <xdr:from><xdr:col>1</xdr:col><xdr:row>0</xdr:row></xdr:from>
    <xdr:to><xdr:col>2</xdr:col><xdr:row>2</xdr:row></xdr:to>
    <xdr:pic><xdr:blipFill><a:blip r:embed="rId1"/></xdr:blipFill></xdr:pic>
  </xdr:twoCellAnchor>
</xdr:wsDr>""",
        )
        z.writestr(
            "xl/drawings/_rels/drawing2.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image4.jpg"/>
</Relationships>""",
        )
        z.writestr("xl/media/image1.jpg", img1_jpg)
        z.writestr("xl/media/image2.png", img2_png_alpha)
        z.writestr("xl/media/image3.png", img3_small)
        z.writestr("xl/media/image4.jpg", dup_jpg)


def _build_sample_pptx(
    path: Path,
    slide1_img: bytes,
    grouped_cropped_img: bytes,
    layout_logo_img: bytes,
):
    """Build multi-slide PPTX with grouped shapes, cropped picture (<a:srcRect>), and slideLayout logo."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(
            "[Content_Types].xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Default Extension="png" ContentType="image/png"/>
</Types>""",
        )
        z.writestr(
            "_rels/.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>""",
        )
        z.writestr(
            "ppt/presentation.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
</p:presentation>""",
        )
        z.writestr(
            "ppt/_rels/presentation.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>""",
        )
        # Slide 1
        z.writestr(
            "ppt/slides/slide1.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree>
    <p:sp><p:txBody><a:p><a:r><a:t>SKU: 69109 DRESSER</a:t></a:r></a:p></p:txBody></p:sp>
    <p:pic><p:blipFill><a:blip r:embed="rId1"/></p:blipFill></p:pic>
  </p:spTree></p:cSld>
</p:sld>""",
        )
        z.writestr(
            "ppt/slides/_rels/slide1.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/slide1_photo.jpg"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>""",
        )
        # Slide 2: grouped shape + cropped picture
        z.writestr(
            "ppt/slides/slide2.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree>
    <p:grpSp>
      <p:pic>
        <p:blipFill>
          <a:blip r:embed="rId1"/>
          <a:srcRect l="15000" t="10000" r="15000" b="10000"/>
        </p:blipFill>
      </p:pic>
    </p:grpSp>
  </p:spTree></p:cSld>
</p:sld>""",
        )
        z.writestr(
            "ppt/slides/_rels/slide2.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/grouped_crop.png"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>""",
        )
        # Layout 1
        z.writestr(
            "ppt/slideLayouts/slideLayout1.xml",
            """<?xml version="1.0" encoding="UTF-8"?>
<p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed="rId1"/></p:blipFill></p:pic></p:spTree></p:cSld>
</p:sldLayout>""",
        )
        z.writestr(
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
            """<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/layout_logo.png"/>
</Relationships>""",
        )
        z.writestr("ppt/media/slide1_photo.jpg", slide1_img)
        z.writestr("ppt/media/grouped_crop.png", grouped_cropped_img)
        z.writestr("ppt/media/layout_logo.png", layout_logo_img)


def _build_minimal_ole2_ppt_pictures(path: Path, jpeg_bytes: bytes, png_bytes: bytes):
    """Build a valid minimal OLE2 Compound File containing a 'Pictures' stream with JPEG + PNG BLIPs."""
    # Build OfficeArt BLIP records
    uid16 = b"\x11" * 16
    jpeg_payload = uid16 + b"\xff" + jpeg_bytes
    rec_jpg = struct.pack("<HHI", 0x46A << 4, 0xF01D, len(jpeg_payload)) + jpeg_payload
    png_payload = uid16 + b"\xff" + png_bytes
    rec_png = struct.pack("<HHI", 0x6E0 << 4, 0xF01E, len(png_payload)) + png_payload
    pics_stream = rec_jpg + rec_png

    # Ensure >= 4096 bytes so it uses regular FAT sectors (not miniFAT)
    pics_padded = pics_stream + b"\x00" * max(0, 4096 - len(pics_stream))
    n_pic_sects = (len(pics_padded) + 511) // 512
    pics_padded = pics_padded.ljust(n_pic_sects * 512, b"\x00")

    # Sectors layout: 0=FAT, 1=Dir, 2..(2+n_pic_sects-1)=Pictures
    ENDOFCHAIN = 0xFFFFFFFE
    FREESECT = 0xFFFFFFFF
    FATSECT = 0xFFFFFFFD

    fat = [FREESECT] * 128
    fat[0] = FATSECT
    fat[1] = ENDOFCHAIN
    for i in range(n_pic_sects):
        sec = 2 + i
        fat[sec] = (sec + 1) if (i + 1 < n_pic_sects) else ENDOFCHAIN
    fat_sec = struct.pack("<128I", *fat)

    def dir_entry(name: str, obj_type: int, start_sec: int, size: int) -> bytes:
        buf = bytearray(128)
        u16 = name.encode("utf-16-le") + b"\x00\x00"
        buf[:len(u16)] = u16
        struct.pack_into("<H", buf, 64, len(u16))
        buf[66] = obj_type
        buf[67] = 1  # black
        struct.pack_into("<III", buf, 68, 0xFFFFFFFF, 0xFFFFFFFF, 1 if obj_type == 5 else 0xFFFFFFFF)
        struct.pack_into("<II", buf, 116, start_sec, size)
        return bytes(buf)

    dir_sec = (
        dir_entry("Root Entry", 5, ENDOFCHAIN, 0)
        + dir_entry("Pictures", 2, 2, len(pics_stream))
        + dir_entry("", 0, 0, 0)
        + dir_entry("", 0, 0, 0)
    )

    header = bytearray(512)
    header[:8] = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
    struct.pack_into("<HH", header, 0x18, 0x003E, 0x0003)
    struct.pack_into("<H", header, 0x1C, 0xFFFE)
    struct.pack_into("<HH", header, 0x1E, 9, 6)  # 512, 64
    struct.pack_into("<I", header, 0x2C, 1)  # 1 FAT sector
    struct.pack_into("<I", header, 0x30, 1)  # dir at sector 1
    struct.pack_into("<I", header, 0x38, 4096)  # mini cutoff
    struct.pack_into("<II", header, 0x3C, ENDOFCHAIN, 0)
    struct.pack_into("<II", header, 0x44, ENDOFCHAIN, 0)
    difat = [0] + [FREESECT] * 108
    struct.pack_into("<109I", header, 0x4C, *difat)

    path.write_bytes(bytes(header) + fat_sec + dir_sec + pics_padded)


class ImageExtractorProTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_excel_extraction_preserves_original_bytes_alpha_vml_and_duplicates(self):
        jpg_hi = _make_jpeg_bytes(1200, 900)
        png_alpha = _make_png_bytes(600, 400, (10, 200, 150, 128))
        png_small = _make_png_bytes(120, 80, (255, 0, 0, 255))

        xlsx_path = self.root / "Catalogue_April.xlsx"
        _build_sample_xlsx(xlsx_path, jpg_hi, png_alpha, png_small, jpg_hi)

        session = ExtractionSession()
        try:
            errors = inspect_office_file(xlsx_path, "Catalogue_April.xlsx", session)
            self.assertEqual(errors, [])
            self.assertEqual(len(session.images), 4)

            # Verify dimensions, formats, transparency, VML, product code & duplicates
            by_orig = {im.original_filename: im for im in session.images}
            self.assertEqual(by_orig["image1.jpg"].width, 1200)
            self.assertEqual(by_orig["image1.jpg"].height, 900)
            self.assertEqual(by_orig["image1.jpg"].quality, "High")
            self.assertEqual(by_orig["image1.jpg"].product_code, "SKU61286")
            self.assertEqual(by_orig["image1.jpg"].sheet_or_slide_name, "Catalogue_Main")

            self.assertEqual(by_orig["image2.png"].format, "PNG")
            self.assertTrue(by_orig["image2.png"].has_transparency)
            self.assertEqual(by_orig["image2.png"].quality, "Medium")

            self.assertEqual(by_orig["image3.png"].location_kind, "vml")
            self.assertEqual(by_orig["image3.png"].quality, "Low")

            self.assertTrue(by_orig["image4.jpg"].is_duplicate)
            self.assertEqual(by_orig["image4.jpg"].sheet_or_slide_name, "Extra_Items")

            # Extract skipping duplicates
            dest = self.root / "dest"
            res = execute_session_extraction(
                session,
                dest_folder=dest,
                settings={
                    "selection_mode": "all",
                    "skip_duplicates": True,
                    "overwrite_existing": False,
                },
            )
            self.assertEqual(res["extracted"], 3)
            self.assertEqual(res["duplicates_skipped"], 1)
            self.assertEqual(res["errors"], 0)

            # Verify exact binary match with original JPG & transparent PNG
            saved_files = list(dest.rglob("*"))
            saved_jpg = next(p for p in saved_files if p.suffix == ".jpg")
            self.assertEqual(saved_jpg.read_bytes(), jpg_hi)

            saved_pngs = [p for p in saved_files if p.suffix == ".png"]
            self.assertTrue(any(p.read_bytes() == png_alpha for p in saved_pngs))
            self.assertTrue((dest / "Image_Extraction_Report.xlsx").is_file())
            self.assertTrue((dest / "Image_Extraction_Report.csv").is_file())

            # Test collision handling (re-run into same destination with overwrite=False -> must rename, never overwrite)
            res2 = execute_session_extraction(
                session,
                dest_folder=dest,
                settings={"selection_mode": "all", "skip_duplicates": True, "overwrite_existing": False},
            )
            self.assertEqual(res2["extracted"], 3)
            all_jpgs = [p for p in dest.rglob("*.jpg")]
            self.assertEqual(len(all_jpgs), 2)
            self.assertTrue(any("_1.jpg" in p.name for p in all_jpgs))
        finally:
            session.cleanup()

    def test_powerpoint_grouped_cropped_and_layout_distinction(self):
        jpg_slide = _make_jpeg_bytes(1100, 700)
        png_grouped = _make_png_bytes(800, 600, (50, 90, 220, 200))
        png_layout = _make_png_bytes(200, 80, (20, 20, 20, 255))

        pptx_path = self.root / "Presentation_2026.pptx"
        _build_sample_pptx(pptx_path, jpg_slide, png_grouped, png_layout)

        session = ExtractionSession()
        try:
            errors = inspect_office_file(pptx_path, "Presentation_2026.pptx", session)
            self.assertEqual(errors, [])
            self.assertEqual(len(session.images), 3)

            by_orig = {im.original_filename: im for im in session.images}
            self.assertEqual(by_orig["slide1_photo.jpg"].location_kind, "slide")
            self.assertEqual(by_orig["slide1_photo.jpg"].sheet_or_slide_number, 1)
            self.assertEqual(by_orig["slide1_photo.jpg"].product_code, "69109")

            # Cropped & grouped image preserves uncropped original dimensions & binary
            grouped = by_orig["grouped_crop.png"]
            self.assertTrue(grouped.grouped)
            self.assertTrue(grouped.cropped_or_masked)
            self.assertEqual(Path(grouped.media_disk_path).read_bytes(), png_grouped)

            # Layout logo is distinguished from slide images
            self.assertEqual(by_orig["layout_logo.png"].location_kind, "layout")

            # Smart naming check
            fname = render_smart_filename(grouped, "{source}_{sheet_or_slide}_{seq}", 1, 1)
            self.assertEqual(fname, "Presentation_2026_Slide02_IMG001.png")
        finally:
            session.cleanup()

    def test_legacy_ole2_ppt_extraction(self):
        jpg_raw = _make_jpeg_bytes(640, 480)
        png_raw = _make_png_bytes(500, 500, (0, 180, 90, 220))
        ppt_path = self.root / "legacy_deck.ppt"
        _build_minimal_ole2_ppt_pictures(ppt_path, jpg_raw, png_raw)

        session = ExtractionSession()
        try:
            errors = inspect_office_file(ppt_path, "legacy_deck.ppt", session)
            self.assertEqual(errors, [])
            self.assertEqual(len(session.images), 2)
            extracted_blobs = [Path(im.media_disk_path).read_bytes() for im in session.images]
            self.assertEqual(extracted_blobs[0], jpg_raw)
            self.assertEqual(extracted_blobs[1], png_raw)
        finally:
            session.cleanup()

    def test_corrupted_file_and_cancellation(self):
        bad_xlsx = self.root / "broken.xlsx"
        bad_xlsx.write_bytes(b"NOT A VALID ZIP OR OLE2 FILE")

        session = ExtractionSession()
        try:
            errs = inspect_office_file(bad_xlsx, "broken.xlsx", session)
            self.assertEqual(len(errs), 1)
            self.assertIn("Corrupted", errs[0]["error"])

            # Verify cancellation stops cleanly
            good_xlsx = self.root / "good.xlsx"
            jpg = _make_jpeg_bytes(500, 500)
            _build_sample_xlsx(good_xlsx, jpg, _make_png_bytes(450, 450), _make_png_bytes(100, 100), jpg)
            inspect_office_file(good_xlsx, "good.xlsx", session)
            job = ExtractionJobState(job_id="j1", session_id=session.session_id, kind="extract")
            job.cancel_event.set()
            res = execute_session_extraction(session, dest_folder=self.root / "out", settings={}, job=job)
            self.assertEqual(res["extracted"], 0)
        finally:
            session.cleanup()

    def test_report_builders_and_large_batch_session(self):
        session = ExtractionSession()
        try:
            # Register 40 distinct images cleanly
            for i in range(40):
                raw = _make_jpeg_bytes(300 + i * 20, 250 + i * 15, rgb=((i * 7) % 255, 100, 150))
                session.register_media(
                    raw,
                    source_file=f"BigCatalogue_{i % 4}.xlsx",
                    source_path="BigCatalogue.xlsx",
                    source_type="Excel",
                    original_filename=f"prod_{i:03d}.jpg",
                    internal_path=f"xl/media/prod_{i:03d}.jpg",
                    sheet_or_slide_name=f"Sheet {(i % 3) + 1}",
                    sheet_or_slide_number=(i % 3) + 1,
                    sheet_or_slide_token=f"Sheet{(i % 3) + 1}",
                    location_kind="worksheet",
                )
            res = execute_session_extraction(
                session,
                dest_folder=self.root / "big_out",
                settings={"selection_mode": "high_res", "min_width": 600, "min_height": 400},
            )
            self.assertGreater(res["extracted"], 0)
            self.assertGreater(res["skipped"], 0)
            xlsx_bytes = build_report_xlsx(res["report_rows"])
            csv_bytes = build_report_csv(res["report_rows"])
            self.assertTrue(xlsx_bytes[:2] == b"PK")
            self.assertIn(b"Image Name,Source File", csv_bytes)
        finally:
            session.cleanup()

    def test_fastapi_auth_and_end_to_end_api(self):
        auth.init_db()
        admin_pw = "TestAdminPass123!"
        with auth.db() as c:
            if not c.execute("SELECT 1 FROM users WHERE role = 'super_admin'").fetchone():
                c.execute(
                    "INSERT INTO users(id, username, email, full_name, password_hash, role, created_at) VALUES(?, ?, ?, ?, ?, 'super_admin', ?)",
                    ("admin-test-1", "testadmin", "testadmin@local.lan", "Test Admin", auth.hashpw(admin_pw), auth.now()),
                )

        # Pick an ephemeral free port on 127.0.0.1
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()

        config = uvicorn.Config(main.app, host="127.0.0.1", port=port, log_level="error")
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()

        base = f"http://127.0.0.1:{port}"
        for _ in range(40):
            try:
                urllib.request.urlopen(f"{base}/api/health", timeout=0.5).read()
                break
            except Exception:
                time.sleep(0.1)

        import http.cookiejar
        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

        try:
            # 1. Unauthenticated requests to API endpoints must fail with 401
            with self.assertRaises(urllib.error.HTTPError) as ctx401:
                opener.open(f"{base}/api/image-extractor/history")
            self.assertEqual(ctx401.exception.code, 401)
            ctx401.exception.close()

            # 2. Authenticate locally via username + password
            login_req = urllib.request.Request(
                f"{base}/api/auth/login",
                data=json.dumps({"username": "testadmin", "password": admin_pw}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            login_res = json.loads(opener.open(login_req).read().decode())
            csrf = login_res["csrf_token"]

            hist0 = json.loads(opener.open(f"{base}/api/image-extractor/history").read().decode())
            self.assertIn("history", hist0)

            # 3. Upload sample PPTX via multipart/form-data
            jpg_orig = _make_jpeg_bytes(1080, 720)
            png_orig = _make_png_bytes(520, 420, (40, 140, 250, 160))
            pptx_path = self.root / "api_test.pptx"
            _build_sample_pptx(pptx_path, jpg_orig, png_orig, _make_png_bytes(120, 60))

            boundary = "----LoveneetBoundary123456"
            body = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="files"; filename="api_test.pptx"\r\n'
                f"Content-Type: application/vnd.openxmlformats-officedocument.presentationml.presentation\r\n\r\n"
            ).encode() + pptx_path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()

            insp_req = urllib.request.Request(
                f"{base}/api/image-extractor/sessions/inspect-upload",
                data=body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "X-CSRF-Token": csrf},
                method="POST",
            )
            insp_res = json.loads(opener.open(insp_req).read().decode())
            sid = insp_res["session_id"]
            jid = insp_res["job"]["job_id"]

            # Poll job completion
            job_data = None
            for _ in range(50):
                job_data = json.loads(opener.open(f"{base}/api/image-extractor/jobs/{jid}").read().decode())
                if job_data["status"] in ("completed", "error", "cancelled"):
                    break
                time.sleep(0.05)
            self.assertEqual(job_data["status"], "completed")
            self.assertEqual(len(job_data["images"]), 3)

            # Verify original image binary returned untouched
            slide1_item = next(im for im in job_data["images"] if im["original_filename"] == "slide1_photo.jpg")
            orig_bytes = opener.open(f"{base}/api/image-extractor/sessions/{sid}/original/{slide1_item['id']}").read()
            self.assertEqual(orig_bytes, jpg_orig)

            # Trigger extraction to local test destination
            dest_dir = self.root / "api_dest"
            ext_req = urllib.request.Request(
                f"{base}/api/image-extractor/sessions/{sid}/extract",
                data=json.dumps({"destination_folder": str(dest_dir), "save_to_disk": True, "build_zip": True}).encode(),
                headers={"Content-Type": "application/json", "X-CSRF-Token": csrf},
                method="POST",
            )
            ext_res = json.loads(opener.open(ext_req).read().decode())
            ex_jid = ext_res["job"]["job_id"]
            ex_data = None
            for _ in range(50):
                ex_data = json.loads(opener.open(f"{base}/api/image-extractor/jobs/{ex_jid}").read().decode())
                if ex_data["status"] in ("completed", "error", "cancelled"):
                    break
                time.sleep(0.05)
            self.assertEqual(ex_data["status"], "completed")
            self.assertEqual(ex_data["total_extracted"], 3)

            # Download XLSX report & verify history
            rep_req = urllib.request.Request(
                f"{base}/api/image-extractor/sessions/{sid}/report",
                data=json.dumps({"format": "xlsx"}).encode(),
                headers={"Content-Type": "application/json", "X-CSRF-Token": csrf},
                method="POST",
            )
            rep_bytes = opener.open(rep_req).read()
            self.assertTrue(rep_bytes[:2] == b"PK")

            hist_data = json.loads(opener.open(f"{base}/api/image-extractor/history").read().decode())
            self.assertGreaterEqual(len(hist_data["history"]), 1)

            # Cleanup session
            del_req = urllib.request.Request(
                f"{base}/api/image-extractor/sessions/{sid}",
                headers={"X-CSRF-Token": csrf},
                method="DELETE",
            )
            del_res = json.loads(opener.open(del_req).read().decode())
            self.assertTrue(del_res["ok"])
        finally:
            server.should_exit = True
            thread.join(timeout=3)


if __name__ == "__main__":
    unittest.main()
