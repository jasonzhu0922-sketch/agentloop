import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

test('Office font directories are explicit, process-scoped and cleaned; old calls preserve the host catalog', () => {
  const script = resolve(import.meta.dirname, '../skills/pptx/scripts/office/soffice.py');
  const result = execFileSync('python3', ['-c', `
import importlib.util, json, os, tempfile
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree
spec=importlib.util.spec_from_file_location('office_soffice', ${JSON.stringify(script)})
module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
with tempfile.TemporaryDirectory() as root:
    root=Path(root).resolve(); fonts=root/'字体 & fonts'; fonts.mkdir()
    inherited=root/'host.conf'; inherited.write_text('<fontconfig/>')
    captures=[]
    def launch(argv, **kwargs):
        env=kwargs['env']; config=Path(env['FONTCONFIG_FILE'])
        captures.append((argv,config,ElementTree.parse(config).getroot()))
        return 'done'
    with patch.dict(os.environ, {'FONTCONFIG_FILE':str(inherited)}), patch.object(module, '_needs_shim', return_value=False), patch.object(module.subprocess, 'run', side_effect=launch):
        assert module.run_soffice(['--headless'],font_dirs=[str(fonts)],capture_output=True)=='done'
        argv,config,tree=captures[-1]
        assert tree.find('dir').text==str(fonts)
        assert tree.find('include').text==str(inherited)
        assert any(arg.startswith('-env:UserInstallation=') for arg in argv)
        assert not config.exists()
        assert os.environ['FONTCONFIG_FILE']==str(inherited)
        module.run_soffice(['-env:UserInstallation=file:///caller/profile','--headless'])
        assert captures[-1][1]==inherited
        assert sum(arg.startswith('-env:UserInstallation=') for arg in captures[-1][0])==1
        previous=len(captures)
        try: module.run_soffice([],font_dirs=[str(root/'missing')])
        except FileNotFoundError: pass
        else: raise AssertionError('Missing fonts must fail before Office launches')
        assert len(captures)==previous
print(json.dumps({'ok':True}))
`], { encoding: 'utf8' });
  assert.equal(JSON.parse(result).ok, true);
});
