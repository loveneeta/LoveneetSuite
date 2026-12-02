from pathlib import Path
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parent / ".env")
import io, json, os, re, shutil, subprocess, tempfile, zipfile
from pathlib import Path
from typing import Annotated
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from PIL import Image

try:
    import pymupdf as fitz
except ImportError:
    try:
        import fitz
    except ImportError:
        fitz = None

app = FastAPI(title="Loveneet Suite Web API")

allowed_origins = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:5174",
    "http://127.0.0.1:5174",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]
env_origins = os.getenv("CORS_ORIGINS")
if env_origins:
    allowed_origins.extend([o.strip() for o in env_origins.split(",") if o.strip()])

EXTS = {".png",".jpg",".jpeg",".webp",".bmp",".tif",".tiff",".pdf"}

def safe_name(name): return re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", Path(name).name).strip(" .") or "file"

def zip_folder(folder, filename):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as z:
        for f in Path(folder).rglob("*"):
            if f.is_file(): z.write(f, f.relative_to(folder).as_posix())
    stream.seek(0)
    return StreamingResponse(stream, media_type="application/zip", headers={"Content-Disposition": 'attachment; filename="' + filename + '"'})

@app.post("/api/convert")
async def convert(files: Annotated[list[UploadFile], File()], output_format: Annotated[str, Form()] = "jpg", quality: Annotated[int, Form()] = 90, width: Annotated[int | None, Form()] = None, height: Annotated[int | None, Form()] = None):
    fmt = output_format.lower().lstrip(".")
    if fmt not in {"jpg","jpeg","png","webp","bmp","tiff"}: raise HTTPException(400, "Unsupported format")
    if not 10 <= quality <= 100: raise HTTPException(400, "Quality must be between 10 and 100")
    if (width is None) != (height is None): raise HTTPException(400, "Enter both width and height, or neither")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "converted"; out.mkdir(); used=set(); errors=[]; count=0
        for upload in files:
            name=safe_name(upload.filename or "image")
            suffix = Path(name).suffix.lower()
            if suffix not in EXTS: errors.append(name + ": unsupported format"); continue
            try:
                content = await upload.read()
                images_to_save = []
                if suffix == ".pdf":
                    if fitz is None:
                        errors.append(name + ": PyMuPDF not available on server")
                        continue
                    doc = fitz.open(stream=content, filetype="pdf")
                    stem = Path(name).stem
                    for pno in range(len(doc)):
                        page = doc[pno]
                        pix = page.get_pixmap(dpi=200)
                        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                        page_suffix = f"_page_{pno+1:02d}" if len(doc) > 1 else ""
                        images_to_save.append((f"{stem}{page_suffix}", img))
                else:
                    with Image.open(io.BytesIO(content)) as source:
                        images_to_save.append((Path(name).stem, source.copy()))

                for item_stem, image in images_to_save:
                    if width and height:
                        if width > 12000 or height > 12000 or width < 1 or height < 1: raise ValueError("Invalid dimensions")
                        image=image.resize((width,height), Image.Resampling.LANCZOS)
                    if fmt in {"jpg","jpeg"}:
                        if image.mode in ("RGBA","LA") or (image.mode=="P" and "transparency" in image.info):
                            rgba=image.convert("RGBA"); bg=Image.new("RGB",rgba.size,"white"); bg.paste(rgba,mask=rgba.getchannel("A")); image=bg
                        else: image=image.convert("RGB")
                    ext=".jpg" if fmt in {"jpg","jpeg"} else "."+fmt
                    target_name=item_stem+ext; n=1
                    while target_name.casefold() in used: target_name=item_stem+"_"+str(n)+ext; n+=1
                    used.add(target_name.casefold()); opts={"quality":quality} if fmt in {"jpg","jpeg","webp"} else {}
                    image.save(out/target_name, format={"jpg":"JPEG","jpeg":"JPEG","tiff":"TIFF"}.get(fmt,fmt.upper()), **opts); count+=1
            except Exception as exc: errors.append(name + ": " + str(exc))
        if not count: raise HTTPException(400, "No images converted. " + "; ".join(errors[:4]))
        (out/"conversion_report.txt").write_text("Converted: "+str(count)+"\nErrors: "+str(len(errors))+"\n"+"\n".join(errors),encoding="utf-8")
        return zip_folder(out,"converted_images.zip")

@app.post("/api/organize")
async def organize(excel: Annotated[UploadFile, File()], image_archive: Annotated[UploadFile, File()], mode: Annotated[int, Form()] = 2):
    if mode not in {1,2,3}: raise HTTPException(400,"Mode must be 1, 2, or 3")
    if Path(excel.filename or "").suffix.lower() not in {".xlsx",".xlsm"}: raise HTTPException(400,"Upload XLSX or XLSM")
    from openpyxl import load_workbook
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp); srcdir=root/"images"; out=root/"organized"; srcdir.mkdir(); out.mkdir()
        try:
            with zipfile.ZipFile(io.BytesIO(await image_archive.read())) as z:
                for item in z.infolist():
                    dest=(srcdir/item.filename).resolve()
                    if srcdir.resolve() not in dest.parents and dest != srcdir.resolve(): raise HTTPException(400,"Unsafe ZIP path")
                z.extractall(srcdir)
        except zipfile.BadZipFile: raise HTTPException(400,"Images must be a ZIP archive")
        workbook=root/safe_name(excel.filename or "products.xlsx"); workbook.write_bytes(await excel.read())
        try: wb=load_workbook(workbook,data_only=True,read_only=True)
        except Exception as exc: raise HTTPException(400,"Cannot read Excel: "+str(exc))
        lookup={p.name.casefold():p for p in srcdir.rglob("*") if p.is_file() and p.suffix.lower() in EXTS}
        copied=skipped=0; errors=[]
        def val(ws,row,col): return str(ws.cell(row=row,column=col).value or "").strip()
        def clean(s): return re.sub(r'[<>:"/\\|?*\x00-\x1f]',"_",s).strip(" .")
        for ws in wb.worksheets:
            for row in range(2,ws.max_row+1):
                try:
                    cell=ws.cell(row=row,column=5); raw=cell.hyperlink.target if cell.hyperlink and cell.hyperlink.target else str(cell.value or "")
                    src=lookup.get(raw.replace("\\","/").split("/")[-1].casefold())
                    if not src: skipped+=1; continue
                    if mode==1: folders=[clean(val(ws,row,c)) for c in range(7,18) if clean(val(ws,row,c))]
                    elif mode==2: folders=["DELETE" if "DELETE" in val(ws,row,7).upper() else "KEEP",clean(val(ws,row,17)) or "SOLE"]
                    else: folders=["DELETE" if "DELETE" in val(ws,row,7).upper() else "KEEP",clean(val(ws,row,8)) or "UNCATEGORIZED"]
                    target_dir=out.joinpath(*folders); target_dir.mkdir(parents=True,exist_ok=True)
                    parts=[clean(val(ws,row,c)).replace(" ","-") for c in [3,10,11,13,14,12,15,16,26] if clean(val(ws,row,c))]
                    stem="_".join(parts) or "unnamed_"+str(row); target=target_dir/(stem+src.suffix); n=1
                    while target.exists(): target=target_dir/(stem+"_"+str(n)+src.suffix); n+=1
                    shutil.copy2(src,target); copied+=1
                except Exception as exc: errors.append(ws.title+" row "+str(row)+": "+str(exc))
        wb.close(); (out/"organizer_report.txt").write_text("Copied: "+str(copied)+"\nSkipped: "+str(skipped)+"\nErrors: "+str(len(errors))+"\n"+"\n".join(errors),encoding="utf-8")
        return zip_folder(out,"organized_images.zip")

@app.post("/api/ppt-export")
async def ppt_export(files: Annotated[list[UploadFile], File()], export_jpg: Annotated[bool, Form()] = True, export_png: Annotated[bool, Form()] = False, export_webp: Annotated[bool, Form()] = True, quality: Annotated[int, Form()] = 95):
    if not any([export_jpg,export_png,export_webp]): raise HTTPException(400,"Select an output format")
    if shutil.which("libreoffice") is None and shutil.which("soffice") is None: raise HTTPException(501,"PowerPoint export needs LibreOffice installed on the server")
    if fitz is None: raise HTTPException(501,"PDF slide rendering requires PyMuPDF (pymupdf). Install pymupdf on the server.")
    from pptx import Presentation
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp); out=root/"exports"; out.mkdir()
        for upload in files:
            name=safe_name(upload.filename or "slides.pptx")
            if Path(name).suffix.lower() not in {".ppt",".pptx"}: continue
            ppt=root/name; ppt.write_bytes(await upload.read()); result=subprocess.run([shutil.which("libreoffice") or shutil.which("soffice"),"--headless","--convert-to","pdf","--outdir",str(root),str(ppt)],capture_output=True,text=True,timeout=180)
            pdf=root/(ppt.stem+".pdf")
            if result.returncode or not pdf.exists(): raise HTTPException(500,"PowerPoint conversion failed: "+result.stderr[-300:])
            folder=out/ppt.stem; folder.mkdir(); prs=Presentation(str(ppt))
            with fitz.open(pdf) as doc:
                for i,page in enumerate(doc):
                    label="Slide_"+str(i+1).zfill(3)
                    if i<len(prs.slides):
                        found=[]
                        for shape in prs.slides[i].shapes:
                            if getattr(shape,"has_text_frame",False) and "|" in shape.text: found.append((shape.top,shape.left,shape.text.split("|",1)[0].strip()))
                        if found: label=safe_name(sorted(found)[0][2]) or label
                    pix=page.get_pixmap(matrix=fitz.Matrix(2,2),alpha=False); image=Image.open(io.BytesIO(pix.tobytes("png")))
                    if export_png: image.save(folder/(label+".png"),"PNG")
                    if export_jpg: image.convert("RGB").save(folder/(label+".jpg"),"JPEG",quality=95)
                    if export_webp: image.save(folder/(label+".webp"),"WEBP",quality=quality)
            pdf.unlink(missing_ok=True)
        return zip_folder(out,"powerpoint_exports.zip")


def duplicate_slide(prs, source_slide):
    import copy
    slide_layout = source_slide.slide_layout
    dest_slide = prs.slides.add_slide(slide_layout)
    for shape in list(dest_slide.shapes):
        sp = shape._element
        sp.getparent().remove(sp)
    for shape in source_slide.shapes:
        new_sp = copy.deepcopy(shape._element)
        dest_slide.shapes._spTree.append(new_sp)
    for rel in source_slide.part.rels.values():
        if "image" in rel.reltype:
            dest_slide.part.relate_to(rel.target_part, rel.reltype)
    return dest_slide


@app.post("/api/ppt-template/inspect")
async def inspect_ppt_template(file: UploadFile = File(...)):
    """Inspect an uploaded PPTX template, extracting slide dimensions, elements, text, and candidate product slots."""
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    ext = Path(file.filename or "").suffix.lower()
    if ext not in {".pptx", ".ppt"}:
        raise HTTPException(400, "Upload a .pptx or .ppt PowerPoint presentation.")

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        t_path = root / safe_name(file.filename or "template.pptx")
        t_path.write_bytes(await file.read())
        try:
            prs = Presentation(t_path)
        except Exception as e:
            raise HTTPException(400, f"Cannot open PowerPoint template: {e}")

        w_in = prs.slide_width / 914400.0
        h_in = prs.slide_height / 914400.0
        ratio_val = w_in / max(0.1, h_in)
        aspect_ratio = "16:9" if abs(ratio_val - 16 / 9) < 0.1 else ("4:3" if abs(ratio_val - 4 / 3) < 0.1 else f"{w_in:.1f}:{h_in:.1f}")

        slides_data = []
        for s_idx, slide in enumerate(prs.slides):
            elements = []
            for sh_idx, shape in enumerate(slide.shapes):
                sh_type = "unknown"
                if shape.shape_type == MSO_SHAPE_TYPE.TEXT_BOX:
                    sh_type = "textbox"
                elif shape.shape_type == MSO_SHAPE_TYPE.PICTURE:
                    sh_type = "picture"
                elif shape.shape_type == MSO_SHAPE_TYPE.PLACEHOLDER:
                    sh_type = "placeholder"
                elif shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                    sh_type = "group"
                elif shape.shape_type == MSO_SHAPE_TYPE.LINE:
                    sh_type = "line"
                else:
                    sh_type = "shape"

                left_norm = (shape.left / prs.slide_width) * 800
                top_norm = (shape.top / prs.slide_height) * 450
                width_norm = (shape.width / prs.slide_width) * 800
                height_norm = (shape.height / prs.slide_height) * 450

                text_content = ""
                font_name = "Calibri"
                font_size = 14
                font_bold = False
                font_color = "000000"

                if shape.has_text_frame:
                    paragraphs = [p.text for p in shape.text_frame.paragraphs if p.text.strip()]
                    text_content = "\n".join(paragraphs)
                    for p in shape.text_frame.paragraphs:
                        for r in p.runs:
                            if r.font.name:
                                font_name = r.font.name
                            if r.font.size:
                                font_size = round(r.font.size.pt)
                            if r.font.bold is not None:
                                font_bold = bool(r.font.bold)
                            if r.font.color and hasattr(r.font.color, "rgb") and r.font.color.rgb:
                                font_color = str(r.font.color.rgb)
                            break
                        if text_content:
                            break

                is_prod_text = bool(re.search(r"\b(SKU|Item\s*Name|Price|CM|IN|Dimensions?)\b", text_content, re.I))
                is_prod_pic = sh_type == "picture" or "picture" in shape.name.lower() or "image" in shape.name.lower()

                elements.append({
                    "id": f"elem_{s_idx}_{sh_idx}",
                    "name": shape.name,
                    "type": sh_type,
                    "text": text_content,
                    "left": round(left_norm, 1),
                    "top": round(top_norm, 1),
                    "width": round(width_norm, 1),
                    "height": round(height_norm, 1),
                    "font_name": font_name,
                    "font_size": font_size,
                    "font_bold": font_bold,
                    "font_color": font_color,
                    "is_product_candidate": is_prod_text or is_prod_pic
                })

            prod_text_elems = [e for e in elements if e["is_product_candidate"] and e["type"] in ("textbox", "placeholder") and e["text"]]
            prod_text_elems.sort(key=lambda e: e["left"])

            prod_pic_elems = [e for e in elements if e["type"] in ("picture", "placeholder") and ("image" in e["name"].lower() or "picture" in e["name"].lower())]
            prod_pic_elems.sort(key=lambda e: e["left"])

            detected_slots = []
            if prod_text_elems:
                for idx, te in enumerate(prod_text_elems):
                    matching_pic = next((pe for pe in prod_pic_elems if abs(pe["left"] - te["left"]) < 80), None)
                    if matching_pic:
                        img_rect = [matching_pic["left"], matching_pic["top"], matching_pic["left"] + matching_pic["width"], matching_pic["top"] + matching_pic["height"]]
                    else:
                        img_rect = [te["left"], max(35, te["top"] - 250), te["left"] + te["width"], max(55, te["top"] - 12)]
                    detected_slots.append({
                        "slot_index": idx,
                        "text_elem_id": te["id"],
                        "text_elem_name": te["name"],
                        "text_rect": [te["left"], te["top"], te["left"] + te["width"], te["top"] + te["height"]],
                        "img_rect": img_rect,
                        "template_text": te["text"]
                    })

            slides_data.append({
                "slide_index": s_idx,
                "layout_name": slide.slide_layout.name,
                "elements": elements,
                "slots_count": len(detected_slots),
                "slots": detected_slots,
                "is_product_slide": len(detected_slots) > 0
            })

        best_slide = next((s["slide_index"] for s in slides_data if s["is_product_slide"]), 0)
        return {
            "slide_width_in": round(w_in, 2),
            "slide_height_in": round(h_in, 2),
            "aspect_ratio": aspect_ratio,
            "total_slides": len(slides_data),
            "slides": slides_data,
            "recommended_product_slide": best_slide
        }


@app.post("/api/excel-to-ppt")
async def excel_to_ppt(
    excel: Annotated[UploadFile, File()],
    mapping: Annotated[str, Form()],
    layout: Annotated[str, Form()],
    style: Annotated[str, Form()],
    template_pptx: UploadFile | None = File(default=None),
    logo: UploadFile | None = File(default=None),
):
    """Build a product catalogue presentation from an XLSX workbook and its embedded cell images."""
    from openpyxl import load_workbook
    from pptx import Presentation
    from pptx.util import Inches, Pt
    from pptx.enum.text import PP_ALIGN
    from pptx.dml.color import RGBColor

    if Path(excel.filename or "").suffix.lower() != ".xlsx":
        raise HTTPException(400, "Upload an .xlsx workbook.")
    try:
        mapping_data = json.loads(mapping)
        slots = json.loads(layout)
        style_data = json.loads(style)
    except (ValueError, TypeError):
        raise HTTPException(400, "Invalid mapping, layout, or style settings.")

    has_custom_template = template_pptx is not None and bool(getattr(template_pptx, "filename", None))
    if not has_custom_template:
        if not isinstance(slots, list) or not 1 <= len(slots) <= 6:
            raise HTTPException(400, "Choose between 1 and 6 product slots per slide.")
        try:
            for slot in slots:
                for rect_name in ("img", "text"):
                    rect = slot[rect_name]
                    if len(rect) != 4:
                        raise ValueError()
                    x1, y1, x2, y2 = [float(v) for v in rect]
                    if not (0 <= x1 < x2 <= 800 and 0 <= y1 < y2 <= 450):
                        raise ValueError()
            font_size = max(8, min(48, int(style_data.get("font_size", 18))))
            font_name = str(style_data.get("font_name", "Arial"))[:80]
            font_color = str(style_data.get("font_color", "000000")).replace("#", "").upper()
            background_color = str(style_data.get("background_color", "FFFFFF")).replace("#", "").upper()
            aspect_ratio = str(style_data.get("aspect_ratio", "16:9"))
            ratio_map = {"16:9": 16 / 9, "4:3": 4 / 3, "A4 Landscape": 297 / 210, "A4 Portrait": 210 / 297}
            if aspect_ratio not in ratio_map:
                raise ValueError()
            if not re.fullmatch(r"[0-9A-F]{6}", font_color) or not re.fullmatch(r"[0-9A-F]{6}", background_color):
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            raise HTTPException(400, "Invalid layout coordinates or style settings. Coordinates must fit within 800 × 450.")

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        workbook_path = root / safe_name(excel.filename or "products.xlsx")
        workbook_path.write_bytes(await excel.read())
        try:
            wb = load_workbook(workbook_path, data_only=True)
        except Exception as exc:
            raise HTTPException(400, "Cannot read Excel workbook: " + str(exc))
        if not wb.worksheets:
            raise HTTPException(400, "Workbook contains no worksheets.")

        sheet_name = style_data.get("sheet_name")
        if sheet_name and sheet_name in wb.sheetnames:
            ws = wb[sheet_name]
        else:
            ws = wb.active

        # Extract headers (check row 1 and row 2 for multi-row headers)
        headers = {}
        for cell in ws[1]:
            if cell.value is not None:
                headers[str(cell.value).strip().casefold()] = cell.column
        if len(headers) < 2 and ws.max_row >= 2:
            for cell in ws[2]:
                if cell.value is not None:
                    headers[str(cell.value).strip().casefold()] = cell.column

        def mapped_col(role, *fallbacks):
            selected = str(mapping_data.get(role) or "").strip().casefold()
            if selected and selected in headers:
                return headers[selected]
            for fallback in fallbacks:
                if fallback in headers:
                    return headers[fallback]
            return None

        code_col = mapped_col("code", "sku", "buyer code", "item code", "product code", "code")
        desc_col = mapped_col("description", "description", "product name", "product", "item name", "desc")
        price_col = mapped_col("price", "price", "mrp", "rate")
        length_col = mapped_col("length", "length", "l")
        width_col = mapped_col("width", "width", "breadth", "w")
        height_col = mapped_col("height", "height", "h")
        dim_cm_col = mapped_col("dim_cm", "product dimension (cm)", "dimension (cm)", "dimensions (cm)", "dimension cm", "size cm", "size (cm)")
        dim_in_col = mapped_col("dim_in", "carton dimension (inch)", "dimension (inch)", "dimensions (inch)", "dimension in", "size in", "size (in)")
        image_col = mapped_col("image", "image", "photo", "picture", "img", "product image")

        if not code_col:
            wb.close()
            raise HTTPException(400, "Map a product code / SKU column.")

        # openpyxl keeps worksheet pictures anchored to zero-based row/column coordinates.
        image_by_cell = {}
        try:
            for picture in getattr(ws, "_images", []):
                anchor = getattr(picture, "anchor", None)
                marker = getattr(anchor, "_from", None)
                if marker is None:
                    continue
                row_number, column_number = marker.row + 1, marker.col + 1
                if image_col is None or column_number == image_col:
                    image_by_cell.setdefault(row_number, picture)
        except Exception:
            image_by_cell = {}

        def cell_value(row_number, column_number):
            if not column_number:
                return ""
            value = ws.cell(row=row_number, column=column_number).value
            return "" if value is None else str(value).strip()

        start_row = 2
        if ws.max_row >= 3 and not cell_value(2, code_col) and cell_value(3, code_col):
            start_row = 3

        products = []
        for row_number in range(start_row, ws.max_row + 1):
            code = cell_value(row_number, code_col)
            if not code:
                continue
            desc = cell_value(row_number, desc_col)
            pr = cell_value(row_number, price_col)
            l_v = cell_value(row_number, length_col)
            w_v = cell_value(row_number, width_col)
            h_v = cell_value(row_number, height_col)
            d_cm = cell_value(row_number, dim_cm_col)
            d_in = cell_value(row_number, dim_in_col)

            if not d_cm and l_v and w_v and h_v:
                d_cm = f"{l_v} x {w_v} x {h_v} CM"
            elif d_cm and not d_cm.upper().endswith("CM"):
                d_cm = f"{d_cm} CM"

            if not d_in and l_v and w_v and h_v:
                try:
                    dims_in_calc = [round(float(v) / 2.54, 1) for v in (l_v, w_v, h_v)]
                    d_in = " x ".join(str(v) for v in dims_in_calc) + " IN"
                except Exception:
                    pass
            elif d_in and not d_in.upper().endswith("IN"):
                d_in = f"{d_in} IN"

            products.append({
                "row": row_number,
                "code": code,
                "description": desc,
                "price": pr,
                "length": l_v,
                "width": w_v,
                "height": h_v,
                "dim_cm": d_cm,
                "dim_in": d_in,
                "picture": image_by_cell.get(row_number),
            })
        if not products:
            wb.close()
            raise HTTPException(400, "No product rows found. Check the product code column mapping.")
        if len(products) > 5000:
            wb.close()
            raise HTTPException(400, "This workbook has more than 5,000 products. Split it into smaller workbooks.")

        image_fit = str(style_data.get("image_fit", "contain")).lower()
        if image_fit not in {"contain", "cover"}:
            image_fit = "contain"

        # -------------------------------------------------------------
        # BRANCH A: Custom PowerPoint Template (.pptx) Uploaded
        # -------------------------------------------------------------
        if has_custom_template:
            t_path = root / safe_name(template_pptx.filename or "template.pptx")
            t_path.write_bytes(await template_pptx.read())
            try:
                prs = Presentation(t_path)
            except Exception as e:
                wb.close()
                raise HTTPException(400, f"Cannot open PowerPoint template: {e}")

            if not prs.slides:
                wb.close()
                raise HTTPException(400, "The uploaded PowerPoint template contains no slides.")

            selected_slide_index = int(style_data.get("selected_slide_index", 0))
            if selected_slide_index >= len(prs.slides) or selected_slide_index < 0:
                selected_slide_index = 0
            template_slide = prs.slides[selected_slide_index]

            text_slots = []
            for s in template_slide.shapes:
                if s.has_text_frame and re.search(r"\b(SKU|Item\s*Name|Price|CM|IN|Dimensions?)\b", s.text_frame.text, re.I):
                    text_slots.append(s)

            if not text_slots:
                text_slots = [s for s in template_slide.shapes if s.has_text_frame and s.text_frame.text.strip()]
            text_slots.sort(key=lambda s: s.left)

            slots_count = len(text_slots) if text_slots else 1
            if isinstance(slots, list) and len(slots) > 0:
                slots_count = len(slots)

            slot_configs = []
            slide_w_emu = prs.slide_width
            slide_h_emu = prs.slide_height

            for idx, ts in enumerate(text_slots):
                custom_slot = slots[idx] if (isinstance(slots, list) and idx < len(slots)) else None
                if custom_slot and "img" in custom_slot and len(custom_slot["img"]) == 4:
                    img_rect = custom_slot["img"]
                    img_l = Inches((img_rect[0] / 800) * (slide_w_emu / 914400.0))
                    img_t = Inches((img_rect[1] / 450) * (slide_h_emu / 914400.0))
                    img_w = Inches(((img_rect[2] - img_rect[0]) / 800) * (slide_w_emu / 914400.0))
                    img_h = Inches(((img_rect[3] - img_rect[1]) / 450) * (slide_h_emu / 914400.0))
                else:
                    img_l = ts.left
                    img_t = Inches(0.8)
                    img_w = ts.width
                    img_h = max(Inches(1.0), ts.top - Inches(0.9))

                slot_configs.append({
                    "text_left": ts.left,
                    "text_top": ts.top,
                    "text_width": ts.width,
                    "text_height": ts.height,
                    "img_left": img_l,
                    "img_top": img_t,
                    "img_width": img_w,
                    "img_height": img_h
                })

            total_slides_needed = (len(products) + slots_count - 1) // slots_count
            slides = [template_slide]
            for _ in range(total_slides_needed - 1):
                slides.append(duplicate_slide(prs, template_slide))

            for idx, prod in enumerate(products):
                slide_idx = idx // slots_count
                slot_idx = idx % slots_count
                slide = slides[slide_idx]
                cfg = slot_configs[slot_idx] if slot_idx < len(slot_configs) else slot_configs[0]

                target_text_shape = None
                for s in slide.shapes:
                    if s.has_text_frame and abs(s.left - cfg["text_left"]) < Inches(0.15):
                        target_text_shape = s
                        break
                if not target_text_shape:
                    for s in slide.shapes:
                        if s.has_text_frame and s.left == cfg["text_left"]:
                            target_text_shape = s
                            break

                if target_text_shape:
                    tf = target_text_shape.text_frame
                    tf.word_wrap = True
                    tf.clear()

                    p1 = tf.paragraphs[0]
                    p1.alignment = PP_ALIGN.LEFT
                    r1_sku = p1.add_run()
                    r1_sku.text = f"{prod['code']} | "
                    r1_sku.font.name = "Calibri"
                    r1_sku.font.size = Pt(11)
                    r1_sku.font.bold = True

                    r1_desc = p1.add_run()
                    r1_desc.text = prod["description"]
                    r1_desc.font.name = "Calibri"
                    r1_desc.font.size = Pt(11)
                    r1_desc.font.bold = False

                    dim_parts = [p for p in (prod["dim_cm"], prod["dim_in"]) if p]
                    if dim_parts:
                        p2 = tf.add_paragraph()
                        p2.alignment = PP_ALIGN.LEFT
                        r2 = p2.add_run()
                        r2.text = " | ".join(dim_parts)
                        r2.font.name = "Calibri"
                        r2.font.size = Pt(10)
                        r2.font.bold = True

                    if prod["price"]:
                        p3 = tf.add_paragraph()
                        p3.alignment = PP_ALIGN.LEFT
                        r3 = p3.add_run()
                        r3.text = f"PRICE : {prod['price']}"
                        r3.font.name = "Calibri"
                        r3.font.size = Pt(10)
                        r3.font.bold = True

                if prod["picture"] is not None:
                    try:
                        img_bytes = prod["picture"]._data()
                        image = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
                        tw = max(50, int((cfg["img_width"] / 914400.0) * 300))
                        th = max(50, int((cfg["img_height"] / 914400.0) * 300))

                        if image_fit == "cover":
                            fitted = ImageOps.fit(image, (tw, th), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))
                        else:
                            contained = ImageOps.contain(image, (tw, th), method=Image.Resampling.LANCZOS)
                            fitted = Image.new("RGBA", (tw, th), (255, 255, 255, 0))
                            paste_x = (tw - contained.width) // 2
                            paste_y = (th - contained.height) // 2
                            fitted.alpha_composite(contained, (paste_x, paste_y))

                        img_buf = io.BytesIO()
                        fitted.save(img_buf, format="PNG")
                        img_buf.seek(0)

                        slide.shapes.add_picture(
                            img_buf,
                            cfg["img_left"],
                            cfg["img_top"],
                            width=cfg["img_width"],
                            height=cfg["img_height"]
                        )
                    except Exception as err:
                        print(f"Warning: could not insert image for product {prod['code']}: {err}")

            if len(products) % slots_count != 0:
                last_slide = slides[-1]
                used_slots_on_last = len(products) % slots_count
                for unused_idx in range(used_slots_on_last, len(slot_configs)):
                    unused_cfg = slot_configs[unused_idx]
                    for s in last_slide.shapes:
                        if s.has_text_frame and abs(s.left - unused_cfg["text_left"]) < Inches(0.15):
                            s.text_frame.clear()
                            break

            wb.close()
            output = root / "product_catalogue.pptx"
            prs.save(output)
            return StreamingResponse(
                io.BytesIO(output.read_bytes()),
                media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
                headers={"Content-Disposition": 'attachment; filename="product_catalogue.pptx"'}
            )

        # -------------------------------------------------------------
        # BRANCH B: Built-in Blank Template (Original Working Mode)
        # -------------------------------------------------------------
        prs = Presentation()
        slide_width_in = 8.0
        slide_height_in = slide_width_in / ratio_map[aspect_ratio]
        prs.slide_width = Inches(slide_width_in)
        prs.slide_height = Inches(slide_height_in)
        blank_layout = prs.slide_layouts[6]
        header_text = str(style_data.get("header_text", ""))[:180]
        show_header = bool(style_data.get("show_header", True))
        show_rule = bool(style_data.get("show_rule", True))
        logo_bytes = None
        if logo is not None and getattr(logo, "filename", None):
            logo_ext = Path(logo.filename).suffix.lower()
            if logo_ext not in {".png", ".jpg", ".jpeg", ".webp"}:
                wb.close()
                raise HTTPException(400, "Logo must be PNG, JPG, JPEG, or WEBP.")
            logo_bytes = await logo.read()
            if len(logo_bytes) > 5 * 1024 * 1024:
                wb.close()
                raise HTTPException(400, "Logo must be 5 MB or smaller.")
        auto_center_image = bool(style_data.get("auto_center_image", True))

        for product_index, product in enumerate(products):
            slot_index = product_index % len(slots)
            if slot_index == 0:
                slide = prs.slides.add_slide(blank_layout)
                fill = slide.background.fill
                fill.solid()
                fill.fore_color.rgb = RGBColor.from_string(background_color)
                if show_header and header_text:
                    head = slide.shapes.add_textbox(Inches(0.28), Inches(0.10), Inches(slide_width_in - 0.56), Inches(0.38))
                    tf = head.text_frame
                    tf.clear()
                    p = tf.paragraphs[0]
                    p.alignment = PP_ALIGN.LEFT
                    run = p.add_run()
                    run.text = header_text
                    run.font.name = font_name
                    run.font.size = Pt(max(10, font_size))
                    run.font.bold = True
                    run.font.color.rgb = RGBColor.from_string(font_color)
                if show_rule:
                    line_y = 0.58 if show_header else 0.22
                    rule = slide.shapes.add_shape(1, Inches(0.28), Inches(line_y), Inches(slide_width_in - 0.56), Inches(0.012))
                    rule.fill.solid()
                    rule.fill.fore_color.rgb = RGBColor.from_string(font_color)
                    rule.line.fill.background()
                if logo_bytes:
                    try:
                        slide.shapes.add_picture(io.BytesIO(logo_bytes), Inches(slide_width_in - 1.05), Inches(0.08), width=Inches(0.72), height=Inches(0.42))
                    except Exception:
                        pass
            slot = slots[slot_index]
            if product["picture"] is not None:
                try:
                    img_bytes = product["picture"]._data()
                    image = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
                    box_w = max(1, int(float(slot["img"][2]) - float(slot["img"][0])))
                    box_h = max(1, int(float(slot["img"][3]) - float(slot["img"][1])))
                    if image_fit == "cover":
                        fitted = ImageOps.fit(image, (box_w * 2, box_h * 2), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))
                    else:
                        fitted = Image.new("RGBA", (box_w * 2, box_h * 2), (255, 255, 255, 0))
                        contained = ImageOps.contain(image, (box_w * 2, box_h * 2), method=Image.Resampling.LANCZOS)
                        fitted.alpha_composite(contained, ((fitted.width - contained.width) // 2, (fitted.height - contained.height) // 2))
                    image_buffer = io.BytesIO()
                    fitted.save(image_buffer, format="PNG")
                    image_buffer.seek(0)
                    img_bytes = image_buffer.getvalue()
                    x1, y1, x2, y2 = [float(v) for v in slot["img"]]
                    tx1, _, tx2, _ = [float(v) for v in slot["text"]]
                    if auto_center_image:
                        image_width = x2 - x1
                        image_center = (tx1 + tx2) / 2
                        x1 = max(0, min(800 - image_width, image_center - image_width / 2))
                        x2 = x1 + image_width
                    x1_in, y1_in = (x1 / 800) * slide_width_in, (y1 / 450) * slide_height_in
                    width_in, height_in = ((x2 - x1) / 800) * slide_width_in, ((y2 - y1) / 450) * slide_height_in
                    slide.shapes.add_picture(io.BytesIO(img_bytes), Inches(x1_in), Inches(y1_in), width=Inches(width_in), height=Inches(height_in))
                except Exception:
                    pass

            tx1, ty1, tx2, ty2 = [float(v) for v in slot["text"]]
            tx1_in, ty1_in = (tx1 / 800) * slide_width_in, (ty1 / 450) * slide_height_in
            text_width_in, text_height_in = ((tx2 - tx1) / 800) * slide_width_in, ((ty2 - ty1) / 450) * slide_height_in
            textbox = slide.shapes.add_textbox(Inches(tx1_in), Inches(ty1_in), Inches(text_width_in), Inches(text_height_in))
            text_frame = textbox.text_frame
            text_frame.clear()
            text_frame.word_wrap = True
            line1 = product["code"] + (" | " + product["description"] if product["description"] else "")
            dimensions = ""
            if product["dim_cm"]:
                dimensions = product["dim_cm"] + (" | " + product["dim_in"] if product["dim_in"] else "")
            elif product["length"] and product["width"] and product["height"]:
                dimensions = f'{product["length"]} x {product["width"]} x {product["height"]}'
                try:
                    dims_in = [round(float(v) / 2.54, 1) for v in (product["length"], product["width"], product["height"])]
                    dimensions += " CM | " + " x ".join(str(v) for v in dims_in) + " IN"
                except (TypeError, ValueError):
                    dimensions += " CM"
            lines = [line1]
            if dimensions:
                lines.append(dimensions)
            if product["price"]:
                lines.append(product["price"])
            for line_index, line in enumerate(lines):
                paragraph = text_frame.paragraphs[0] if line_index == 0 else text_frame.add_paragraph()
                paragraph.alignment = PP_ALIGN.CENTER
                run = paragraph.add_run()
                run.text = line
                run.font.name = font_name
                run.font.size = Pt(font_size if line_index == 0 else (font_size - 2 if line_index == 1 else font_size - 1))
                run.font.bold = line_index in (0, len(lines) - 1) and (line_index == 0 or len(lines) > 1)
                run.font.color.rgb = RGBColor.from_string(font_color)

        wb.close()
        output = root / "product_catalogue.pptx"
        prs.save(output)
        return StreamingResponse(
            io.BytesIO(output.read_bytes()),
            media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
            headers={"Content-Disposition": 'attachment; filename="product_catalogue.pptx"'}
        )


@app.post("/api/ppt-excel/extract")
async def ppt_excel_extract(file: UploadFile = File(...)):
    import base64

    from pptx import Presentation
    ext = Path(file.filename or "").suffix.lower()
    if ext not in {".pptx", ".ppt"}:
        raise HTTPException(400, "Upload a .pptx or .ppt PowerPoint file.")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        original = root / safe_name(file.filename or "presentation.pptx")
        original.write_bytes(await file.read())
        pptx_path = original
        converter = shutil.which("libreoffice") or shutil.which("soffice")
        if ext == ".ppt":
            if not converter:
                raise HTTPException(501, "Legacy .ppt conversion requires LibreOffice on the server. Save the file as .pptx and retry.")
            result = subprocess.run([converter, "--headless", "--convert-to", "pptx", "--outdir", str(root), str(original)], capture_output=True, text=True, timeout=180)
            pptx_path = root / (original.stem + ".pptx")
            if result.returncode or not pptx_path.exists():
                raise HTTPException(422, "Could not convert legacy PPT file: " + (result.stderr or result.stdout)[-300:])
        try:
            prs = Presentation(str(pptx_path))
        except Exception as exc:
            raise HTTPException(422, "PowerPoint could not be opened: " + str(exc)[:200])
        slides = []
        for si, slide in enumerate(prs.slides, start=1):
            texts, tables, images, title = [], [], [], ""
            for ix, shape in enumerate(slide.shapes):
                try:
                    if getattr(shape, "has_text_frame", False):
                        val = shape.text.strip()
                        if val:
                            texts.append(val)
                            if getattr(shape, "is_placeholder", False) and not title:
                                title = val
                    if getattr(shape, "has_table", False):
                        table = [[cell.text.strip() for cell in row.cells] for row in shape.table.rows]
                        tables.append(table)
                        texts.extend([" | ".join(row) for row in table if any(row)])
                    if getattr(shape, "shape_type", None) == 13:
                        pic = shape.image
                        sw = float(prs.slide_width) if getattr(prs, "slide_width", None) else 9144000.0
                        sh = float(prs.slide_height) if getattr(prs, "slide_height", None) else 5143500.0
                        rx = float(shape.left) / sw
                        ry = float(shape.top) / sh
                        rw = float(shape.width) / sw
                        rh = float(shape.height) / sh
                        is_top_corner = ry < 0.22 and (rx > 0.65 or rx < 0.28) and rw < 0.35 and rh < 0.25
                        is_footer = ry > 0.80 or rh < 0.025 or (rw > 0.4 and rh < 0.035)
                        is_logo = is_top_corner or is_footer
                        images.append({"id": "s" + str(si) + "i" + str(ix), "name": "slide_" + str(si) + "_image_" + str(len(images)+1) + "." + (pic.ext or "png"), "mime": pic.content_type or "image/png", "data": base64.b64encode(pic.blob).decode("ascii"), "isLogo": is_logo, "role": "logo" if is_logo else "product"})
                except Exception:
                    continue
            preview = None
            slides.append({"slideNumber":si,"sourceFile":file.filename or "presentation.pptx","title":title or (texts[0][:100] if texts else "Slide "+str(si)),"text":texts,"tables":tables,"images":images,"preview":preview})
        if not slides:
            raise HTTPException(422, "No slides were found.")
        return {"sourceFile":file.filename,"slideCount":len(slides),"slides":slides}


@app.post("/api/ppt-excel/export")
async def ppt_excel_export(payload: dict):
    import base64
    from openpyxl import Workbook, load_workbook
    from openpyxl.drawing.image import Image as XLImage
    from openpyxl.styles import Font, PatternFill, Alignment
    from openpyxl.utils import get_column_letter
    if not isinstance(payload, dict) or not isinstance(payload.get("columns"), list) or not isinstance(payload.get("rows"), list):
        raise HTTPException(400, "Invalid workbook payload.")
    columns, rows = payload["columns"], payload["rows"]
    if not columns or len(columns) > 100:
        raise HTTPException(400, "Configure between 1 and 100 columns.")
    if len(rows) > 1500:
        raise HTTPException(413, "Export up to 1,500 rows at a time. Split the presentation into smaller batches.")
    headers = [str(c.get("header") or "Column")[:200] for c in columns]
    if payload.get("include_source"):
        headers += ["Source File", "Slide Number"]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp); out = root / "PPT_to_Excel_with_Images.xlsx"; wb = Workbook(); ws = wb.active; ws.title = "PPT Extract"
        ws.append(headers); ws.freeze_panes = "A2"; ws.auto_filter.ref = "A1:" + get_column_letter(len(headers)) + str(len(rows)+1)
        for cell in ws[1]:
            cell.font = Font(bold=True, color="FFFFFF"); cell.fill = PatternFill("solid", fgColor="263D70"); cell.alignment = Alignment(vertical="center", horizontal="center", wrap_text=True)
        ws.row_dimensions[1].height = 32
        for ci, col in enumerate(columns, 1):
            ws.column_dimensions[get_column_letter(ci)].width = 22 if col.get("type") == "image" else min(42,max(15,len(headers[ci-1])+3))
        if payload.get("include_source"):
            ws.column_dimensions[get_column_letter(len(headers)-1)].width = 30
        errors = []
        for ri, row in enumerate(rows, 2):
            vals, pics = row.get("values") or {}, row.get("images") or {}
            for ci, col in enumerate(columns, 1):
                if col.get("type") == "image" and payload.get("include_images", True):
                    ws.cell(row=ri,column=ci,value="")
                    picdata = pics.get(col.get("id"))
                    if picdata and picdata.get("data"):
                        try:
                            raw = base64.b64decode(picdata["data"], validate=True)
                            imgpath = root / ("img_" + str(ri) + "_" + str(ci) + ".dat"); imgpath.write_bytes(raw)
                            pic = XLImage(str(imgpath)); scale = min(128/max(pic.width,1),88/max(pic.height,1),1)
                            pic.width=max(1,int(pic.width*scale)); pic.height=max(1,int(pic.height*scale)); pic.anchor=ws.cell(row=ri,column=ci).coordinate; ws.add_image(pic)
                            ws.row_dimensions[ri].height=max(ws.row_dimensions[ri].height or 15,70)
                        except Exception as exc:
                            errors.append("Row "+str(ri)+", "+str(col.get("header"))+": "+str(exc)[:150])
                else:
                    ws.cell(row=ri,column=ci,value=str(vals.get(col.get("id")) or "")[:32000])
            if payload.get("include_source"):
                ws.cell(row=ri,column=len(columns)+1,value=str(row.get("source_file") or "")[:500])
                ws.cell(row=ri,column=len(columns)+2,value=row.get("slide_number") or "")
        if errors:
            ew = wb.create_sheet("Processing Errors"); ew.append(["Error"])
            for e in errors: ew.append([e])
            ew.column_dimensions["A"].width=100
        wb.save(out)
        try:
            check = load_workbook(out)
            check.close()
        except Exception as exc:
            raise HTTPException(500, "Generated workbook validation failed: " + str(exc)[:180])
        return StreamingResponse(io.BytesIO(out.read_bytes()), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", headers={"Content-Disposition": 'attachment; filename="PPT_to_Excel_with_Images.xlsx"'})

try:
    import pillow_heif
    pillow_heif.register_heif_opener()
except Exception:
    pass
from PIL import ImageOps, ImageSequence

IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff",
    ".gif", ".heic", ".heif", ".avif", ".ico"
}

def is_supported_image(path: Path) -> tuple[bool, str | None]:
    suffix = path.suffix.lower()
    if suffix in IMAGE_EXTENSIONS or suffix in {".hicf"}:
        try:
            with Image.open(path) as img:
                return True, img.format
        except Exception:
            return False, None
    return False, None

def is_file_or_dir_hidden(p: Path) -> bool:
    if p.name.startswith("."):
        return True
    if os.name == "nt":
        try:
            import stat
            attrs = p.stat().st_file_attributes
            if attrs & stat.FILE_ATTRIBUTE_HIDDEN:
                return True
        except Exception:
            pass
    return False

def get_collector_target_filename(rel_path: Path, prefix_subfolders: bool = True, output_ext: str | None = None) -> str:
    parts = rel_path.parts
    if not parts:
        return ""
    filename = parts[-1]
    subfolders = parts[:-1]
    if output_ext:
        stem = Path(filename).stem
        filename = f"{stem}{output_ext}"
    if prefix_subfolders and subfolders:
        return "-".join(subfolders) + "-" + filename
    return filename

def scan_collector_files(input_dir: Path, output_dir: Path, include_subfolders: bool, include_hidden: bool):
    out_res = output_dir.resolve()
    found_files = []
    if not include_subfolders:
        for p in input_dir.iterdir():
            try:
                if p.is_file():
                    if not include_hidden and is_file_or_dir_hidden(p):
                        continue
                    if p.resolve() == out_res or out_res in p.resolve().parents:
                        continue
                    found_files.append(p)
            except Exception:
                continue
    else:
        for root, dirs, files in os.walk(input_dir):
            root_path = Path(root)
            dirs[:] = [
                d for d in dirs
                if (root_path / d).resolve() != out_res
                and (include_hidden or not is_file_or_dir_hidden(root_path / d))
            ]
            for f in files:
                fp = root_path / f
                try:
                    if not include_hidden and is_file_or_dir_hidden(fp):
                        continue
                    if fp.resolve() == out_res or out_res in fp.resolve().parents:
                        continue
                    found_files.append(fp)
                except Exception:
                    continue
    return found_files


def compress_single_image(
    src_path: Path,
    dest_path: Path,
    mode: str = "reduce",          # "reduce" | "target" | "resize"
    target_bytes: int = 200 * 1024,
    quality: int = 80,
    resize_mode: str = "original", # "original" | "custom" | "scale"
    max_width: int | None = None,
    max_height: int | None = None,
    scale_pct: int = 100,
    preserve_aspect: bool = True,
    output_fmt: str = "original",  # "original" | "jpg" | "png" | "webp"
    skip_below_target: bool = True
) -> dict:
    orig_size = src_path.stat().st_size
    if skip_below_target and target_bytes and orig_size <= target_bytes and mode == "target":
        shutil.copy2(src_path, dest_path)
        return {
            "status": "skipped",
            "reason": "already_below_target",
            "orig_size": orig_size,
            "final_size": orig_size,
            "saved_bytes": 0
        }

    try:
        with Image.open(src_path) as raw_img:
            if getattr(raw_img, "is_animated", False) and raw_img.format == "GIF":
                frames = [f.copy() for f in ImageSequence.Iterator(raw_img)]
                with tempfile.NamedTemporaryFile(suffix=".gif", delete=False) as tmp:
                    tmp_path = Path(tmp.name)
                frames[0].save(
                    tmp_path,
                    save_all=True,
                    append_images=frames[1:],
                    optimize=True,
                    duration=raw_img.info.get("duration", 100),
                    loop=raw_img.info.get("loop", 0)
                )
                final_size = tmp_path.stat().st_size
                if final_size < orig_size:
                    shutil.move(tmp_path, dest_path)
                else:
                    if tmp_path.exists():
                        tmp_path.unlink()
                    shutil.copy2(src_path, dest_path)
                    final_size = orig_size
                return {
                    "status": "compressed" if final_size < orig_size else "preserved",
                    "orig_size": orig_size,
                    "final_size": final_size,
                    "saved_bytes": max(0, orig_size - final_size)
                }

            img = ImageOps.exif_transpose(raw_img)
            icc_profile = raw_img.info.get("icc_profile")

            fmt = output_fmt.lower()
            if fmt == "original":
                detected_fmt = (raw_img.format or "JPEG").upper()
                if detected_fmt in {"JPEG", "JPG"}:
                    save_format = "JPEG"
                elif detected_fmt == "PNG":
                    save_format = "PNG"
                elif detected_fmt == "WEBP":
                    save_format = "WEBP"
                else:
                    save_format = detected_fmt
            elif fmt in {"jpg", "jpeg"}:
                save_format = "JPEG"
            elif fmt == "png":
                save_format = "PNG"
            elif fmt == "webp":
                save_format = "WEBP"
            else:
                save_format = "JPEG"

            w, h = img.size
            new_w, new_h = w, h
            if mode == "resize" or resize_mode != "original":
                if resize_mode == "scale" and 1 <= scale_pct <= 100:
                    new_w = max(1, int(w * scale_pct / 100))
                    new_h = max(1, int(h * scale_pct / 100))
                elif resize_mode == "custom" and (max_width or max_height):
                    mw = max_width or w
                    mh = max_height or h
                    if preserve_aspect:
                        ratio = min(mw / w, mh / h)
                        new_w = max(1, int(w * ratio))
                        new_h = max(1, int(h * ratio))
                    else:
                        new_w = mw
                        new_h = mh

            if (new_w, new_h) != (w, h):
                img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)

            if save_format == "JPEG":
                if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
                    rgba = img.convert("RGBA")
                    bg = Image.new("RGB", rgba.size, (255, 255, 255))
                    bg.paste(rgba, mask=rgba.getchannel("A"))
                    img = bg
                elif img.mode != "RGB":
                    img = img.convert("RGB")
            elif save_format == "PNG":
                if img.mode not in ("RGBA", "RGB", "L", "LA", "P"):
                    img = img.convert("RGBA")
            elif save_format == "WEBP":
                if img.mode not in ("RGBA", "RGB"):
                    img = img.convert("RGBA" if "A" in img.mode else "RGB")

            def encode_test(q: int, curr_img: Image.Image) -> bytes:
                buf = io.BytesIO()
                opts = {}
                if icc_profile:
                    opts["icc_profile"] = icc_profile
                if save_format in {"JPEG", "WEBP"}:
                    opts["quality"] = max(10, min(100, q))
                    opts["optimize"] = True
                elif save_format == "PNG":
                    opts["optimize"] = True
                    opts["compress_level"] = 9
                try:
                    curr_img.save(buf, format=save_format, **opts)
                except Exception:
                    curr_img.convert("RGB").save(buf, format="JPEG", quality=q, optimize=True)
                return buf.getvalue()

            best_data = None
            if mode == "target" and target_bytes > 0:
                low_q, high_q = 15, quality
                best_data = encode_test(high_q, img)
                if len(best_data) > target_bytes:
                    for _ in range(5):
                        mid_q = (low_q + high_q) // 2
                        data = encode_test(mid_q, img)
                        if len(data) <= target_bytes:
                            best_data = data
                            low_q = mid_q + 1
                        else:
                            high_q = mid_q - 1
                            best_data = data
                    curr_scale = 0.85
                    while len(best_data) > target_bytes and curr_scale >= 0.4:
                        dw = max(1, int(new_w * curr_scale))
                        dh = max(1, int(new_h * curr_scale))
                        scale_img = img.resize((dw, dh), Image.Resampling.LANCZOS)
                        data = encode_test(max(20, quality - 20), scale_img)
                        best_data = data
                        if len(best_data) <= target_bytes:
                            break
                        curr_scale -= 0.15
            else:
                best_data = encode_test(quality, img)

            if len(best_data) >= orig_size and save_format == (raw_img.format or "JPEG").upper():
                shutil.copy2(src_path, dest_path)
                final_size = orig_size
                status = "preserved"
            else:
                with tempfile.NamedTemporaryFile(delete=False) as tmp:
                    tmp.write(best_data)
                    tmp_path = Path(tmp.name)
                shutil.move(tmp_path, dest_path)
                final_size = len(best_data)
                status = "compressed"

            return {
                "status": status,
                "orig_size": orig_size,
                "final_size": final_size,
                "saved_bytes": max(0, orig_size - final_size)
            }
    except Exception as exc:
        shutil.copy2(src_path, dest_path)
        return {
            "status": "failed_or_unsupported",
            "error": str(exc),
            "orig_size": orig_size,
            "final_size": orig_size,
            "saved_bytes": 0
        }


@app.post("/api/collector/scan")
async def collector_scan(payload: dict):
    input_folder = (payload.get("input_folder") or "").strip()
    if not input_folder:
        raise HTTPException(400, "Please provide an input folder path.")
    input_path = Path(input_folder).resolve()
    if not input_path.exists() or not input_path.is_dir():
        raise HTTPException(400, f"Input folder does not exist or is not a directory: {input_folder}")

    output_folder = (payload.get("output_folder") or "").strip()
    if not output_folder or Path(output_folder).resolve() == input_path:
        output_path = (input_path / "Collected_Files").resolve()
    else:
        output_path = Path(output_folder).resolve()

    include_subfolders = payload.get("include_subfolders", True)
    include_hidden = payload.get("include_hidden", False)
    prefix_subfolders = payload.get("prefix_subfolders", True)
    duplicate_mode = payload.get("duplicate_mode", "rename")

    enable_compression = payload.get("enable_compression", False)
    comp_opts = payload.get("compression") or {}
    output_format = (comp_opts.get("output_format") or "original").lower()

    found_files = scan_collector_files(input_path, output_path, include_subfolders, include_hidden)

    used_names = set()
    items = []
    total_duplicates = 0
    total_images = 0

    for fp in found_files:
        try:
            rel = fp.relative_to(input_path)
            is_img, img_fmt = is_supported_image(fp)
            if is_img:
                total_images += 1

            output_ext = None
            if enable_compression and is_img and output_format != "original":
                output_ext = f".{output_format}"

            base_name = get_collector_target_filename(rel, prefix_subfolders, output_ext)
            stem = Path(base_name).stem
            ext = Path(base_name).suffix

            base_lower = base_name.casefold()
            if base_lower not in used_names:
                used_names.add(base_lower)
                status = "eligible"
                target_name = base_name
            else:
                total_duplicates += 1
                if duplicate_mode == "skip":
                    status = "duplicate_skipped"
                    target_name = base_name
                elif duplicate_mode == "overwrite":
                    status = "overwrite"
                    target_name = base_name
                else:
                    i = 1
                    while True:
                        cand = f"{stem} ({i}){ext}"
                        if cand.casefold() not in used_names:
                            used_names.add(cand.casefold())
                            target_name = cand
                            status = "duplicate_renamed"
                            break
                        i += 1
            file_size = 0
            try:
                file_size = fp.stat().st_size
            except Exception:
                pass
            items.append({
                "source_path": str(fp),
                "relative_path": rel.as_posix(),
                "target_filename": target_name,
                "size": file_size,
                "status": status,
                "is_image": is_img,
                "image_format": img_fmt
            })
        except Exception:
            continue

    return {
        "ok": True,
        "input_folder": str(input_path),
        "output_folder": str(output_path),
        "total_found": len(found_files),
        "total_images": total_images,
        "total_non_images": len(found_files) - total_images,
        "total_eligible": len([x for x in items if x["status"] != "duplicate_skipped"]),
        "total_duplicates": total_duplicates,
        "files": items
    }


@app.post("/api/collector/collect")
async def collector_collect(payload: dict):
    input_folder = (payload.get("input_folder") or "").strip()
    if not input_folder:
        raise HTTPException(400, "Please provide an input folder path.")
    input_path = Path(input_folder).resolve()
    if not input_path.exists() or not input_path.is_dir():
        raise HTTPException(400, f"Input folder does not exist: {input_folder}")

    output_folder = (payload.get("output_folder") or "").strip()
    if not output_folder or Path(output_folder).resolve() == input_path:
        output_path = (input_path / "Collected_Files").resolve()
    else:
        output_path = Path(output_folder).resolve()

    include_subfolders = payload.get("include_subfolders", True)
    include_hidden = payload.get("include_hidden", False)
    prefix_subfolders = payload.get("prefix_subfolders", True)
    duplicate_mode = payload.get("duplicate_mode", "rename")

    enable_compression = payload.get("enable_compression", False)
    comp_opts = payload.get("compression") or {}
    comp_mode = comp_opts.get("mode", "reduce")
    target_size_val = float(comp_opts.get("target_size", 200) or 200)
    target_unit = (comp_opts.get("target_unit") or "KB").upper()
    target_bytes = int(target_size_val * 1024 * 1024 if target_unit == "MB" else target_size_val * 1024)
    quality = int(comp_opts.get("quality", 80) or 80)
    resize_mode = comp_opts.get("resize_mode", "original")
    max_width = int(comp_opts["max_width"]) if comp_opts.get("max_width") else None
    max_height = int(comp_opts["max_height"]) if comp_opts.get("max_height") else None
    scale_pct = int(comp_opts.get("scale_pct", 100) or 100)
    preserve_aspect = comp_opts.get("preserve_aspect", True)
    output_format = (comp_opts.get("output_format") or "original").lower()
    skip_below_target = comp_opts.get("skip_below_target", True)

    try:
        output_path.mkdir(parents=True, exist_ok=True)
    except Exception as exc:
        raise HTTPException(500, f"Failed to create output folder: {str(exc)}")

    found_files = scan_collector_files(input_path, output_path, include_subfolders, include_hidden)

    used_names = set()
    copied_count = 0
    skipped_count = 0
    failed_count = 0
    errors = []

    images_compressed = 0
    images_skipped = 0
    images_unsupported = 0
    non_images_count = 0
    total_orig_bytes = 0
    total_final_bytes = 0

    for fp in found_files:
        try:
            rel = fp.relative_to(input_path)
            is_img, _ = is_supported_image(fp)
            is_image_ext = fp.suffix.lower() in IMAGE_EXTENSIONS or fp.suffix.lower() == ".hicf"

            output_ext = None
            if enable_compression and is_img and output_format != "original":
                output_ext = f".{output_format}"

            base_name = get_collector_target_filename(rel, prefix_subfolders, output_ext)
            stem = Path(base_name).stem
            ext = Path(base_name).suffix

            base_lower = base_name.casefold()
            if base_lower not in used_names:
                used_names.add(base_lower)
                target_name = base_name
            else:
                if duplicate_mode == "skip":
                    skipped_count += 1
                    continue
                elif duplicate_mode == "overwrite":
                    target_name = base_name
                else:
                    i = 1
                    while True:
                        cand = f"{stem} ({i}){ext}"
                        if cand.casefold() not in used_names:
                            used_names.add(cand.casefold())
                            target_name = cand
                            break
                        i += 1

            dest_file = output_path / target_name

            # Prevent copying onto itself
            try:
                if fp.resolve() == dest_file.resolve():
                    skipped_count += 1
                    continue
            except Exception:
                pass

            # Existing file resolution
            if dest_file.exists():
                if duplicate_mode == "skip":
                    skipped_count += 1
                    continue
                elif duplicate_mode == "rename":
                    i = 1
                    while dest_file.exists() or dest_file.name.casefold() in used_names:
                        target_name = f"{stem} ({i}){ext}"
                        dest_file = output_path / target_name
                        i += 1
                    used_names.add(dest_file.name.casefold())

            fsize = fp.stat().st_size
            total_orig_bytes += fsize

            if enable_compression and is_img:
                res = compress_single_image(
                    src_path=fp,
                    dest_path=dest_file,
                    mode=comp_mode,
                    target_bytes=target_bytes,
                    quality=quality,
                    resize_mode=resize_mode,
                    max_width=max_width,
                    max_height=max_height,
                    scale_pct=scale_pct,
                    preserve_aspect=preserve_aspect,
                    output_fmt=output_format,
                    skip_below_target=skip_below_target
                )
                total_final_bytes += res["final_size"]
                if res["status"] == "compressed":
                    images_compressed += 1
                    copied_count += 1
                elif res["status"] == "skipped":
                    images_skipped += 1
                    copied_count += 1
                elif res["status"] == "failed_or_unsupported":
                    images_unsupported += 1
                    copied_count += 1
                    errors.append({"file": str(fp), "error": res.get("error", "Unsupported image codec")})
                else:
                    copied_count += 1
            elif enable_compression and is_image_ext and not is_img:
                # File had image extension or .hicf, but could not be decoded
                shutil.copy2(fp, dest_file)
                copied_count += 1
                total_final_bytes += fsize
                images_unsupported += 1
                errors.append({"file": str(fp), "error": "Unidentifiable image format or unsupported codec (preserved original)"})
            else:
                shutil.copy2(fp, dest_file)
                copied_count += 1
                total_final_bytes += fsize
                if not is_img:
                    non_images_count += 1

        except Exception as exc:
            failed_count += 1
            errors.append({"file": str(fp), "error": str(exc)})

    saved_bytes = max(0, total_orig_bytes - total_final_bytes)
    saved_pct = round((saved_bytes / total_orig_bytes * 100), 1) if total_orig_bytes > 0 else 0

    return {
        "ok": True,
        "input_folder": str(input_path),
        "output_folder": str(output_path),
        "total": len(found_files),
        "copied": copied_count,
        "skipped": skipped_count,
        "failed": failed_count,
        "compression": {
            "enabled": enable_compression,
            "total_images": images_compressed + images_skipped + images_unsupported,
            "compressed": images_compressed,
            "skipped": images_skipped,
            "unsupported": images_unsupported,
            "non_images": non_images_count,
            "orig_bytes": total_orig_bytes,
            "final_bytes": total_final_bytes,
            "saved_bytes": saved_bytes,
            "saved_pct": saved_pct
        },
        "errors": errors
    }


@app.post("/api/collector/open-folder")
async def collector_open_folder(payload: dict):
    folder = (payload.get("folder") or "").strip()
    if not folder:
        raise HTTPException(400, "Folder path is required")
    p = Path(folder).resolve()
    if not p.exists() or not p.is_dir():
        raise HTTPException(404, f"Directory does not exist: {folder}")
    try:
        if os.name == "nt":
            try:
                os.startfile(str(p))
            except Exception:
                subprocess.Popen(["explorer", str(p)])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p)])
        return {"ok": True, "message": f"Opened {folder}"}
    except Exception as exc:
        raise HTTPException(500, f"Could not open directory: {str(exc)}")


# PDF Studio local processing router
from pdf_tools import router as pdf_tools_router
app.include_router(pdf_tools_router)

# Image Extractor Pro router
from image_extractor_routes import router as image_extractor_router
app.include_router(image_extractor_router)

# Offline LAN Auth, File Storage, Backups & Real-Time Sync routers
import auth as auth_module
from storage_service import ensure_storage_layout, router as storage_router
from backup_service import router as backup_router, start_daily_backup_scheduler, stop_daily_backup_scheduler
from lan_sync import detect_lan_ip, router as lan_sync_router
from db import check_db_health

app.include_router(auth_module.router)
app.include_router(auth_module.output_router)
app.include_router(storage_router)
app.include_router(backup_router)
app.include_router(lan_sync_router)


@app.on_event("startup")
def on_startup():
    import logging
    data_root = ensure_storage_layout()
    log_path = data_root / "Logs" / "server.log"
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        handlers=[logging.FileHandler(log_path, encoding="utf-8"), logging.StreamHandler()],
    )
    auth_module.init_db()
    start_daily_backup_scheduler()
    db_info = check_db_health()
    port = int(os.getenv("LOVENEET_PORT", "3000") or "3000")
    lan_ip = detect_lan_ip()
    logging.info("LoveneetSuite Offline LAN Server started | DB=%s (%s) | Local=http://localhost:%s | LAN=http://%s:%s | DataDir=%s",
                 db_info["backend"], "OK" if db_info["connected"] else "DOWN", port, lan_ip, port, data_root)


@app.on_event("shutdown")
def on_shutdown():
    stop_daily_backup_scheduler()


# Serve built offline React frontend directly from the central server on LAN
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

_FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if (_FRONTEND_DIST / "index.html").is_file():
    if (_FRONTEND_DIST / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=str(_FRONTEND_DIST / "assets")), name="frontend-assets")
    if (_FRONTEND_DIST / "tesseract").is_dir():
        app.mount("/tesseract", StaticFiles(directory=str(_FRONTEND_DIST / "tesseract")), name="frontend-tesseract")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        if full_path.startswith(("api/", "ws/")):
            raise HTTPException(404, "Endpoint not found.")
        candidate = (_FRONTEND_DIST / full_path).resolve()
        dist_resolved = _FRONTEND_DIST.resolve()
        if full_path and str(candidate).startswith(str(dist_resolved) + os.sep) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(
            _FRONTEND_DIST / "index.html",
            headers={"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"},
        )


# Security middleware stack (outermost first: CORS -> Auth -> Watermark -> Router)
app.add_middleware(auth_module.WatermarkMiddleware)
app.add_middleware(auth_module.AuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_origin_regex=".*" if os.getenv("ALLOW_ALL_CORS", "false").lower() == "true" else None,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
