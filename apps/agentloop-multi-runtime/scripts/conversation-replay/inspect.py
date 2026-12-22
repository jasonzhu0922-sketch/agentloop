"""Independent artifact checks. Python stdlib plus existing qpdf/pdftoppm commands."""
import collections
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile

# Consume a complete CSS string or URL before looking for another reference.
# A quoted data URL can itself contain parentheses, quotes and CSS functions.
_CSS_STRING = r"""(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')"""
_CSS_TOKEN = re.compile(
    r"/\*.*?(?:\*/|\Z)|(?P<imports>@import\b)|"
    r"(?<![\w-])url\(\s*(?P<url>" + _CSS_STRING + r"""|(?:\\.|[^\\()'"\s])*)\s*\)|"""
    + _CSS_STRING, re.I | re.S)


def css_resources(css):
    for token in _CSS_TOKEN.finditer(css):
        if token['imports']:
            yield '@import'
        elif token['url']:
            url = token['url']
            if url[0] in ('"', "'"):
                url = url[1:-1]
            if not url.strip().lower().startswith(('data:', '#')):
                yield url


class Html(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines, self.external, self.hidden = [], [], 0
        self.buffer, self.styles = [], []
        self.in_style = False
    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ('script', 'style'):
            self.hidden += 1
        if tag == 'style':
            self.in_style = True
        if tag in ('p', 'div', 'tr', 'h1', 'h2', 'h3', 'li', 'section') and not self.hidden:
            self.flush()
        for key in ('src', 'srcset', 'poster', 'data'):
            if key in a and tag in ('script', 'img', 'iframe', 'video', 'audio', 'source', 'object', 'embed'):
                if not a[key].startswith(('data:', '#')):
                    self.external.append(a[key])
        if tag == 'link' and a.get('href') and a.get('rel') in ('stylesheet', 'preload', 'modulepreload', 'icon'):
            if not a['href'].startswith(('data:', '#')):
                self.external.append(a['href'])
        if a.get('style'):
            self.styles.append(a['style'])
    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self.hidden = max(0, self.hidden - 1)
        if tag == 'style':
            self.in_style = False
        if tag in ('p', 'div', 'tr', 'h1', 'h2', 'h3', 'li', 'section') and not self.hidden:
            self.flush()
    def handle_data(self, data):
        if self.in_style:
            self.styles.append(data)
        if not self.hidden:
            self.buffer.append(data)
    def flush(self):
        text = ' '.join(' '.join(self.buffer).split())
        if text:
            self.lines.append(text)
        self.buffer = []
    def result(self):
        self.flush()
        for css in self.styles:
            self.external.extend(css_resources(css))
        return {'text': '\n'.join(self.lines), 'paragraphs': self.lines, 'externalResources': self.external}

def office(path, kind):
    with zipfile.ZipFile(path) as z:
        bad = z.testzip()
        if bad:
            raise ValueError('ZIP CRC error: ' + bad)
        names = set(z.namelist())
        if '[Content_Types].xml' not in names or '_rels/.rels' not in names:
            raise ValueError('Missing OOXML package relationships')
        if kind == 'docx':
            root = ET.fromstring(z.read('word/document.xml'))
            ns = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
            ps = [''.join(p.itertext()) for p in root.findall('.//w:p', ns)]
            rows = [' | '.join(''.join(c.itertext()) for c in r.findall('w:tc', ns)) for r in root.findall('.//w:tr', ns)]
            return {'text': '\n'.join(ps), 'paragraphs': ps, 'tableRows': rows}
        slides = sorted((n for n in names if re.fullmatch(r'ppt/slides/slide\d+\.xml', n)), key=lambda n: int(re.search(r'(\d+)\.xml', n).group(1)))
        if not slides:
            raise ValueError('PPTX has no slides')
        paragraphs = []
        for slide in slides:
            tree = ET.fromstring(z.read(slide))
            texts = [n.text or '' for n in tree.iter('{http://schemas.openxmlformats.org/drawingml/2006/main}t')]
            paragraphs.append(' '.join(texts))
        return {'slideCount': len(slides), 'text': '\n'.join(paragraphs), 'paragraphs': paragraphs}

def spreadsheet(path):
    ns = {'x': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
    with zipfile.ZipFile(path) as z:
        ss = [''.join(n.itertext()) for n in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('x:si', ns)] if 'xl/sharedStrings.xml' in z.namelist() else []
        rows = []
        for r in ET.fromstring(z.read('xl/worksheets/sheet1.xml')).findall('.//x:row', ns):
            row = {}
            for c in r.findall('x:c', ns):
                v = c.find('x:v', ns)
                value = v.text if v is not None else ''
                if c.get('t') == 's' and value:
                    value = ss[int(value)]
                elif c.get('t') == 'inlineStr':
                    value = ''.join(c.find('x:is', ns).itertext())
                row[re.sub(r'\d+', '', c.get('r'))] = value
            rows.append(row)
    # This fixture owns the column semantics; no kernel domain logic is changed.
    if [rows[0].get(c) for c in 'ABCDEFG'] != ['姓名', '工号', '所属小组', '绩效月份', '自评总分', '考评结果（最终得分）', '绩效等级']:
        raise ValueError('Performance workbook column contract changed')
    data = [r for r in rows[1:] if r.get('A')]
    groups = collections.defaultdict(list)
    for r in data:
        groups[r['C']].append(r)
    return {'records': len(data), 'people': len({r['B'] for r in data}), 'validScores': sum(bool(r.get('F')) for r in data),
            'mean': statistics.mean(float(r['F']) for r in data if r.get('F')),
            'groups': {g: {'records': len(rs), 'mean': statistics.mean(float(r['F']) for r in rs if r.get('F'))} for g, rs in groups.items()}}

def pdf(path, dpi):
    count = int(subprocess.check_output(['qpdf', '--show-npages', str(path)], timeout=30, stderr=subprocess.PIPE))
    hashes = []
    for page in range(1, count + 1):
        png = subprocess.check_output(['pdftoppm', '-r', str(dpi), '-f', str(page), '-l', str(page), '-singlefile', '-png', str(path)], timeout=60, stderr=subprocess.PIPE)
        if not png.startswith(b'\x89PNG'):
            raise ValueError('PDF page render did not produce PNG')
        hashes.append(hashlib.sha256(png).hexdigest())
    return {'pageCount': count, 'pageHashes': hashes, 'renderDpi': dpi}

def inspect(request):
    kind = request['kind']
    if kind == 'preflight':
        missing = [x for x in ('qpdf', 'pdftoppm') if not shutil.which(x)]
        if missing:
            raise ValueError('Missing validation commands: ' + ', '.join(missing))
        return {'ready': True}
    path = Path(request['path'])
    if kind in ('docx', 'pptx'):
        return office(path, kind)
    if kind == 'html':
        parser = Html()
        parser.feed(path.read_text(encoding='utf-8'))
        return parser.result()
    if kind == 'svg':
        root = ET.parse(path).getroot()
        if root.tag != '{http://www.w3.org/2000/svg}svg':
            raise ValueError('Not SVG')
        return {'text': ' '.join(root.itertext())}
    if kind == 'xlsx':
        return spreadsheet(path)
    if kind == 'pdf':
        return pdf(path, request.get('dpi', 50))
    raise ValueError('Unknown inspector kind: ' + kind)

if __name__ == '__main__':
    try:
        print(json.dumps(inspect(json.load(sys.stdin)), ensure_ascii=False))
    except Exception as error:
        print(json.dumps({'error': str(error)}, ensure_ascii=False))
        sys.exit(1)
