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

    @staticmethod
    def _assert_manifest_features_valid(manifest):
        features = manifest.get('features', {})
        available_deps = set()
        optional_deps = set()
        dep_tables = [manifest.get('dependencies', {}), manifest.get('build-dependencies', {})]
        for target in manifest.get('target', {}).values():
            dep_tables.append(target.get('dependencies', {}))
            dep_tables.append(target.get('build-dependencies', {}))
        for table in dep_tables:
            for name, spec in table.items():
                available_deps.add(name)
                if isinstance(spec, dict) and spec.get('optional'):
                    optional_deps.add(name)
        available_features = set(features)
        for feature, entries in features.items():
            for entry in entries:
                if entry.startswith('dep:'):
                    if entry[4:] not in optional_deps:
                        raise AssertionError(f'feature {feature!r} references missing optional dep {entry!r}')
                elif '/' in entry:
                    prefix = entry.split('/', 1)[0]
                    if prefix.endswith('?'):
                        base = prefix[:-1]
                        if base not in optional_deps:
                            raise AssertionError(f'feature {feature!r} references missing or non-optional target {entry!r}')
                    elif prefix not in available_deps:
                        raise AssertionError(f'feature {feature!r} references missing dependency {entry!r}')
                elif entry not in available_features and entry not in optional_deps:
                    raise AssertionError(f'feature {feature!r} references unknown feature {entry!r}')

    def test_overlay_neutralizes_target_only_feature_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / 'workspace/src-tauri'
            with patch.object(ohos, 'APP', app), patch.object(ohos, 'link'):
                ohos.overlay()
            manifest = tomllib.loads((app / 'Cargo.toml').read_text(encoding='utf-8'))
        self.assertIn('endpoint-lab', manifest['features'])
        self.assertEqual(manifest['features']['endpoint-lab'], [])
        self.assertEqual(manifest['features']['plugin-testbed'], ['axum/ws'])
        self._assert_manifest_features_valid(manifest)

    def test_render_overlay_manifest_sanitizes_single_and_multiline_feature_entries(self):
        sample = '''[package]
name = "sample"
version = "0.1.0"

[features]
default = ["kept-flag"]
kept-flag = []
cpal = ["dep:cpal"]
endpoint-lab = ["dep:cpal", "dep:symphonia", "cpal/jack", "cpal?/asio", "kept-flag"]
  multiline-feature = [
  # [bracketed comment]
  "dep:kept-opt",
  "dep:stripped-opt",
  "stripped-dep/foo",
  "missing?/feat",
  "stripped-opt?/bar",
  "axum/ws",
  "axum?/ws",
  "kept-opt?/baz",
]
"quoted.feature" = ["dep:stripped-opt", "kept-flag"]

[dependencies]
axum = "0.8"
kept-opt = { version = "1", optional = true }

[target.'cfg(target_os = "linux")'.dependencies]
rquickjs = { version = "0.15.0", features = ["bindgen"] }
image = { version = "0.25", default-features = false, features = ["jpeg", "png", "webp"] }
percent-encoding = "2"
libc = "0.2"
cpal = { version = "0.17.3", optional = true }
symphonia = { version = "0.5.5", optional = true }
stripped-opt = { version = "1", optional = true }
stripped-dep = "1"

[profile.release]
strip = true
'''
        rendered = ohos.render_overlay_manifest(sample, root=Path('/repo'), sources=Path('/sources'))
        manifest = tomllib.loads(rendered)
        self.assertEqual(manifest['features']['cpal'], [])
        self.assertEqual(manifest['features']['endpoint-lab'], ['kept-flag'])
        self.assertEqual(manifest['features']['multiline-feature'], ['dep:kept-opt', 'axum/ws', 'kept-opt?/baz'])
        self.assertEqual(manifest['features']['quoted.feature'], ['kept-flag'])
        self._assert_manifest_features_valid(manifest)

    def test_prepare_hap_rewrites_shuffle_imports_for_all_player_ets_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base = root / 'artifacts/ohos'
            sources = base / 'sources'
            app = base / 'workspace/src-tauri'
            project = app / 'gen/ohos'
            for path in (
                sources / 'ability/package',
                sources / 'ability/native_ability/src/main/ets',
                sources / 'ability/native_ability/src/main/resources',
                project / 'AppScope/resources/base/media',
                project / 'entry/src/main/resources/base/media',
                project / 'entry/src/main/ets/entryability',
            ):
                path.mkdir(parents=True, exist_ok=True)
            studio = root / 'deveco'
            sdk = root / 'sdk/openharmony'
            (sdk / 'native').mkdir(parents=True, exist_ok=True)
            (sdk / 'native/oh-uni-package.json').write_text(
                json.dumps({'apiVersion': '20', 'platformVersion': '6.0.0'}),
                encoding='utf-8',
            )
            fake_env = {'DEVECO_HOME': str(studio), 'OHOS_HOME': str(sdk)}
            with patch.object(ohos, 'BASE', base), \
                    patch.object(ohos, 'SOURCES', sources), \
                    patch.object(ohos, 'APP', app), \
                    patch.object(ohos, 'sdk_env', return_value=(fake_env, 'aarch64-unknown-linux-ohos')), \
                    patch.object(ohos, 'run'):
                ohos.prepare_hap()
            ets = project / 'entry/src/main/ets/entryability'
            expected_player_ets = {p.name for p in (ohos.ROOT / 'native/ohos-player/ohos').glob('*.ets')}
            self.assertEqual(set(ohos.OHOS_PLAYER_ETS_FILES), expected_player_ets)
            self.assertTrue((ets / 'Shuffle.ets').is_file())
            for name in ('PlayerPlugin.ets', 'NativeQueue.ets'):
                staged = (ets / name).read_text(encoding='utf-8')
                self.assertIn("'./Shuffle'", staged, f'{name} must import ./Shuffle after prepare_hap()')
                self.assertNotIn('../../../src/domain/shuffle', staged)
            for staged_file in ets.glob('*.ets'):
                content = staged_file.read_text(encoding='utf-8')
                self.assertNotIn('../../../src/domain/shuffle', content,
                                 f'{staged_file.name} retained unrewritten shuffle import')
