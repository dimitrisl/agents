import http.server
import io
import os
import socket
import threading
from unittest.mock import MagicMock, patch

import pytest
import requests
from PIL import Image

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.utils.pdf_exporter import (
    PORTRAIT_DIR,
    _extract_peer_ip,
    _load_portrait_bytes,
    _normalize_portrait_image_bytes,
    _PinnedIPHTTPAdapter,
    create_image_overlay,
    export_character_to_pdf,
)
from backend.utils.url_safety import resolve_public_image_url, validate_public_image_url


def _make_image_bytes(
    fmt: str = "JPEG", mode: str = "RGB", size: tuple[int, int] = (48, 64)
) -> bytes:
    buf = io.BytesIO()
    img = Image.new(mode, size, color=(120, 40, 180) if mode == "RGB" else (120, 40, 180, 200))
    img.save(buf, format=fmt)
    return buf.getvalue()


def _fake_getaddrinfo(ips: list[str]):
    def _resolver(host, port, type=0):
        results = []
        for ip in ips:
            family = socket.AF_INET6 if ":" in ip else socket.AF_INET
            sockaddr = (ip, port or 443, 0, 0) if family == socket.AF_INET6 else (ip, port or 443)
            results.append((family, socket.SOCK_STREAM, 6, "", sockaddr))
        return results

    return _resolver


def _make_mock_response(
    *,
    status_code: int = 200,
    content_type: str = "image/jpeg",
    body: bytes = b"",
    content_length: str | None = None,
    peer_ip: str | None = "151.101.1.140",
    chunks: list[bytes] | None = None,
):
    resp = MagicMock()
    resp.status_code = status_code
    headers = {"content-type": content_type}
    if content_length is not None:
        headers["content-length"] = content_length
    elif body:
        headers["content-length"] = str(len(body))
    resp.headers = headers
    if chunks is not None:
        resp.iter_content.return_value = chunks
    else:
        resp.iter_content.return_value = [
            body[i : i + 1024] for i in range(0, len(body), 1024)
        ] or []
    if peer_ip is not None:
        sock = MagicMock()
        sock.getpeername.return_value = (peer_ip, 443)
        resp.raw = MagicMock()
        resp.raw._connection = MagicMock(sock=sock)
    else:
        resp.raw = None
    resp.__enter__.return_value = resp
    resp.__exit__.return_value = False
    return resp


@pytest.mark.parametrize(
    "blocked_url",
    [
        "http://127.0.0.1/secret.png",
        "http://localhost/secret.png",
        "http://localhost.localdomain/secret.png",
        "http://[::1]/secret.png",
        "http://[::ffff:127.0.0.1]/secret.png",
        "http://10.0.0.5/internal.png",
        "http://172.16.0.10/internal.png",
        "http://192.168.1.1/router.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://100.64.0.1/cgnat.png",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://service.internal/portrait.png",
        "https://printer.local/portrait.png",
        "https://user:pass@cdn.example.com/portrait.png",
        "https://cdn.example.com:8443/portrait.png",
        "file:///etc/passwd",
        "ftp://cdn.example.com/portrait.png",
        "https://a..b/img.png",
    ],
)
def test_validate_public_image_url_blocks_ssrf_targets_and_invalid_idna(blocked_url: str):
    with pytest.raises(ValueError):
        validate_public_image_url(blocked_url)


def test_resolve_public_image_url_blocks_private_dns_and_returns_deduped_ips():
    # Mixed DNS answer (public + private) must fail closed
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["93.184.216.34", "10.0.0.1"]),
    ):
        with pytest.raises(ValueError, match="non-public"):
            resolve_public_image_url("https://dual.example.com/hero.jpg")

    # Unresolvable DNS must fail closed
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=socket.gaierror("NXDOMAIN"),
    ):
        with pytest.raises(ValueError, match="could not be resolved"):
            resolve_public_image_url("https://nxdomain.invalid/hero.jpg")

    # Clean public IPs returned deduplicated in order
    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["151.101.1.140", "151.101.1.140", "151.101.65.140"]),
    ):
        url = "https://images-wixmp.example.com/f/hero.jpg?token=abc"
        cleaned, ips = resolve_public_image_url(url)
        assert cleaned == url
        assert ips == ["151.101.1.140", "151.101.65.140"]


def test_pinned_ip_adapter_pins_ip_preserves_host_and_ignores_proxies():
    """Real local http.server verifies IP pinning, Host header preservation, proxy bypass, and Connection: close peer IP."""
    seen: dict[str, str | None] = {}

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            seen["host"] = self.headers.get("Host")
            seen["accept_encoding"] = self.headers.get("Accept-Encoding")
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Connection", "close")
            body = _make_image_bytes("JPEG")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_port
    thread = threading.Thread(target=srv.handle_request, daemon=True)
    thread.start()
    try:
        with requests.Session() as session:
            session.trust_env = False
            adapter = _PinnedIPHTTPAdapter("127.0.0.1", "pinned-cdn.invalid")
            session.mount("http://", adapter)
            # Even with malicious proxy configured, adapter ignores proxies and connects to pinned IP
            with session.get(
                f"http://pinned-cdn.invalid:{port}/hero.jpg",
                headers={
                    "Host": f"pinned-cdn.invalid:{port}",
                    "Accept-Encoding": "identity",
                },
                proxies={"http": "http://127.0.0.1:1"},
                timeout=(5, 10),
                allow_redirects=False,
                stream=True,
            ) as resp:
                assert resp.status_code == 200
                # Even on Connection: close, _extract_peer_ip must still identify 127.0.0.1
                assert _extract_peer_ip(resp) == "127.0.0.1"
                assert resp.content.startswith(b"\xff\xd8\xff")
        assert seen["host"] == f"pinned-cdn.invalid:{port}"
        assert seen["accept_encoding"] == "identity"
    finally:
        thread.join(timeout=2)
        srv.server_close()


@pytest.mark.parametrize(
    ("fmt", "mode", "ctype"),
    [
        ("JPEG", "RGB", "image/jpeg"),
        ("PNG", "RGBA", "image/png"),
        ("WEBP", "RGB", "image/webp"),
    ],
)
def test_load_portrait_bytes_uses_pinned_session_and_normalizes(fmt: str, mode: str, ctype: str):
    raw = _make_image_bytes(fmt=fmt, mode=mode)
    mock_resp = _make_mock_response(content_type=ctype, body=raw)
    captured_trust_env: list[bool] = []
    captured_mounts: list[tuple[str, object]] = []
    captured_kwargs: list[dict] = []

    def _fake_session_get(self, url, **kwargs):
        captured_trust_env.append(self.trust_env)
        captured_mounts.extend(list(self.adapters.items()))
        captured_kwargs.append(kwargs)
        return mock_resp

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch.object(requests.Session, "get", _fake_session_get),
    ):
        stream = _load_portrait_bytes("https://images-wixmp.example.com/hero.img?token=xyz")

    assert stream is not None
    assert captured_trust_env == [False]
    assert captured_kwargs[0]["allow_redirects"] is False
    assert captured_kwargs[0]["stream"] is True
    assert captured_kwargs[0]["headers"]["Host"] == "images-wixmp.example.com"
    assert captured_kwargs[0]["headers"]["Accept-Encoding"] == "identity"
    https_adapter = dict(captured_mounts).get("https://")
    assert isinstance(https_adapter, _PinnedIPHTTPAdapter)
    assert https_adapter._pinned_ip == "151.101.1.140"
    assert https_adapter._original_host == "images-wixmp.example.com"

    with Image.open(stream) as normalized:
        assert normalized.size == (48, 64)
        assert normalized.format in ("JPEG", "PNG")


def test_load_portrait_bytes_rejects_redirects_svg_html_oversized_slow_read_and_rebinding():
    valid_jpg = _make_image_bytes("JPEG")

    with patch(
        "backend.utils.url_safety.socket.getaddrinfo",
        side_effect=_fake_getaddrinfo(["151.101.1.140"]),
    ):
        # 1. HTTP 302 redirect rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                status_code=302, content_type="image/jpeg", body=valid_jpg
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/redir.jpg") is None

        # 2. SVG rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/svg+xml",
                body=b"<svg xmlns='http://www.w3.org/2000/svg'/>",
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/icon.svg") is None

        # 3. HTML masquerading as portrait rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(content_type="text/html", body=b"<html>no</html>"),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/not-an-image") is None

        # 4. Bad magic bytes despite image/jpeg Content-Type rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=b"NOT_A_REAL_IMAGE_DATA"
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/fake.jpg") is None

        # 5. Oversized Content-Length (with whitespace) rejected before streaming
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/jpeg",
                body=valid_jpg,
                content_length=f"  {20 * 1024 * 1024}  ",
            ),
        ):
            assert _load_portrait_bytes("https://cdn.example.com/huge.jpg") is None

        # 6. Defense-in-depth non-public peer IP rejected
        with patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(
                content_type="image/jpeg", body=valid_jpg, peer_ip="127.0.0.1"
            ),
        ):
            assert _load_portrait_bytes("https://rebind.example.com/hero.jpg") is None

        # 7. Slow-read DoS exceeding wall-clock deadline aborted cleanly
        tick = {"t": 0.0}

        def _advancing_monotonic():
            val = tick["t"]
            tick["t"] += 20.0
            return val

        with (
            patch.object(
                requests.Session,
                "get",
                return_value=_make_mock_response(
                    content_type="image/jpeg", chunks=[valid_jpg[:10], valid_jpg[10:]]
                ),
            ),
            patch("time.monotonic", side_effect=_advancing_monotonic),
        ):
            assert _load_portrait_bytes("https://slow.example.com/hero.jpg") is None


def test_external_portraits_path_never_shadows_local_portrait_dir():
    """An external https://cdn.example.com/portraits/<name> URL must NOT read a local PORTRAIT_DIR file."""
    os.makedirs(PORTRAIT_DIR, exist_ok=True)
    local_fname = "shadow_collision_test_999.png"
    local_path = os.path.join(PORTRAIT_DIR, local_fname)
    Image.new("RGB", (20, 20), color=(255, 0, 0)).save(local_path, format="PNG")

    try:
        # External CDN returning 404 must return None (NOT fall back to local disk file!)
        with (
            patch(
                "backend.utils.url_safety.socket.getaddrinfo",
                side_effect=_fake_getaddrinfo(["151.101.1.140"]),
            ),
            patch.object(
                requests.Session,
                "get",
                return_value=_make_mock_response(status_code=404, content_type="text/plain"),
            ) as mock_get,
        ):
            res = _load_portrait_bytes(f"https://cdn.example.com/portraits/{local_fname}")
            assert res is None
            assert mock_get.called
    finally:
        if os.path.exists(local_path):
            os.remove(local_path)


def test_normalize_portrait_image_bytes_rejects_oversized_pixel_dimensions():
    """Images exceeding _MAX_PORTRAIT_PIXELS (25 MP) are rejected before pixel decoding."""
    fake_img = MagicMock()
    fake_img.width = 6000
    fake_img.height = 5000  # 30,000,000 > 25,000,000
    fake_img.__enter__.return_value = fake_img
    fake_img.__exit__.return_value = False

    with patch("PIL.Image.open", return_value=fake_img):
        assert _normalize_portrait_image_bytes(b"\x89PNG\r\n\x1a\nfakepng") is None


def test_fillable_overlay_embeds_external_portrait():
    """create_image_overlay (used by layout='fillable') embeds validated external portraits."""
    raw = _make_image_bytes("PNG", mode="RGBA", size=(64, 64))
    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch.object(
            requests.Session,
            "get",
            return_value=_make_mock_response(content_type="image/png", body=raw),
        ),
    ):
        overlay = create_image_overlay("https://images-wixmp.example.com/f/ulad.png")

    assert overlay is not None
    assert isinstance(overlay, io.BytesIO)
    assert overlay.getvalue().startswith(b"%PDF-")


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_vector_pdf_embeds_external_portrait_for_both_editions(edition: str):
    """Both 2014 and 2024 vector PDF exports must embed IP-pinned external portraits instead of placeholder."""
    raw = _make_image_bytes("JPEG", size=(120, 160))
    mock_resp = _make_mock_response(content_type="image/jpeg", body=raw)
    char = {
        "char_name": "Ulad Bhor",
        "char_class": "Ranger",
        "char_level": 11,
        "race": "Human",
        "background": "Outlander",
        "dnd_edition": edition,
        "char_portrait": "https://images-wixmp.example.com/f/ulad.jpg?token=ok",
        "stats": {"STR": 12, "DEX": 18, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "hp_max": 98,
        "ac": 16,
        "proficiency_bonus": 4,
    }

    with (
        patch(
            "backend.utils.url_safety.socket.getaddrinfo",
            side_effect=_fake_getaddrinfo(["151.101.1.140"]),
        ),
        patch.object(requests.Session, "get", return_value=mock_resp),
    ):
        pdf_bytes = export_character_to_pdf(char, layout="vector")

    assert pdf_bytes is not None
    assert pdf_bytes.startswith(b"%PDF-")

    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(pdf_bytes))
    assert len(reader.pages) >= 2
    page2_text = reader.pages[1].extract_text() or ""
    assert "[Character Portrait]" not in page2_text
    assert len(list(reader.pages[1].images)) >= 1
