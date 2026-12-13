import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, call, patch, sentinel


SPEC = importlib.util.spec_from_file_location(
    'agentloop_mcp_adapter', Path(__file__).resolve().parents[1] / 'mcp-adapter' / 'server.py',
)
ADAPTER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ADAPTER)

NEW_IDENTITY = 'xagent.shared.security.run_identity'
OLD_IDENTITY = 'xagent.shared.security.connector_execution'


class McpAdapterTest(unittest.TestCase):
    def test_uses_new_run_identity_when_available(self):
        importer = Mock(return_value=sentinel.run_identity)
        with patch.object(ADAPTER, 'import_module', importer):
            self.assertIs(ADAPTER.run_identity_api(), sentinel.run_identity)
        importer.assert_called_once_with(NEW_IDENTITY)

    def test_uses_older_identity_only_when_new_module_is_absent(self):
        importer = Mock(side_effect=[ModuleNotFoundError(name=NEW_IDENTITY), sentinel.connector_execution])
        with patch.object(ADAPTER, 'import_module', importer):
            self.assertIs(ADAPTER.run_identity_api(), sentinel.connector_execution)
        self.assertEqual(importer.call_args_list, [call(NEW_IDENTITY), call(OLD_IDENTITY)])

    def test_fails_closed_when_new_module_has_missing_dependencies(self):
        error = ModuleNotFoundError(name='xagent.shared.security.admission_scope')
        importer = Mock(side_effect=error)
        with patch.object(ADAPTER, 'import_module', importer), self.assertRaises(ModuleNotFoundError) as caught:
            ADAPTER.run_identity_api()
        self.assertIs(caught.exception, error)
        importer.assert_called_once_with(NEW_IDENTITY)


if __name__ == '__main__':
    unittest.main()
