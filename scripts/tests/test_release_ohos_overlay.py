import json
import os
import sys
import tempfile
import tomllib
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import ohos


class HarmonyReleaseOverlayTests(unittest.TestCase):
    def test_bundle_name_defaults_to_official_and_accepts_local_debug_override(self):
        for env, expected in (
                ({}, ohos.DEFAULT_BUNDLE_NAME),
                ({ohos.BUNDLE_NAME_ENV: ''}, ohos.DEFAULT_BUNDLE_NAME),
                ({ohos.BUNDLE_NAME_ENV: ohos.DEFAULT_BUNDLE_NAME}, ohos.DEFAULT_BUNDLE_NAME),
                ({ohos.BUNDLE_NAME_ENV: 'com.example.bilimusic'}, 'com.example.bilimusic')):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True):
                self.assertEqual(ohos.bundle_name(), expected)

    def test_bundle_name_rejects_invalid_reserved_and_overlong_values(self):
        invalid = ('com', 'com..example', '.com.example', 'com.example.', '1com.example',
                   'com.1example', 'com.example-app', 'com.example app', 'a' * 129)
        for value in invalid:
            with self.subTest(value=value), patch.dict(os.environ, {ohos.BUNDLE_NAME_ENV: value}, clear=True):
                with self.assertRaises(RuntimeError) as raised:
                    ohos.bundle_name()
                self.assertIn(ohos.BUNDLE_NAME_ENV, str(raised.exception))
        for value in ('app.example.harmony', 'com.harmony.app', 'App.Example.Harmony'):
            with self.subTest(value=value), patch.dict(os.environ, {ohos.BUNDLE_NAME_ENV: value}, clear=True):
                with self.assertRaisesRegex(RuntimeError, 'reserved word "harmony"'):
                    ohos.bundle_name()
        for value in ('app.bilimusic.large', 'app.bilimusic.large.debug', 'app.resonance.plugin-dev-' + 'a' * 48):
            with self.subTest(value=value), patch.dict(os.environ, {ohos.BUNDLE_NAME_ENV: value}, clear=True):
                with self.assertRaisesRegex(RuntimeError, 'reserved application identifier'):
                    ohos.bundle_name()

    def test_overlay_uses_configured_bundle_name(self):
        for env, expected in (({}, ohos.DEFAULT_BUNDLE_NAME),
                              ({ohos.BUNDLE_NAME_ENV: 'com.example.bilimusic'}, 'com.example.bilimusic')):
            with self.subTest(env=env), tempfile.TemporaryDirectory() as directory:
                app = Path(directory) / 'workspace/src-tauri'
                with patch.object(ohos, 'APP', app), patch.object(ohos, 'link'), \
                        patch.dict(os.environ, env, clear=True):
                    ohos.overlay()
                config = json.loads((app / 'tauri.conf.json').read_text(encoding='utf-8'))
                self.assertEqual(config['identifier'], expected)

    def test_verify_reports_mismatched_bundle_and_env_hint(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / 'workspace/src-tauri'
            hap = app / 'gen/ohos/entry/build/default/outputs/default/entry-default-unsigned.hap'
            hap.parent.mkdir(parents=True)
            with zipfile.ZipFile(hap, 'w') as package:
                package.writestr('module.json', json.dumps({'app': {'bundleName': 'app.bilimusic.harmony'}}))
            with patch.object(ohos, 'APP', app), \
                    patch.dict(os.environ, {ohos.BUNDLE_NAME_ENV: 'com.example.bilimusic'}, clear=True):
                with self.assertRaisesRegex(RuntimeError,
                                            r"found 'app\.bilimusic\.harmony', expected 'com\.example\.bilimusic'.*BILIMUSIC_OHOS_BUNDLE_NAME"):
                    ohos.verify_hap('aarch64')

    @unittest.skipIf(sys.platform == 'win32', 'Creating symlinks needs Windows Developer Mode or elevation')
    def test_player_and_bridge_are_runtime_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / 'workspace/src-tauri'
            with patch.object(ohos, 'APP', app):
                ohos.overlay()
            manifest = tomllib.loads((app / 'Cargo.toml').read_text(encoding='utf-8'))
        target = manifest['target']['cfg(target_env = "ohos")']['dependencies']
        runtime = manifest['dependencies'] | target
        for package in ('tauri-plugin-ohos-player', 'napi-ohos', 'napi-derive-ohos', 'libc', 'tempfile'):
            self.assertIn(package, runtime)
        self.assertNotIn('dev-dependencies', manifest)
        self.assertIn('tauri-plugin-store', runtime)
