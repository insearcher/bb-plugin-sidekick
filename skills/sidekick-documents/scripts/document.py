"""One bounded stream in, one stream out. No paths or links from the caller."""
import base64
import io
import json
import resource
import sys
import zipfile
import xml.etree.ElementTree as ET

resource.setrlimit(resource.RLIMIT_AS, (768 << 20, 768 << 20))
resource.setrlimit(resource.RLIMIT_CPU, (12, 14))
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

MAX_TEXT = 64000
MAX_FILE = 20 * 1024 * 1024


def read_pdf(data):
    import pypdfium2 as pdf

    with pdf.PdfDocument(data) as doc:
        parts, images, count, omitted = [], [], 0, False
        for number in range(min(len(doc), 100)):
            if count >= MAX_TEXT:
                omitted = True
                break
            page = doc[number]
            try:
                content = page.get_textpage().get_text_bounded().strip()
                label = f"Page {number + 1}"
                if not content:
                    if len(images) >= 6:
                        omitted = True
                        break
                    scale = min(2, 1350 / max(page.get_size()))
                    output = io.BytesIO()
                    page.render(scale=scale).to_pil().convert("RGB").save(
                        output, format="JPEG", quality=86
                    )
                    images.append(base64.b64encode(output.getvalue()).decode("ascii"))
                    content = f"[picture {len(images)}]"
                parts.append(label + "\n" + content)
                count += len(parts[-1])
            finally:
                page.close()
        if omitted or len(doc) > 100:
            parts.insert(0, f"[Only a part of the document is shown. Pages in total: {len(doc)}.]")
        return "\n\n".join(parts), images


def office(data):
    # Parse only the text-bearing parts. Never extract files or follow relationships.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        remaining = 16 << 20
        if len(archive.infolist()) > 3000:
            raise ValueError()
        def xml(path):
            nonlocal remaining
            info = archive.getinfo(path)
            if info.file_size > remaining:
                raise ValueError()
            chunk = archive.read(info)
            remaining -= len(chunk)
            if b"<!DOCTYPE" in chunk.upper() or b"<!ENTITY" in chunk.upper() or b"\0" in chunk:
                raise ValueError()
            return ET.fromstring(chunk)

        def literal(node):
            return "".join(t.text or "" for t in node.iterfind(".//{*}t"))

        if "word/document.xml" in archive.namelist():
            root = xml("word/document.xml")
            lines = []
            for block in root.find("{*}body"):
                tag = block.tag.split("}")[-1]
                if tag == "p":
                    lines.append(literal(block))
                elif tag == "tbl":
                    for row in block.findall("{*}tr"):
                        lines.append("\t".join(literal(c) for c in row.findall("{*}tc")))
            return "\n".join(lines)
        if "xl/workbook.xml" in archive.namelist():
            strings = []
            if "xl/sharedStrings.xml" in archive.namelist():
                strings = [literal(s) for s in xml("xl/sharedStrings.xml").findall("{*}si")]
            lines = ["Cells of the file. Formulas were not recalculated."]
            for sheet in sorted(p for p in archive.namelist()
                                if p.startswith("xl/worksheets/sheet") and p.endswith(".xml")):
                lines.append("Sheet " + sheet.split("/")[-1][:-4])
                for row in xml(sheet).iterfind(".//{*}row"):
                    values = []
                    for cell in row.findall("{*}c"):
                        value = cell.findtext("{*}v", "")
                        if cell.get("t") == "s":
                            value = strings[int(value)]
                        elif cell.get("t") == "inlineStr":
                            value = literal(cell)
                        elif not value and cell.find("{*}f") is not None:
                            value = "[no calculated value]"
                        values.append(cell.get("r","") + " " + value)
                    lines.append("\t".join(values))
            if len(lines) > 2:
                return "\n".join(lines)
        raise ValueError()


def render_pdf(text):
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.pdfgen.canvas import Canvas
    from reportlab.lib.utils import simpleSplit

    for font in ["DejaVuSans", "DejaVuSans-Bold"]:
        pdfmetrics.registerFont(TTFont(font, "/usr/share/fonts/truetype/dejavu/" + font + ".ttf"))
    output = io.BytesIO()
    doc = Canvas(output, pagesize=A4, pageCompression=1)
    doc.setTitle("Document")
    width, height = A4
    y = height - 50
    for line in text.splitlines():
        heading = line.startswith(("# ", "## ", "### "))
        size = 15 if heading else 11
        font = "DejaVuSans-Bold" if heading else "DejaVuSans"
        value = (line.lstrip("# ").strip() if heading else line).expandtabs(4)
        for part in simpleSplit(value, font, size, width - 96) or [""]:
            while True:
                if y < 54:
                    doc.showPage()
                    y = height - 50
                end = len(part)
                if end > 24:
                    end = 0
                    length = 0
                    for char in part:
                        length += pdfmetrics.stringWidth(char, font, size)
                        if length > width - 96:
                            break
                        end += 1
                doc.setFont(font, size)
                doc.drawString(48, y, part[:end])
                y -= size + 6
                part = part[end:]
                if not part:
                    break
        if heading:
            y -= 3
    doc.save()
    return output.getvalue()


def avatar(data):
    from PIL import Image, ImageOps

    if not (data.startswith(b"\x89PNG\r\n\x1a\n") and data.endswith(b"IEND\xae\x42\x60\x82")
            or data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9")):
        raise ValueError()
    formats = ("PNG", "JPEG")
    with Image.open(io.BytesIO(data), formats=formats) as source:
        if source.width * source.height > 16_777_216 or getattr(source, "n_frames", 1) != 1:
            raise ValueError()
        source.verify()
    with Image.open(io.BytesIO(data), formats=formats) as source:
        # Decode the entire frame and strip all metadata before review.
        image = ImageOps.exif_transpose(source).convert("RGBA")
        square = ImageOps.fit(image, (640, 640), Image.Resampling.LANCZOS)
        clean = Image.new("RGB", square.size, "white")
        clean.paste(square, mask=square.getchannel("A"))
        output = io.BytesIO()
        clean.save(output, "JPEG", quality=94, subsampling=0)
        return output.getvalue()


if __name__ == "__main__":
    data = sys.stdin.buffer.read(MAX_FILE + 1)
    if not data or len(data) > MAX_FILE:
        raise ValueError()
    mode = sys.argv[1]
    if mode == "avatar":
        sys.stdout.buffer.write(avatar(data))
    elif mode == "render":
        text = data.decode("utf-8")
        if len(text) > MAX_TEXT:
            raise ValueError()
        sys.stdout.buffer.write(render_pdf(text))
    else:
        images = []
        if mode == "pdf" and data.startswith(b"%PDF-"):
            text, images = read_pdf(data)
        elif mode == "office" and data.startswith(b"PK\x03\x04"):
            text = office(data)
        else:
            raise ValueError()
        if len(text) > MAX_TEXT:
            text = text[:MAX_TEXT] + "\n[The text of the document is cut.]"
        print(json.dumps({"text": text.strip(), "images": images}, ensure_ascii=False))
