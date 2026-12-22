"""Offline regressions for the bundled PDF page workflow (no model/service)."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from pypdf import PdfReader, PdfWriter
from pypdf.generic import (ArrayObject, DecodedStreamObject, DictionaryObject,
                          FloatObject, NameObject, NumberObject, TextStringObject)

SCRIPT = Path(__file__).resolve().parents[1] / 'skills/pdf/scripts/transform_pages.py'
spec = importlib.util.spec_from_file_location('pdf_transform', SCRIPT)
transformer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transformer)
METRICS = []


def fixture(path, count=14, image_only=False):
    writer = PdfWriter()
    for index in range(count):
        page = writer.add_blank_page(width=400 + index, height=600 + index)
        page.rotate(90 * (index % 4))
        page.cropbox.upper_right = (390 + index, 590 + index)
        resources = DictionaryObject()
        if image_only:
            image = DecodedStreamObject()
            image.set_data(bytes([index * 10 % 256, 100, 200]))
            image.update({NameObject('/Type'): NameObject('/XObject'), NameObject('/Subtype'): NameObject('/Image'),
                          NameObject('/Width'): NumberObject(1), NameObject('/Height'): NumberObject(1),
                          NameObject('/ColorSpace'): NameObject('/DeviceRGB'), NameObject('/BitsPerComponent'): NumberObject(8)})
            resources[NameObject('/XObject')] = DictionaryObject({NameObject('/Im0'): writer._add_object(image)})
            content = b'q 100 0 0 100 0 0 cm /Im0 Do Q'
        else:
            font = DictionaryObject({NameObject('/Type'): NameObject('/Font'), NameObject('/Subtype'): NameObject('/Type1'),
                                     NameObject('/BaseFont'): NameObject('/Helvetica')})
            resources[NameObject('/Font')] = DictionaryObject({NameObject('/F1'): writer._add_object(font)})
            content = f'BT /F1 12 Tf 20 40 Td (Page-{index + 1}) Tj ET'.encode()
        stream = DecodedStreamObject()
        stream.set_data(content)
        page[NameObject('/Contents')] = writer._add_object(stream)
        page[NameObject('/Resources')] = resources
        annotation = DictionaryObject({NameObject('/Type'): NameObject('/Annot'), NameObject('/Subtype'): NameObject('/Text'),
                                        NameObject('/Rect'): ArrayObject([FloatObject(x) for x in [1, 2, 30, 40]]),
                                        NameObject('/Contents'): TextStringObject(f'note-{index}')})
        page[NameObject('/Annots')] = ArrayObject([writer._add_object(annotation)])
    with path.open('wb') as output:
        writer.write(output)
    return hashlib.sha256(path.read_bytes()).hexdigest()


class PageWorkflow(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='pdf-page-workflow-')
        self.root = Path(self.temp.name)
        self.input = self.root / 'source.pdf'
        self.hash = fixture(self.input)
        self.parts = [self.root / 'part1.pdf', self.root / 'part2.pdf']

    def tearDown(self):
        self.temp.cleanup()

    def split_args(self):
        return ['split', '--input', str(self.input), '--sha256', self.hash, '--outputs', *map(str, self.parts)]

    def invoke(self, args, error=None, python_flags=()):
        import time
        start = time.perf_counter()
        result = subprocess.run([sys.executable, *python_flags, str(SCRIPT), *args], capture_output=True, text=True)
        elapsed = (time.perf_counter() - start) * 1000
        receipt = json.loads(result.stderr.splitlines()[-1] if error else result.stdout)
        self.assertEqual(result.returncode, 1 if error else 0, result.stderr)
        self.assertEqual(receipt['status'], 'failed' if error else 'succeeded')
        if error:
            self.assertEqual(receipt['code'], error)
            self.assertEqual(result.stdout, '')
        METRICS.append({'case': self.id().split('.')[-1], 'processingCalls': 1,
                        'wallMs': round(elapsed, 3), 'receiptMs': receipt['durationMs'],
                        'status': receipt['status'], 'code': receipt.get('code')})
        return receipt

    def test_split_even(self):
        receipt = self.invoke(self.split_args())
        self.assertEqual([o['pages'] for o in receipt['outputs']], [7, 7])
        self.assertEqual([o['sourceRanges'] for o in receipt['outputs']],
                         [[{'inputIndex': 0, 'firstPage': 1, 'lastPage': 7}],
                          [{'inputIndex': 0, 'firstPage': 8, 'lastPage': 14}]])
        pages = [p for path in self.parts for p in PdfReader(path).pages]
        self.assertEqual([p.extract_text() for p in pages], [f'Page-{i}' for i in range(1, 15)])
        for index, page in enumerate(pages):
            self.assertEqual(float(page.mediabox.width), 400 + index)
            self.assertEqual(page.rotation, 90 * (index % 4))
            self.assertEqual(page['/Annots'][0].get_object()['/Contents'], f'note-{index}')
        for output in receipt['outputs']:
            self.assertEqual(output['sha256'], hashlib.sha256(Path(output['path']).read_bytes()).hexdigest())

    def test_split_odd(self):
        self.hash = fixture(self.input, 15)
        receipt = self.invoke(self.split_args())
        self.assertEqual([o['pages'] for o in receipt['outputs']], [8, 7])
        self.assertEqual(PdfReader(self.parts[1]).pages[0].extract_text(), 'Page-9')

    def test_merge_selected_order(self):
        a, b = self.root / 'z.pdf', self.root / 'a.pdf'
        hashes = [fixture(a, 3), fixture(b, 2)]
        output = self.root / 'merged.pdf'
        receipt = self.invoke(['merge', '--inputs', str(a), str(b), '--sha256', *hashes, '--output', str(output)])
        self.assertEqual(receipt['outputs'][0]['pages'], 5)
        self.assertEqual([p.extract_text() for p in PdfReader(output).pages],
                         ['Page-1', 'Page-2', 'Page-3', 'Page-1', 'Page-2'])

    def test_image_only_split_roundtrip_and_tamper(self):
        self.hash = fixture(self.input, 4, image_only=True)
        self.invoke(self.split_args())
        original = PdfReader(self.input)
        merged = self.root / 'merged.pdf'
        self.invoke(['merge', '--inputs', *map(str, self.parts), '--sha256',
                     *[hashlib.sha256(p.read_bytes()).hexdigest() for p in self.parts], '--output', str(merged)])
        result = PdfReader(merged)
        images = lambda reader: [p['/Resources']['/XObject']['/Im0'].get_object().get_data() for p in reader.pages]
        self.assertEqual(images(original), images(result))
        self.assertTrue(all(p.extract_text() == '' for p in result.pages))
        signatures = [transformer.page_signature(p) for p in original.pages]
        writer = PdfWriter()
        for p in reversed(original.pages): writer.add_page(p)
        buffer = io.BytesIO(); writer.write(buffer)
        with self.assertRaisesRegex(transformer.TransformError, 'Output page count, order'):
            transformer.verify_output(buffer.getvalue(), signatures, PdfReader)
        # Resource bytes must be checked even if content streams remain identical.
        result.pages[0]['/Resources']['/XObject']['/Im0'].get_object().set_data(b'bad')
        self.assertNotEqual(transformer.page_signature(result.pages[0]), signatures[0])

    def test_missing_input(self):
        self.input.unlink()
        self.invoke(self.split_args(), 'input_missing')
        self.assertTrue(all(not p.exists() for p in self.parts))

    def test_missing_merge_member(self):
        output = self.root / 'merged.pdf'
        self.invoke(['merge', '--inputs', str(self.input), str(self.root / 'missing.pdf'), '--sha256', self.hash, self.hash,
                     '--output', str(output)], 'input_missing')
        self.assertFalse(output.exists())

    def test_changed_version(self):
        self.input.write_bytes(self.input.read_bytes() + b'\nchanged')
        self.invoke(self.split_args(), 'input_version_changed')
        self.assertTrue(all(not p.exists() for p in self.parts))

    def test_missing_dependency(self):
        self.invoke(self.split_args(), 'dependency_missing', python_flags=['-S'])
        self.assertTrue(all(not p.exists() for p in self.parts))

    def test_invalid_pdf(self):
        self.input.write_bytes(b'not a PDF')
        self.hash = hashlib.sha256(self.input.read_bytes()).hexdigest()
        self.invoke(self.split_args(), 'invalid_pdf')
        self.assertTrue(all(not p.exists() for p in self.parts))

    def test_too_many_parts(self):
        self.hash = fixture(self.input, 1)
        self.invoke(self.split_args(), 'invalid_arguments')
        self.assertTrue(all(not p.exists() for p in self.parts))

    def test_existing_output_preserved(self):
        self.parts[1].write_bytes(b'previous')
        self.invoke(self.split_args(), 'output_exists')
        self.assertFalse(self.parts[0].exists())
        self.assertEqual(self.parts[1].read_bytes(), b'previous')

    def test_output_input_alias_rejected(self):
        self.parts[1] = self.input
        self.invoke(self.split_args(), 'invalid_arguments')
        self.assertEqual(hashlib.sha256(self.input.read_bytes()).hexdigest(), self.hash)

    def test_encrypted_input(self):
        writer = PdfWriter(); writer.add_blank_page(100, 100); writer.encrypt('test-password')
        with self.input.open('wb') as output: writer.write(output)
        self.hash = hashlib.sha256(self.input.read_bytes()).hexdigest()
        self.invoke(self.split_args(), 'encrypted_input')
        self.assertTrue(all(not p.exists() for p in self.parts))

    def test_permission_denied(self):
        self.input.chmod(0)
        try:
            self.invoke(self.split_args(), 'permission_denied')
            self.assertTrue(all(not p.exists() for p in self.parts))
        finally:
            self.input.chmod(0o600)

    def test_write_failure_removes_only_new_outputs(self):
        blocked_parent = self.root / 'not-a-directory'
        blocked_parent.write_bytes(b'keep-existing')
        self.parts[1] = blocked_parent / 'part2.pdf'
        self.invoke(self.split_args(), 'output_exists')
        self.assertFalse(self.parts[0].exists())
        self.assertEqual(blocked_parent.read_bytes(), b'keep-existing')

    def test_invalid_arguments(self):
        self.invoke(['merge', '--inputs', str(self.input), str(self.input), '--sha256', self.hash,
                     '--output', str(self.root / 'merged.pdf')], 'invalid_arguments')


if __name__ == '__main__':
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(PageWorkflow)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    print(json.dumps({'tests': result.testsRun, 'passed': result.wasSuccessful(), 'measurements': METRICS}))
    sys.exit(0 if result.wasSuccessful() else 1)
