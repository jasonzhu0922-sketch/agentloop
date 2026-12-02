import base64
import hashlib
import io
import json
from pathlib import Path
import runpy
import stat
import unittest
import zipfile


SANDBOX = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'skill-sandbox' / 'server.py'))


def fixture(wrapper='', **extra):
    fields = {
        'skill.yaml': json.dumps({'id': 'office-guide', 'scripts': [], 'connectors': [], 'members': []}),
        'SKILL.md': '---\nname: office-guide\n---\n使用随包发布的办公节能制度。',
        'references/policy.md': '第一项😀关灯',
        'scripts/hidden.md': 'script directory',
        'skills/member/secret.md': 'nested Skill',
        '.hidden.md': 'hidden file',
        'image.png': b'non-text',
        **extra,
    }
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w') as archive:
        for path, contents in fields.items():
            archive.writestr(wrapper + path, contents)
    raw = output.getvalue()
    return {'skill_ename': 'office-guide', 'archive': base64.b64encode(raw).decode(),
            'sha256': hashlib.sha256(raw).hexdigest()}


class SkillSandboxTest(unittest.TestCase):
    def test_reads_root_and_wrapped_manifests_and_paginates_unicode(self):
        for wrapper in ('', 'office-guide/'):
            with self.subTest(wrapper=wrapper):
                request = fixture(wrapper)
                with SANDBOX['open_archive'](request) as archive:
                    result = SANDBOX['manual'](archive, request)
                    self.assertEqual(result['instructions'], '使用随包发布的办公节能制度。')
                    self.assertEqual(result['resources'], [{
                        'path': 'references/policy.md', 'kind': 'reference', 'size': len('第一项😀关灯'.encode()),
                    }])
                    first = SANDBOX['resource'](archive, {**request, 'path': 'references/policy.md', 'start_char': 0, 'max_chars': 4})
                    next_page = SANDBOX['resource'](archive, {**request, 'path': 'references/policy.md',
                                                             'start_char': first['next_start_char'], 'max_chars': 4})
                    self.assertEqual((first['content'], first['truncated'], first['next_start_char']), ('第一项😀', True, 4))
                    self.assertEqual((next_page['content'], next_page['eof'], next_page['next_start_char']), ('关灯', True, None))
                    for path in ('../references/policy.md', 'skill.yaml', 'skills/member/secret.md', 'scripts/hidden.md', '.hidden.md'):
                        with self.assertRaises(ValueError):
                            SANDBOX['resource'](archive, {**request, 'path': path, 'start_char': 0, 'max_chars': 4})

    def test_rejects_archive_and_governance_mismatch(self):
        request = fixture()
        with self.assertRaises(ValueError):
            SANDBOX['open_archive']({**request, 'sha256': '0' * 64})
        for extra in (
            {'references/../outside.md': 'unsafe'},
            {'skill.yaml': json.dumps({'id': 'other-skill'})},
            {'skill.yaml': json.dumps({'id': 'office-guide', 'scripts': [{'path': 'scripts/tool.py'}]})},
            {'REFERENCES/POLICY.md': 'case alias'},
        ):
            with self.subTest(extra=extra):
                request = fixture(**extra)
                with SANDBOX['open_archive'](request) as archive, self.assertRaises(ValueError):
                    SANDBOX['manual'](archive, request)

    def test_rejects_symbolic_link_entries(self):
        output = io.BytesIO()
        link = zipfile.ZipInfo('references/link.md')
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        with zipfile.ZipFile(output, 'w') as archive:
            archive.writestr(link, '/outside.txt')
        with zipfile.ZipFile(output) as archive, self.assertRaises(ValueError):
            list(SANDBOX['entries'](archive, wrapper='office-guide'))
