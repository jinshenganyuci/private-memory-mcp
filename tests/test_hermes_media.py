"""Offline regression coverage for the Hermes private-memory media bridge."""

import base64
from datetime import datetime, timedelta
from email.message import Message
from hashlib import sha256
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from clients.private_memory_hermes import bridge


PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nJ8AAAAASUVORK5CYII="
)
HOST = "https://private-memory.example.invalid:18849"
TOKEN = "synthetic-media-fixture-token"
SELECT_FIRST = {"numbers": [1]}


def config(**changes):
    return {
        "mcp_servers": {
            "private_memory": {
                "url": HOST + "/mcp",
                "headers": {"Authorization": "Bearer ${PRIVATE_MEMORY_TOKEN}"},
                **changes,
            },
        },
    }


def event(message_id, files=(), *, when=None, allow_control=True, platform="wechat_native"):
    return SimpleNamespace(
        message_id=message_id,
        timestamp=when or datetime.now(),
        media_urls=[str(path) for path, _, _ in files],
        media_types=[mime for _, mime, _ in files],
        media_filenames=[name for _, _, name in files],
        source=SimpleNamespace(platform=SimpleNamespace(value=platform)),
        message_type=SimpleNamespace(value="photo" if files else "text"),
        allow_gateway_control=allow_control,
        text="记一下",
        is_command=lambda: False,
    )


class BridgeConfigTests(unittest.TestCase):
    def test_trusted_mcp_address_and_environment_token(self):
        self.assertEqual(
            bridge._resolve_config(config(), {"PRIVATE_MEMORY_TOKEN": TOKEN}),
            (HOST + "/mcp/uploads", TOKEN, True),
        )
        with TemporaryDirectory() as directory:
            cert = Path(directory).resolve() / "vault.crt"
            cert.write_text("PEM placeholder for configuration lookup only", encoding="utf-8")
            override = config(
                headers={"Authorization": "Bearer " + TOKEN},
                ssl_verify=str(cert),
            )
            self.assertEqual(
                bridge._resolve_config(override, {}),
                (HOST + "/mcp/uploads", TOKEN, str(cert)),
            )

    def test_rejects_weakened_or_missing_connection_parameters(self):
        overrides = [
            {"url": "http://private-memory.example.invalid/mcp"},
            {"url": "https://user:pass@private-memory.example.invalid/mcp"},
            {"url": HOST + "/different"},
            {"url": HOST + "/mcp?redirect=1"},
            {"ssl_verify": False},
            {"enabled": False},
            {"headers": {"Authorization": "Basic ZmFrZQ=="}},
            {"headers": {"Authorization": "Bearer a\nb"}},
        ]
        for override in overrides:
            with self.subTest(override=override), self.assertRaises(ValueError):
                bridge._resolve_config(config(**override), {"PRIVATE_MEMORY_TOKEN": TOKEN})
        with self.assertRaises(ValueError):
            bridge._resolve_config(config(), {})


class BridgePhotoTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()

    def photo(self, location, payload=PNG):
        path = self.home / location
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
        path.chmod(0o600)
        return path

    def test_preserves_native_wechat_original_and_filename(self):
        filename = "wn_" + "a" * 24 + "_test1234.png"
        for cache in ("cache/images", "image_cache"):
            with self.subTest(cache=cache):
                photo = self.photo(f"{cache}/{filename}")
                self.assertEqual(
                    bridge._read_photo(self.home, str(photo), "image/png", "原始图片.png"),
                    ("原始图片.png", PNG),
                )

    def test_legacy_weixin_and_gateway_native_input_locations(self):
        photo = self.photo("image_cache/img_1234abcdef00.png")
        name, data = bridge._read_photo(self.home, str(photo), "image/png")
        self.assertTrue(name.lower().endswith(".png"))
        self.assertEqual(data, PNG)
        attachment = self.photo("cache/documents/native-inputs/" + "a" * 64 + "/相片.png")
        self.assertEqual(
            bridge._read_photo(self.home, str(attachment), "application/octet-stream", "相片.png"),
            ("相片.png", PNG),
        )

    def test_rejects_untrusted_paths_replaced_files_and_incorrect_signatures(self):
        filename = "img_1234abcdef00.png"
        valid = self.photo("cache/images/" + filename)
        outside = self.photo("unrelated/" + filename)
        other = self.photo("cache/images/other.png")
        invalid = self.photo("cache/images/img_abcdef123456.png", b"not an image")
        symlink = valid.with_name("img_000000000000.png")
        symlink.symlink_to(outside)
        for supplied in (str(outside), str(other), str(invalid), str(symlink), "https://example.invalid/a.png"):
            with self.subTest(supplied=supplied), self.assertRaises((ValueError, OSError)):
                bridge._read_photo(self.home, supplied, "image/png")
        valid.chmod(0o666)
        with self.assertRaises((ValueError, OSError)):
            bridge._read_photo(self.home, str(valid), "image/png")
        valid.chmod(0o600)
        valid.parent.chmod(0o777)
        with self.assertRaises((ValueError, OSError)):
            bridge._read_photo(self.home, str(valid), "image/png")

    def test_rejects_a_linked_cache_directory(self):
        path = self.photo("elsewhere/img_1234abcdef00.png")
        alias = self.home / "image_cache"
        alias.symlink_to(path.parent, target_is_directory=True)
        with self.assertRaises((ValueError, OSError)):
            bridge._read_photo(self.home, str(alias / path.name), "image/png")


class BridgeTransportTests(unittest.TestCase):
    def setUp(self):
        sdk = ModuleType("hermes_cli.config")
        sdk.load_config_readonly = lambda: config(headers={"Authorization": "Bearer ${PRIVATE_MEMORY_TOKEN}"})
        sdk.get_env_value = lambda key: TOKEN if key == "PRIVATE_MEMORY_TOKEN" else None
        self.enterContext(patch.dict(sys.modules, {"hermes_cli.config": sdk}))
        self.tls = self.enterContext(patch.object(bridge.ssl, "create_default_context"))
        self.connection = self.enterContext(patch.object(bridge, "HTTPSConnection"))
        self.client = self.connection.return_value

    def response(self, *, status=201, sha=None):
        receipt = {
            "upload_id": str(uuid4()), "name": "验收图.png", "size": len(PNG),
            "sha256": sha256(PNG).hexdigest() if sha is None else sha,
        }
        headers = Message()
        headers["Content-Type"] = "application/json; charset=utf-8"
        self.client.getresponse.return_value = SimpleNamespace(
            status=status, headers=headers, read=Mock(return_value=json.dumps(receipt).encode()),
        )
        return receipt

    def test_upload_uses_configured_tls_origin_and_binary_body(self):
        expected = self.response()
        self.assertEqual(bridge._upload("验收图.png", PNG), expected)
        self.tls.assert_called_once_with(cafile=None)
        self.connection.assert_called_once_with(
            "private-memory.example.invalid", 18849, timeout=12, context=self.tls.return_value,
        )
        self.client.request.assert_called_once()
        (method, route), options = self.client.request.call_args
        target = urlsplit(route)
        self.assertEqual((method, target.path), ("POST", "/mcp/uploads"))
        self.assertEqual(parse_qs(target.query), {"name": ["验收图.png"]})
        self.assertEqual(options["body"], PNG)
        self.assertEqual(options["headers"]["Content-Type"], "application/octet-stream")
        self.assertEqual(options["headers"]["Authorization"], "Bearer " + TOKEN)
        self.client.close.assert_called_once()

    def test_refuses_redirect_response_before_reading_body(self):
        self.response(status=302)
        response = self.client.getresponse.return_value
        response.headers["Location"] = "https://another-vault.example.invalid/receive"
        with self.assertRaises(ValueError):
            bridge._upload("验收图.png", PNG)
        self.connection.assert_called_once()
        self.client.request.assert_called_once()
        response.read.assert_not_called()
        self.client.close.assert_called_once()

    def test_refuses_mismatched_upload_digest(self):
        self.response(sha="0" * 64)
        with self.assertRaises(ValueError):
            bridge._upload("验收图.png", PNG)
        self.client.close.assert_called_once()


class BridgeTurnTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        bridge._pending.clear()
        self.addCleanup(bridge._pending.clear)
        self.home = Path(temp.name).resolve()
        self.media = []
        directory = self.home / "cache" / "images"
        directory.mkdir(parents=True)
        for number in range(2):
            path = directory / ("wn_" + str(number) * 24 + "_test1234.png")
            path.write_bytes(PNG)
            path.chmod(0o600)
            self.media.append((path, "image/png", f"验收图{number + 1}.png"))
        self.key = (str(self.home), "default", "session1", "wechat_native", "chat1", "sender1")
        self.turn = self.enterContext(patch.object(bridge, "_turn"))
        self.uploader = self.enterContext(patch.object(bridge, "_upload", side_effect=self.receipt))

    @staticmethod
    def receipt(name, data):
        return {"upload_id": str(uuid4()), "name": name, "size": len(data), "sha256": sha256(data).hexdigest()}

    def use(self, message, key=None):
        self.turn.return_value = (message, key or self.key, self.home)

    def hint(self):
        return bridge.hint(session_id="session1")

    def upload(self, args=SELECT_FIRST):
        return bridge.upload_for_turn(args, session_id="session1")

    def test_image_then_text_upload_with_repeat_safe_receipt(self):
        self.use(event("photo", [self.media[0]]))
        self.hint()
        self.uploader.assert_not_called()

        self.use(event("text"))
        self.hint()
        self.uploader.assert_not_called()
        first = self.upload()
        self.assertEqual(len(first["files"]), 1)
        self.assertIsInstance(first["files"][0]["upload_id"], str)
        self.assertEqual(self.upload(), first)
        self.uploader.assert_called_once_with("验收图1.png", PNG)

    def test_wechat_native_photo_turn_can_supply_media_but_cannot_upload(self):
        self.use(event("photo", [self.media[0]], allow_control=False))
        self.assertIsNone(self.hint())
        with self.assertRaises(ValueError):
            self.upload()
        self.uploader.assert_not_called()

        self.use(event("text"))
        self.assertIn("上一条", self.hint()["context"])
        self.upload()
        self.uploader.assert_called_once_with("验收图1.png", PNG)

    def test_untrusted_wechat_text_clears_pending_photo(self):
        self.use(event("photo", [self.media[0]], allow_control=False))
        self.assertIsNone(self.hint())
        self.use(event("untrusted-text", allow_control=False))
        self.assertIsNone(self.hint())
        self.use(event("trusted-text"))
        self.assertIsNone(self.hint())
        with self.assertRaises(ValueError):
            self.upload()
        self.uploader.assert_not_called()

    def test_non_control_photo_from_non_native_wechat_is_ignored(self):
        key = (*self.key[:3], "weixin", *self.key[4:])
        self.use(event("photo", [self.media[0]], allow_control=False, platform="weixin"), key)
        self.assertIsNone(self.hint())
        self.use(event("text", platform="weixin"), key)
        self.assertIsNone(self.hint())
        with self.assertRaises(ValueError):
            self.upload()
        self.uploader.assert_not_called()

    def test_does_not_reuse_attachments_in_other_session_chat_or_sender(self):
        self.use(event("photo", [self.media[0]]))
        self.hint()
        for index in (2, 4, 5):
            key = list(self.key)
            key[index] += "-other"
            self.use(event(f"text-{index}"), tuple(key))
            self.hint()
            with self.assertRaises(ValueError):
                self.upload()
        self.uploader.assert_not_called()

    def test_next_photo_replaces_previous_and_file_path_is_never_an_argument(self):
        self.use(event("photo-first", [self.media[0]]))
        self.hint()
        self.use(event("photo-second", [self.media[1]]))
        self.hint()
        for bad in ({"numbers": [True]}, {"numbers": [0]}, {"numbers": [1, 1]},
                    {"numbers": [1], "path": str(self.media[0][0])}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.upload(bad)
        self.uploader.assert_not_called()
        self.upload()
        self.uploader.assert_called_once_with("验收图2.png", PNG)

    def test_previous_photo_is_not_used_for_a_new_non_photo_attachment(self):
        self.use(event("photo", [self.media[0]]))
        self.hint()
        self.use(event("document", [(self.media[1][0], "text/plain", "测试.txt")]))
        self.hint()
        with self.assertRaises(ValueError):
            self.upload()
        self.uploader.assert_not_called()

    def test_previous_photo_is_unavailable_after_an_intervening_text_turn(self):
        self.use(event("photo", [self.media[0]]))
        self.hint()
        self.use(event("intervening-text"))
        self.hint()
        self.use(event("second-text"))
        self.hint()
        with self.assertRaises(ValueError):
            self.upload()
        self.uploader.assert_not_called()

    def test_yesterdays_gateway_event_cannot_reopen_the_photo(self):
        self.use(event("old-photo", [self.media[0]], when=datetime.now() - timedelta(days=1)))
        self.hint()
        with self.assertRaises(ValueError):
            self.upload()
        self.uploader.assert_not_called()


if __name__ == "__main__":
    unittest.main()
