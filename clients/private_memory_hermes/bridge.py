"""Send photos already received by a bound Hermes turn to the vault binary endpoint."""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime
from hashlib import sha256
from hmac import compare_digest
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import ssl
import stat
from threading import Lock
from time import monotonic
import unicodedata
from urllib.parse import urlencode, urlsplit, urlunsplit
from uuid import UUID


NAME = "private_upload_photos"
DESCRIPTION = (
    "用户明确要把图片存入私人知识库时，按序号上传这条消息或紧邻上一条图片消息中的指定图片。"
    "收到文件回执后，把 files 传给私人库的 remember 或 update_memory，完成保存后再告知用户。"
    "不要上传用户未要求保存的图片，不传路径或链接。"
)
SCHEMA = {
    "name": NAME,
    "description": DESCRIPTION,
    "parameters": {
        "type": "object", "additionalProperties": False,
        "properties": {"numbers": {
            "type": "array", "items": {"type": "integer", "minimum": 1, "maximum": 12},
            "minItems": 1, "maxItems": 12, "uniqueItems": True,
            "description": "按接收顺序从 1 开始，例如保存第一张就传 [1]。",
        }},
        "required": ["numbers"],
    },
}
TTL = 600
MAX_SIZE = 24 * 1024 * 1024
MAX_ITEMS = 12
MAX_CONVERSATIONS = 96
PLATFORMS = frozenset({"local", "wechat_native", "weixin"})
IMAGES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif"}
IMAGE_EXTS = frozenset((*IMAGES.values(), ".jpeg"))
FILE_MIMES = frozenset((*IMAGES, "application/octet-stream"))
PHOTO_CACHE_FILE = re.compile(r"(?:img_[a-f0-9]{12}|wn_[a-f0-9]{24}_[a-z0-9_]{8})\.(?:jpe?g|png|webp|gif)", re.I | re.ASCII)
WN_DOCUMENT_FILE = re.compile(r"wn_[a-f0-9]{24}_[a-z0-9_]{8}\.(?:jpe?g|png|webp|gif)", re.I | re.ASCII)
NATIVE_ID = re.compile(r"[a-f0-9]{64}", re.ASCII)
BEARER = re.compile(r"Bearer ([A-Za-z0-9._~+/=-]{1,256})", re.ASCII)
ENV_BEARER = re.compile(r"Bearer \$\{(PRIVATE_MEMORY_TOKEN)\}", re.ASCII)
UNAVAILABLE = "本条或紧邻上一条消息没有可上传的图片。请重新发送图片，然后说明要存到私人知识库。"
UPLOAD_ERROR = "未收到私人知识库核验通过的上传回执。可以重试，也可以在私人知识库网页上传原件。"


@dataclass(frozen=True)
class Photo:
    path: str
    mime: str
    name: str


@dataclass
class Pending:
    message_id: str
    photos: tuple[Photo, ...]
    until: float
    follow_up: str | None = None
    uploading: bool = False
    receipts: dict[int, dict] = field(default_factory=dict)


_pending: dict[tuple[str, ...], Pending] = {}
_lock = Lock()


def _platform(event) -> str:
    platform = getattr(getattr(event, "source", None), "platform", "")
    return str(getattr(platform, "value", platform) or "")


def _turn(session_id):
    from gateway.platforms.event import MessageEvent
    from gateway.session_context import _SESSION_TURN_EVENT, bound_session_env
    from hermes_cli.plugin_session import fork_origin, in_delegated_child
    from hermes_constants import get_hermes_home

    event = _SESSION_TURN_EVENT.get()
    if (not session_id or not isinstance(event, MessageEvent) or not event.message_id
            or not event.source or event.source.is_bot or event.internal
            or event.inherit_channel_pin or event.turn_origin()
            or in_delegated_child() or fork_origin()):
        raise ValueError(UNAVAILABLE)
    platform = _platform(event)
    chat = str(event.source.chat_id or "")
    chat_type = str(getattr(event.source, "chat_type", "") or "")
    actor = bound_session_env("HERMES_SESSION_ACTOR_ID")
    sender = event.sender_id()
    profile = str(bound_session_env("HERMES_SESSION_PROFILE") or "")
    home = Path(get_hermes_home())
    if (platform not in PLATFORMS or not chat or not home.is_absolute()
            or session_id != bound_session_env("HERMES_SESSION_ID")
            or platform != bound_session_env("HERMES_SESSION_PLATFORM")
            or chat != bound_session_env("HERMES_SESSION_CHAT_ID")
            or (platform != "local" and (chat_type not in {"dm", "direct", "private"} or not sender))
            or (platform == "local" and getattr(event, "user_id", None) == "")
            or str(sender or "") != str(actor or "")):
        raise ValueError(UNAVAILABLE)
    # The turn's stable owner, including the profile root. Local sessions key on their direct chat ID
    # when there is no sender identity. Group and automated turns cannot pilot this tool.
    owner = (str(home), profile, str(session_id), platform, chat, str(actor or ""))
    return event, owner, home


def _relative_photo(home: Path, raw_path: str, media_type: str) -> tuple[str, ...]:
    if (not isinstance(raw_path, str) or not 0 < len(raw_path) < 4096 or "\x00" in raw_path
            or not home.is_absolute() or media_type not in FILE_MIMES):
        raise ValueError(UNAVAILABLE)
    path = Path(raw_path)
    if not path.is_absolute() or path.as_posix() != raw_path:
        raise ValueError(UNAVAILABLE)
    parts = path.relative_to(home).parts
    if not parts or ".." in parts:
        raise ValueError(UNAVAILABLE)
    parents, leaf = parts[:-1], parts[-1]
    if (parents in (("cache", "images"), ("image_cache",)) and PHOTO_CACHE_FILE.fullmatch(leaf)
            or parents in (("cache", "documents"), ("document_cache",)) and WN_DOCUMENT_FILE.fullmatch(leaf)):
        return parts
    if (len(parents) >= 2 and parents[:-1] in (("cache", "documents", "native-inputs"), ("document_cache", "native-inputs"))
            and NATIVE_ID.fullmatch(parents[-1]) and Path(leaf).suffix.lower() in IMAGE_EXTS):
        return parts
    raise ValueError(UNAVAILABLE)


def _effective_image(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _display_name(original: str, fallback: str, mime: str) -> str:
    if not isinstance(original, str):
        original = ""
    name = original.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if unicodedata.category(ch) not in {"Cc", "Cf", "Cs"}).strip()
    matches = {IMAGES[mime], ".jpeg"} if mime == "image/jpeg" else {IMAGES[mime]}
    if name and Path(name).suffix.lower() in matches:
        # JavaScript validates length in UTF-16 code units, including emoji pairs.
        suffix = Path(name).suffix
        stem = name[:-len(suffix)]
        while len((stem + suffix).encode("utf-16-le")) > 480:
            stem = stem[:-1]
        return stem + suffix
    if Path(fallback).suffix.lower() in matches:
        return "图片" + Path(fallback).suffix.lower()
    return "图片" + IMAGES[mime]


def _read_photo(home: Path, raw_path: str, media_type: str, original_name: str = "") -> tuple[str, bytes]:
    parts = _relative_photo(home, raw_path, media_type)
    if home.resolve(strict=True) != home:
        raise ValueError(UNAVAILABLE)
    own = os.geteuid()
    directory_mode = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open(home, directory_mode)
    try:
        if (root := os.fstat(directory)).st_uid != own or root.st_mode & 0o022:
            raise ValueError(UNAVAILABLE)
        for part in parts[:-1]:
            child = os.open(part, directory_mode, dir_fd=directory)
            os.close(directory)
            directory = child
            parent = os.fstat(directory)
            if parent.st_uid != own or parent.st_mode & 0o022:
                raise ValueError(UNAVAILABLE)
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as source:
            info = os.fstat(source.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != own or info.st_nlink != 1 or info.st_mode & 0o177
                    or not 0 < info.st_size <= MAX_SIZE):
                raise ValueError(UNAVAILABLE)
            data = source.read(info.st_size + 1)
            end = os.fstat(source.fileno())
            if len(data) != info.st_size or (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (end.st_size, end.st_mtime_ns, end.st_ctime_ns):
                raise ValueError(UNAVAILABLE)
    finally:
        os.close(directory)
    mime = _effective_image(data)
    if not mime:
        raise ValueError(UNAVAILABLE)
    return _display_name(original_name, parts[-1], mime), data


def _resolve_config(config: Mapping, environ: Mapping) -> tuple[str, str, str | bool]:
    servers = config.get("mcp_servers")
    server = servers.get("private_memory") if isinstance(servers, Mapping) else None
    if not isinstance(server, Mapping) or server.get("enabled", True) is not True:
        raise ValueError(UPLOAD_ERROR)
    value, headers, trust = server.get("url"), server.get("headers"), server.get("ssl_verify", True)
    if (not isinstance(value, str) or len(value) > 1024 or not value.startswith("https://")
            or not all(33 <= ord(ch) <= 126 for ch in value) or "?" in value or "#" in value
            or not isinstance(headers, Mapping)):
        raise ValueError(UPLOAD_ERROR)
    url = urlsplit(value)
    if (not url.hostname or url.username is not None or url.password is not None
            or url.port == 0 or url.path != "/mcp"):
        raise ValueError(UPLOAD_ERROR)
    auth = [v for k, v in headers.items() if isinstance(k, str) and k.casefold() == "authorization"]
    if len(auth) != 1 or not isinstance(auth[0], str):
        raise ValueError(UPLOAD_ERROR)
    header = auth[0]
    if env_ref := ENV_BEARER.fullmatch(header):
        token = environ.get(env_ref[1], "")
        header = "Bearer " + token if isinstance(token, str) else ""
    match = BEARER.fullmatch(header)
    if (not match or (trust is not True and (not isinstance(trust, str) or not Path(trust).is_absolute()
                                            or "\x00" in trust))):
        raise ValueError(UPLOAD_ERROR)
    return urlunsplit((url.scheme, url.netloc, "/mcp/uploads", "", "")), match[1], trust


def _upload(name: str, data: bytes) -> dict:
    from hermes_cli.config import get_env_value, load_config_readonly

    # Resolve the token in the active profile, including its protected .env fallback.
    url, token, trust = _resolve_config(load_config_readonly(), {"PRIVATE_MEMORY_TOKEN": get_env_value("PRIVATE_MEMORY_TOKEN")})
    target = urlsplit(url)
    # HTTPSConnection uses the configured origin directly. It has no proxy or redirect handling.
    context = ssl.create_default_context(cafile=None if trust is True else trust)
    client = HTTPSConnection(target.hostname, target.port or 443, timeout=12, context=context)
    try:
        client.request("POST", target.path + "?" + urlencode({"name": name}), body=data,
                       headers={"Authorization": "Bearer " + token, "Accept": "application/json",
                                "Content-Type": "application/octet-stream"})
        response = client.getresponse()
        if response.status not in (200, 201) or response.headers.get_content_type() != "application/json":
            raise ValueError(UPLOAD_ERROR)
        raw = response.read(8193)
        if len(raw) > 8192:
            raise ValueError(UPLOAD_ERROR)
        receipt = json.loads(raw)
        if (not isinstance(receipt, dict) or not isinstance(receipt.get("upload_id"), str)
                or str(UUID(receipt["upload_id"])) != receipt["upload_id"] or receipt.get("name") != name
                or type(receipt.get("size")) is not int or receipt["size"] != len(data)
                or not isinstance(receipt.get("sha256"), str)
                or not compare_digest(receipt["sha256"], sha256(data).hexdigest())):
            raise ValueError(UPLOAD_ERROR)
        return {key: receipt[key] for key in ("upload_id", "name", "size", "sha256")}
    finally:
        client.close()


def _observe(event, owner, home: Path) -> Pending | None:
    """Must hold _lock. Observe only the bound event, never look up past events or scan the cache."""
    now = monotonic()
    for key in tuple(_pending):
        if _pending[key].until <= now:
            _pending.pop(key)
    previous = _pending.get(owner)
    message_id = str(event.message_id or "")
    if not message_id or len(message_id) > 512 or (callable(getattr(event, "is_command", None)) and event.is_command()):
        _pending.pop(owner, None)
        return None
    if not event.allow_gateway_control:
        kind = getattr(event.message_type, "value", event.message_type)
        # Native WeChat deliberately grants gateway control only to the owner's text messages.
        # An authenticated, routed photo/file event may supply a local attachment reference,
        # but cannot ask us to upload. A later non-control text or unrelated non-control input
        # consumes the window so the attachment cannot be used in another exchange.
        if _platform(event) != "wechat_native" or kind not in {"photo", "document"} or not event.media_urls:
            _pending.pop(owner, None)
            return None
    if not event.media_urls:
        if previous and (previous.message_id == message_id or previous.follow_up in (None, message_id)):
            if previous.message_id != message_id:
                previous.follow_up = message_id
            return previous
        _pending.pop(owner, None)
        return None
    if not (1 <= len(event.media_urls) <= MAX_ITEMS and len(event.media_urls) == len(event.media_types)):
        _pending.pop(owner, None)
        return None
    attached = []
    for i, (path, mime) in enumerate(zip(event.media_urls, event.media_types)):
        try:
            _relative_photo(home, path, mime)
        except (TypeError, ValueError):
            continue
        names = event.media_filenames or ()
        name = names[i] if i < len(names) and isinstance(names[i], str) else ""
        attached.append(Photo(path, mime, name[:512]))
    photos = tuple(attached)
    if not photos:
        _pending.pop(owner, None)
        return None
    if previous and previous.message_id == message_id and previous.photos == photos:
        return previous
    timestamp = event.timestamp
    if not isinstance(timestamp, datetime):
        return None
    age = (datetime.now(timestamp.tzinfo) - timestamp).total_seconds()
    if age >= TTL or age < -60:
        _pending.pop(owner, None)
        return None
    pending = Pending(message_id, photos, now + TTL - max(age, 0))
    if owner not in _pending and len(_pending) >= MAX_CONVERSATIONS:
        _pending.pop(min(_pending, key=lambda key: _pending[key].until))
    _pending[owner] = pending
    return pending


def hint(*, session_id=None, parent_session_id=None, **_) -> dict | None:
    if parent_session_id:
        return None
    try:
        event, owner, home = _turn(session_id)
        with _lock:
            pending = _observe(event, owner, home)
        if pending and event.allow_gateway_control:
            origin = "本条" if pending.message_id == str(event.message_id) else "上一条"
            return {"context": (
                f"{origin}消息有 {len(pending.photos)} 张可供私人知识库保存的图片。"
                "只有用户明确要求存图时才调用 private_upload_photos，按接收顺序给出序号，"
                "再把回执的 files 用于 remember 或 update_memory。用户只是发图、闲聊或请你看图时不上传。"
            )}
    except Exception:
        pass  # Leave other Hermes tools and chat undisturbed if media isn't available here.
    return None


def upload_for_turn(args, *, session_id=None) -> dict:
    """Handle validated tool arguments within a bound Hermes turn (also used by integration tests)."""
    if (not isinstance(args, dict) or set(args) != {"numbers"} or not isinstance(args["numbers"], list)
            or not 1 <= len(args["numbers"]) <= MAX_ITEMS or any(type(n) is not int for n in args["numbers"])
            or len(set(args["numbers"])) != len(args["numbers"])):
        raise ValueError("请给出附件序号，例如 [1]。")
    event, owner, home = _turn(session_id)
    numbers = args["numbers"]
    with _lock:
        pending = _observe(event, owner, home)
        if (not event.allow_gateway_control or not pending or pending.uploading
                or any(not 1 <= n <= len(pending.photos) for n in numbers)):
            raise ValueError(UNAVAILABLE)
        pending.uploading = True
    try:
        files, total = {}, 0
        # Verify all requested originals and the total before making the first HTTP request.
        for number in numbers:
            if number in pending.receipts:
                total += pending.receipts[number]["size"]
            else:
                photo = pending.photos[number - 1]
                name, data = _read_photo(home, photo.path, photo.mime, photo.name)
                total += len(data)
                files[number] = (name, data)
            if total > MAX_SIZE:
                raise ValueError("一次最多上传 24 MiB 图片，请减少本次选择。")
        for number, (name, data) in files.items():
            pending.receipts[number] = _upload(name, data)
        attachments = [dict(pending.receipts[number], number=number) for number in numbers]
        return {"files": [{"upload_id": item["upload_id"]} for item in attachments], "attachments": attachments}
    finally:
        with _lock:
            pending.uploading = False


def handle(args, *, session_id=None, task_id=None, turn_origin=None, **_) -> str:
    try:
        from approval.context import _approval_session_id, _approval_tool_call_id, _approval_turn_id

        if (turn_origin or not task_id or not _approval_turn_id.get() or not _approval_tool_call_id.get()
                or _approval_session_id.get() != session_id):
            raise ValueError(UNAVAILABLE)
        result = upload_for_turn(args, session_id=session_id)
    except Exception as error:
        # Never return host paths, configuration, secrets or upstream error bodies to the model.
        allowed_errors = {UNAVAILABLE, UPLOAD_ERROR, "请给出附件序号，例如 [1]。", "一次最多上传 24 MiB 图片，请减少本次选择。"}
        result = {"error": str(error) if isinstance(error, ValueError) and str(error) in allowed_errors else UPLOAD_ERROR}
    return json.dumps(result, ensure_ascii=False)
